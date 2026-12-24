import { gapsIn } from '../agent/draft-rules.js';
import { canBotPostInChannel, classifyChannelName } from '../config/resolver.js';
import { isEmail } from '../integrations/contra-payments.js';
import { findOwnPosts } from '../schedules/draft-pipeline.js';
import { escapeMrkdwn } from './card-builder.js';
import { fits, pack, unpack } from './hidden-data.js';
import { hostOf, squash } from './onboarding-match.js';

/**
 * A new client being set up, as it is kept in Slack: one card, with everything about it as hidden metadata.
 *
 * With `cards_to` in config the card is a direct message to that person, and shows all there is to approve: who, which
 * channels, and the welcome message word for word. In a dry run it goes to the test channel instead.
 *
 * That card is the only record. A restart or a redeploy loses nothing, and whatever happens next is decided from
 * the card as Slack shows it at that moment. Every change raises `rev`, and a button only works on the `rev` it was
 * drawn with, so what gets approved is always what the person saw.
 *
 * What is done with it is in `onboarding.js`.
 */

export const ONBOARDING_EVENT = 'client_onboarding';
/** How far back a card still says "this client was already set up". After that the channel names say it. */
export const CARD_LOOKBACK_MS = 60 * 24 * 60 * 60 * 1000;
/** A run that says it is running after this long was cut off by a restart. */
export const RUN_LIFE_MS = 10 * 60 * 1000;
/** `{x}-internal` channels of our own. No client can be called this. */
const RESERVED = new Set(['pixelup', 'designengineering', 'content', 'team', 'sales']);
/** Room for "-internal" in Slack's 80 characters. */
const MAX_KEY = 60;
/** Slack takes more, but cuts or splits long messages. */
const MAX_WELCOME_CHARS = 3500;
/** How much of a card's hidden data the welcome may take, so that there is always room for the steps. */
const MAX_WELCOME_PACKED = 2600;
/** How much of what went wrong a card remembers. It shows all of it when it happens. */
const MAX_PROBLEM_CHARS = 200;
/** What fits in one block of a card. */
const MAX_BLOCK_CHARS = 2900;

/** The direct message cards go to, by who is asking and who gets them. @type {WeakMap<WebClient, Map<string, string>>} */
const directMessages = new WeakMap();

/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('../config/index.js').Conventions} Conventions */

/**
 * `waiting`: for approval. `existing`: a payment from a client we have, so nothing to do. `running`: being set up.
 * `partly`: some steps failed and can be tried again. `dismissed`: someone said it isn't a new client.
 * @typedef {'waiting' | 'existing' | 'running' | 'done' | 'partly' | 'dismissed'} OnboardingStatus
 *
 * @typedef {Object} Steps - What is already done. A step that is here is never done twice.
 * @property {string} [internal] - Channel ID.
 * @property {string} [client] - Channel ID.
 * @property {boolean} [team]
 * @property {'sending' | 'sent' | 'none' | 'unsure'} [invite]
 * @property {'made' | 'by_hand'} [dashboard]
 * @property {boolean} [intro] - The first message in the internal channel.
 * @property {'sending' | 'sent' | 'unsure'} [welcome] - The welcome message in the client's channel.
 *
 * @typedef {Object} Onboarding
 * @property {string} id
 * @property {number} rev
 * @property {OnboardingStatus} status
 * @property {string} name
 * @property {string} website
 * @property {string} email - The client's contact, who gets the Slack Connect invite.
 * @property {string} key - `{key}-pixelup`, `{key}-internal` and the dashboard's link.
 * @property {string[]} designers - Slack user IDs, besides the core team.
 * @property {string[]} payments - The Contra payments this card covers.
 * @property {string[]} links - The Contra payment links it covers (their slugs).
 * @property {number} link_at - When the link was made, or 0.
 * @property {boolean} guessed - The name is a guess from the link's title, and nobody has checked it.
 * @property {string} title - What the link or the payment is for.
 * @property {number} paid_at - 0 while nothing was paid.
 * @property {string} payer
 * @property {string} paid_before - What else the same person paid us for, or ''.
 * @property {string} started_by - Slack user ID, when it was started by hand.
 * @property {'' | 'both' | 'internal' | 'client'} just - Only make these channels: nobody from the client is invited,
 *   and there is no dashboard or welcome. '' is the full setup.
 * @property {string} welcome - What the client gets, word for word, or '' when nothing is sent.
 * @property {boolean} welcome_own - Someone changed that text, so it no longer follows the template.
 * @property {string} note - A warning shown on the card. For `existing`: how we know them.
 * @property {string} found_internal - The channel that already had this name when the card was drawn, or ''.
 * @property {string} found_client
 * @property {string} approved_by
 * @property {number} approved_at
 * @property {number} running_since
 * @property {Steps} steps
 * @property {string[]} problems
 * @property {boolean} test - Made while dry_run was on. It never creates anything.
 *
 * @typedef {{ channelId: string, ts: string, record: Onboarding }} Card
 */

// ---- Settings -------------------------------------------------------------------------------------

/**
 * Settings with defaults filled in. Dry run is on unless config says exactly `false`.
 * @param {Conventions} conventions
 */
export function onboardingSettings(conventions) {
  const cfg = /** @type {Partial<import('../config/index.js').OnboardingConfig>} */ (conventions.onboarding || {});
  const dryRun = cfg.dry_run !== false;
  return {
    enabled: cfg.enabled === true,
    dryRun,
    cardsTo: dryRun ? '' : cfg.cards_to || '',
    channel: (dryRun ? conventions.silence_alerts?.test_channel : cfg.channel) || '',
    approvers: cfg.approvers || [],
    team: cfg.team || [],
    welcomeSender: cfg.welcome_sender || cfg.approvers?.[0] || '',
    dashboardOwner: cfg.dashboard_owner || '',
    createDashboard: cfg.create_dashboard === true,
    paymentsSince: Date.parse(`${cfg.payments_since}T00:00:00+05:30`) || Number.POSITIVE_INFINITY,
    checkMinutes: cfg.check_minutes ?? 10,
    ownDomains: conventions.meeting_transcripts?.internal_email_domains || [],
  };
}

/** @typedef {ReturnType<typeof onboardingSettings>} OnboardingSettings */

/** @param {Partial<Onboarding>} fields @returns {Onboarding} */
export const newRecord = (fields) => ({
  id: crypto.randomUUID(),
  rev: 1,
  status: 'waiting',
  name: '',
  website: '',
  email: '',
  key: '',
  designers: [],
  payments: [],
  links: [],
  link_at: 0,
  guessed: false,
  title: '',
  paid_at: 0,
  payer: '',
  paid_before: '',
  started_by: '',
  just: '',
  welcome: '',
  welcome_own: false,
  note: '',
  found_internal: '',
  found_client: '',
  approved_by: '',
  approved_at: 0,
  running_since: 0,
  steps: {},
  problems: [],
  test: true,
  ...fields,
});

/** @param {string} key */
export const channelNames = (key) => ({ internal: `${key}-internal`, client: `${key}-pixelup` });

/** The channels a card is about. @param {Pick<Onboarding, 'just'>} r @returns {Array<'internal' | 'client'>} */
export const channelsOf = ({ just }) => (just === 'internal' || just === 'client' ? [just] : ['internal', 'client']);

/**
 * What is wrong with what was typed in, by field. Empty when it can be used.
 * @param {{ name: string, website: string, email: string, key: string }} typed
 * @param {OnboardingSettings} settings
 * @returns {Partial<Record<'name' | 'website' | 'email' | 'key', string>>}
 */
export function fieldProblems({ name, website, email, key }, settings) {
  /** @type {Partial<Record<'name' | 'website' | 'email' | 'key', string>>} */
  const problems = {};
  if (!name.trim()) problems.name = 'Add the client’s name.';
  if (website.trim() && !hostOf(website)) problems.website = 'Use a website like acme.com.';
  if (email.trim() && !isEmail(email.trim())) problems.email = 'Use one email address, like jane@acme.com.';
  else if (settings.ownDomains.some((d) => email.trim().toLowerCase().endsWith(`@${d}`))) {
    problems.email = 'That’s one of ours. Use the client’s email.';
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || key.length > MAX_KEY) {
    problems.key = 'Use lowercase letters, numbers and dashes.';
  } else if (/-(?:pixelup|internal)$/.test(key)) problems.key = 'Leave out “-pixelup” and “-internal”. I add those.';
  else if (RESERVED.has(squash(key))) problems.key = 'That name is taken by one of our own channels.';
  return problems;
}

// ---- Where cards are ------------------------------------------------------------------------------

/**
 * The direct message with whoever gets the cards, or the channel for them.
 * @param {WebClient} client
 * @param {OnboardingSettings} settings
 * @returns {Promise<string>} Its ID, or ''.
 */
export async function cardPlace(client, { cardsTo, channel }) {
  if (!cardsTo) return channel;
  const known = directMessages.get(client) || new Map();
  directMessages.set(client, known);
  if (!known.has(cardsTo)) {
    const opened = /** @type {any} */ (await client.conversations.open({ users: cardsTo, return_im: true })).channel;
    if (!opened?.id || !opened.is_im || opened.user !== cardsTo) {
      throw new Error('Slack didn’t open the direct message new client cards go to');
    }
    known.set(cardsTo, opened.id);
  }
  return known.get(cardsTo);
}

/**
 * Whether cards are in this channel. Asks Slack nothing about a channel that can't be the one.
 * @param {{ client: WebClient, settings: OnboardingSettings, channelId: string }} args
 */
export async function isCardPlace({ client, settings, channelId }) {
  if (!channelId || channelId.startsWith('D') !== Boolean(settings.cardsTo)) return false;
  return channelId === (await cardPlace(client, settings));
}

// ---- Reading and writing the card -----------------------------------------------------------------

/** @param {string} data - Packed, or as plain JSON on cards from before 2026-12-25. @returns {Onboarding} */
const readData = (data) => newRecord(JSON.parse(data.startsWith('{') ? data : unpack(data)));

/**
 * The record on one of the bot's own cards, or null.
 * @param {any} m
 * @param {string} botUserId
 * @returns {Onboarding | null}
 */
function recordOf(m, botUserId) {
  if (m?.user !== botUserId || m.metadata?.event_type !== ONBOARDING_EVENT) return null;
  try {
    return readData(m.metadata.event_payload.data);
  } catch {
    return null;
  }
}

/**
 * A card as Slack has it now.
 * @param {{ client: WebClient, channelId: string, ts: string, botUserId: string }} args
 * @returns {Promise<Card | null>}
 */
export async function loadCard({ client, channelId, ts, botUserId }) {
  const res = await client.conversations.history({
    channel: channelId,
    latest: ts,
    oldest: ts,
    inclusive: true,
    limit: 1,
    include_all_metadata: true,
  });
  const record = recordOf(
    (res.messages || []).find((m) => m.ts === ts),
    botUserId,
  );
  return record && { channelId, ts, record };
}

/**
 * The cards of the last weeks, newest first.
 * @param {{ client: WebClient, settings: OnboardingSettings, now?: number }} args
 * @returns {Promise<Card[]>}
 */
export async function recentCards({ client, settings, now = Date.now() }) {
  const channelId = await cardPlace(client, settings);
  if (!channelId) return [];
  const posts = await findOwnPosts({
    client,
    channelId,
    oldestTs: ((now - CARD_LOOKBACK_MS) / 1000).toFixed(6),
    eventType: ONBOARDING_EVENT,
    match: (payload) => typeof payload.data === 'string',
  });
  return posts
    .map(({ ts, payload }) => ({ channelId, ts, record: readData(payload.data) }))
    .filter(({ record }) => record.test === settings.dryRun)
    .sort((a, b) => Number(b.ts) - Number(a.ts));
}

/**
 * Cards hold a client's email, so they go to the one person in config, or to the one channel, and only while that
 * channel is ours alone.
 * @param {{ client: WebClient, conventions: Conventions, channelId: string }} args
 */
export async function assertCardChannel({ client, conventions, channelId }) {
  const settings = onboardingSettings(conventions);
  const refuse = (/** @type {string} */ why) => new Error(`Refusing to post a new client's card: ${why}`);
  if (!(await isCardPlace({ client, settings, channelId }))) throw refuse('it is not where these cards go');
  if (!settings.cardsTo) await assertOurs({ client, conventions, channelId });
}

/**
 * Throws unless a channel is internal and nobody from outside the workspace is in it, asked of Slack now.
 * @param {{ client: WebClient, conventions: Conventions, channelId: string, name?: string }} args - `name`: what it must be called.
 */
export async function assertOurs({ client, conventions, channelId, name }) {
  const info = /** @type {any} */ ((await client.conversations.info({ channel: channelId })).channel);
  const refuse = (/** @type {string} */ why) => new Error(`Refusing to post in #${info?.name || channelId}: ${why}`);
  if (!info?.name) throw refuse('I could not identify it');
  if (name && info.name !== name) throw refuse(`it should be called #${name}`);
  if (classifyChannelName(info.name).kind === 'client-external') throw refuse('it is a client channel');
  if (info.is_ext_shared || info.is_pending_ext_shared) throw refuse('people outside Pixelup can read it');
  const guard = await canBotPostInChannel({ client, conventions, channelId });
  if (!guard.allowed) throw refuse(guard.reason);
}

/** @param {Onboarding} record */
function metadata(record) {
  const problems = record.problems.map((p) => p.slice(0, MAX_PROBLEM_CHARS));
  const data = pack(JSON.stringify({ ...record, problems }));
  const all = { event_type: ONBOARDING_EVENT, event_payload: { id: record.id, status: record.status, data } };
  if (!fits(all)) throw new Error('There is more on this card than Slack can keep');
  return all;
}

/** Whether a welcome message can be posted, and kept on its card. @param {string} text */
export const welcomeFits = (text) => text.length <= MAX_WELCOME_CHARS && pack(text).length <= MAX_WELCOME_PACKED;

/**
 * @param {{ client: WebClient, conventions: Conventions, record: Onboarding }} args
 * @returns {Promise<Card>}
 */
export async function postCard({ client, conventions, record }) {
  const settings = onboardingSettings(conventions);
  const channelId = await cardPlace(client, settings);
  await assertCardChannel({ client, conventions, channelId });
  const { text, blocks } = await drawCard({ client, settings, record });
  const res = await client.chat.postMessage({
    channel: channelId,
    text,
    blocks,
    link_names: false,
    unfurl_links: false,
    unfurl_media: false,
    metadata: metadata(record),
  });
  return { channelId, ts: /** @type {string} */ (res.ts), record };
}

/**
 * Change a card. What isn't in `patch` stays.
 * @param {{ client: WebClient, conventions: Conventions, card: Card, patch: Partial<Onboarding> }} args
 * @returns {Promise<Card>}
 */
export async function saveCard({ client, conventions, card, patch }) {
  const settings = onboardingSettings(conventions);
  const record = { ...card.record, ...patch, rev: card.record.rev + 1 };
  await assertCardChannel({ client, conventions, channelId: card.channelId });
  const { text, blocks } = await drawCard({ client, settings, record });
  await client.chat.update({ channel: card.channelId, ts: card.ts, text, blocks, metadata: metadata(record) });
  return { ...card, record };
}

// ---- What it looks like ---------------------------------------------------------------------------

/** @param {string} text */
const section = (text) => ({ type: 'section', expand: true, text: { type: 'mrkdwn', text } });
/** @param {string} text */
const small = (text) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] });
/** @param {string} action_id @param {string} text @param {Onboarding} record @param {string} [style] */
const button = (action_id, text, record, style) => ({
  type: 'button',
  action_id,
  value: `${record.id}:${record.rev}`,
  text: { type: 'plain_text', text },
  ...(style && { style }),
});

/** A long text in as many pieces as it takes, cut between lines. @param {string} text @returns {string[]} */
function inBlocks(text) {
  /** @type {string[]} */
  const parts = [];
  for (const line of text.split('\n')) {
    const last = parts.at(-1);
    if (last !== undefined && last.length + line.length < MAX_BLOCK_CHARS) parts[parts.length - 1] = `${last}\n${line}`;
    else parts.push(line.slice(0, MAX_BLOCK_CHARS));
  }
  return parts.filter((p) => p.trim());
}

/** @param {string[]} items */
const list = (items) => items.join(', ').replace(/, ([^,]*)$/, ' and $1');

/** @param {number} ms */
const day = (ms) =>
  new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(ms);

/**
 * Teammates by first name, as plain text: a card must not ping people before it is approved.
 * @param {WebClient} client
 * @param {string[]} ids
 */
export async function firstNames(client, ids) {
  /** @type {string[]} */
  const names = [];
  for (const id of ids) {
    const user = await client.users.info({ user: id }).then(
      (r) => /** @type {any} */ (r.user),
      () => null,
    );
    const full = user?.profile?.real_name || user?.real_name || user?.name || id;
    names.push(escapeMrkdwn(String(full).trim().split(/\s+/)[0]));
  }
  return names;
}

/** Why this card can't be approved as it is, or ''. @param {Onboarding} r @param {OnboardingSettings} settings */
export function notReady(r, settings) {
  const [problem] = Object.values(fieldProblems(r, settings));
  if (problem || r.just) return problem || '';
  if (!r.welcome.trim()) return 'The welcome message is missing. Tap Edit and save, and I’ll write it.';
  const gaps = gapsIn(r.welcome);
  return gaps.length ? `The welcome message isn’t complete yet: ${list(gaps)}.` : '';
}

/** @param {Pick<Onboarding, 'just'>} r */
export const approveLabel = ({ just }) => (just ? 'Approve' : 'Approve and set up');
/** @param {Pick<Onboarding, 'just'>} r */
export const dismissLabel = ({ just }) => (just ? 'Not needed' : 'Not a new client');

/** @param {Onboarding} r */
function origin(r) {
  if (r.started_by) return `Started by <@${r.started_by}>`;
  if (!r.paid_at && r.link_at) {
    const link = r.title ? `The payment link “${escapeMrkdwn(r.title)}”` : 'A payment link';
    return `${link} was created on Contra, ${day(r.link_at)}. It isn’t paid yet`;
  }
  const what = r.title ? `“${escapeMrkdwn(r.title)}”` : 'A payment';
  const who = r.payer ? ` by ${escapeMrkdwn(r.payer)}` : '';
  return `${what} was paid on Contra${who}, ${day(r.paid_at)}`;
}

/** @param {Onboarding} r */
function stepLines(r) {
  const { steps } = r;
  const names = channelNames(r.key);
  const mark = (/** @type {any} */ ok, /** @type {string} */ text) => `${ok ? ':white_check_mark:' : ':x:'} ${text}`;
  const kinds = channelsOf(r);
  const made = kinds.map((kind) => {
    const label = kind === 'internal' ? 'Team channel' : 'Client channel';
    return mark(steps[kind], steps[kind] ? `${label}: <#${steps[kind]}>` : `${label} #${names[kind]}`);
  });
  const invited = mark(steps.team, kinds.length > 1 ? 'Team invited to both' : 'Team invited');
  if (r.just) return [...made, invited];
  return [
    ...made,
    invited,
    steps.invite === 'none'
      ? ':heavy_minus_sign: No client invite, because there was no email'
      : mark(steps.invite === 'sent', `Slack Connect invite to ${escapeMrkdwn(r.email)}`),
    steps.dashboard === 'by_hand'
      ? ':hourglass_flowing_sand: Dashboard: to be made by hand. The daily sync starts once it exists'
      : mark(steps.dashboard, 'Dashboard'),
    mark(steps.welcome === 'sent', 'Welcome message in the client channel'),
  ];
}

/**
 * @param {{ client: WebClient, settings: OnboardingSettings, record: Onboarding }} args
 * @returns {Promise<{ text: string, blocks: any[] }>}
 */
export async function drawCard({ client, settings, record: r }) {
  const name = escapeMrkdwn(r.name || 'Name missing');
  const actions = (/** @type {any[]} */ ...elements) => ({ type: 'actions', elements });

  if (r.status === 'existing') {
    return {
      text: `Payment received from ${name}`,
      blocks: [
        section(
          `:moneybag: *Payment received from ${name}*\n${origin(r)}. Nothing to set up: ${escapeMrkdwn(r.note)}.`,
        ),
        actions(button('onboarding_edit', 'Set up as a new client', r)),
      ],
    };
  }

  if (r.status === 'dismissed') {
    return {
      text: `Not a new client: ${name}`,
      blocks: [
        section(`*${name}*: not set up, <@${r.approved_by}> said it isn’t needed.\n${origin(r)}.`),
        actions(button('onboarding_edit', 'Set up after all', r)),
      ],
    };
  }

  if (r.status === 'waiting') {
    const names = channelNames(r.key || '…');
    const blocked = notReady(r, settings);
    const team = await firstNames(client, [...new Set([...settings.team, ...r.designers])]);
    const kinds = channelsOf(r);
    const reused = kinds.filter((kind) => r[`found_${kind}`]).map((kind) => `#${names[kind]}`);
    const warnings = [
      r.note && escapeMrkdwn(r.note),
      r.guessed && 'I took the name from the link’s title, so check it.',
      reused.length &&
        `${list(reused)} already ${reused.length > 1 ? 'exist' : 'exists'}. I’d use ${reused.length > 1 ? 'them' : 'it'}, so check ${reused.length > 1 ? 'they belong' : 'it belongs'} to this client.`,
      // A shared channel lives in the workspace that made it, and Slack only shows it to its members.
      kinds.includes('client') &&
        !r.found_client &&
        'I can’t see a client channel for them. If you already share one, add me to it first, or I’d make a second.',
      !r.designers.length && 'No designers picked yet.',
      !r.just && !r.email && 'No contact email, so nobody from the client would be invited. Reply with it to add it.',
      r.just &&
        r.email &&
        `I’d only make channels, so ${escapeMrkdwn(r.email)} isn’t invited. Reply “full setup” if they should be.`,
      blocked,
    ].filter(Boolean);
    const effect = r.test
      ? 'This is a test run. Approving shows what I would do, but creates nothing and invites nobody.'
      : r.just
        ? `Approving ${reused.length === kinds.length ? 'adds the team to' : 'makes'} ${list(kinds.map((kind) => `#${names[kind]}`))}${reused.length === kinds.length ? '' : ' and adds the team'}. Nobody from the client is invited.`
        : `Approving makes the channels, adds the team, posts the welcome message above and ${r.email ? `sends a Slack Connect invite to *${escapeMrkdwn(r.email)}*` : 'invites nobody from the client'}. Nothing happens before that.`;
    // In a direct message there is nobody else to call over.
    const tags = settings.cardsTo ? '' : `${settings.approvers.map((a) => `<@${a}>`).join(' ')} `;
    return {
      text: r.just ? `Channels to make for ${name}` : `New client to set up: ${name}`,
      blocks: [
        section(
          `${r.just ? `:open_file_folder: *Channels for ${name}*` : `:wave: *New client: ${name}*`}\n${origin(r)}.`,
        ),
        {
          type: 'section',
          fields: [
            ...(r.just
              ? []
              : [
                  ['Contact', escapeMrkdwn(r.email) || 'None'],
                  ['Website', escapeMrkdwn(r.website) || 'None'],
                ]),
            ...kinds.map((kind) => [
              kind === 'internal' ? 'Team channel' : 'Client channel',
              `#${names[kind]}${r[`found_${kind}`] ? ' (exists)' : ''}`,
            ]),
            ['Team', list(team) || 'Nobody'],
          ].map(([label, value]) => ({ type: 'mrkdwn', text: `*${label}*\n${value}` })),
        },
        ...(warnings.length ? [small(warnings.map((w) => `:warning: ${w}`).join('\n'))] : []),
        ...(r.welcome
          ? [
              { type: 'divider' },
              small(`The welcome message, as the client gets it in #${names.client}:`),
              ...inBlocks(r.welcome).map(section),
              { type: 'divider' },
            ]
          : []),
        section(`${tags}${blocked ? 'This needs a few details first.' : effect}`),
        actions(
          ...(blocked ? [] : [button('onboarding_approve', approveLabel(r), r, 'primary')]),
          button('onboarding_edit', 'Edit', r),
          button('onboarding_dismiss', dismissLabel(r), r),
        ),
        small(
          `Want something different${r.welcome ? ', in the welcome message too' : ''}? Reply in this thread or tap Edit.`,
        ),
      ],
    };
  }

  const by = r.approved_by ? ` Approved by <@${r.approved_by}>.` : '';
  if (r.status === 'running') {
    return {
      text: `Setting up ${name}`,
      blocks: [
        section(`:hourglass_flowing_sand: *Setting up ${name}…*${by}`),
        small('Stuck for more than ten minutes? Try again picks up where it stopped.'),
        actions(button('onboarding_approve', 'Try again', r)),
      ],
    };
  }
  if (r.test) {
    const names = channelNames(r.key);
    const channels = channelsOf(r).map((kind) => `${r[`found_${kind}`] ? 'Used' : 'Created'} #${names[kind]}`);
    const rest = r.just
      ? ['Invited the team']
      : [
          'Invited the team to both',
          `Posted the welcome message in #${names.client}`,
          r.email ? `Sent a Slack Connect invite to ${escapeMrkdwn(r.email)}` : 'Invited nobody from the client',
          `${settings.createDashboard ? 'Made' : 'Asked for'} the dashboard “${r.key}”`,
        ];
    return {
      text: `Test run for ${name}`,
      blocks: [
        section(
          `:test_tube: *Test run for ${name}.*${by} Nothing was created. For real, I would have:\n` +
            [...channels, ...rest].map((l) => `• ${l}`).join('\n'),
        ),
      ],
    };
  }
  const failed = r.status === 'partly';
  const [ready, unfinished] = r.just
    ? [`The channels for ${name} are ready`, `The channels for ${name} are only partly ready`]
    : [`${name} is set up`, `${name} is only partly set up`];
  return {
    text: failed ? unfinished : ready,
    blocks: [
      section(`${failed ? `:warning: *${unfinished}.*` : `:tada: *${ready}.*`}${by}\n${stepLines(r).join('\n')}`),
      ...(r.problems.length
        ? [
            section(
              r.problems
                .map((p) => `• ${escapeMrkdwn(p)}`)
                .join('\n')
                .slice(0, 2900),
            ),
          ]
        : []),
      ...(failed ? [actions(button('onboarding_approve', 'Try again', r, 'primary'))] : []),
    ],
  };
}
