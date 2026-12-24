import { classifyChannelName } from '../config/resolver.js';
import { createDashboardProject } from '../integrations/dashboard.js';
import { createPeople, listChannels, whoAmI } from '../schedules/draft-pipeline.js';
import { escapeMrkdwn } from './card-builder.js';
import { sendWelcome, UNSURE_ERRORS, withoutRetries } from './client-send.js';
import { fromRichText, toRichText, withoutTags } from './draft-richtext.js';
import { companyDomain, knownClients, matchClient, squash } from './onboarding-match.js';
import {
  assertOurs,
  channelNames,
  channelsOf,
  dismissLabel,
  fieldProblems,
  firstNames,
  loadCard,
  MAX_WELCOME_CHARS,
  newRecord,
  notReady,
  onboardingSettings,
  postCard,
  RUN_LIFE_MS,
  recentCards,
  saveCard,
} from './onboarding-record.js';
import { welcomeAfter, welcomeMessage } from './onboarding-welcome.js';

/**
 * Setting up a new client: two channels, the team, the welcome message, the client's invite and the dashboard. Or,
 * when that is all someone asked for, only the channels with the team in them.
 *
 * THE ONLY CODE THAT CREATES CHANNELS OR INVITES ANYONE. It runs when an approver taps Approve on a card
 * (`onboarding-record.js`), and trusts nothing it is told except who tapped, on which card, and which version of it
 * they saw. The rest is read again from Slack.
 *
 *  - Nothing is created unless the card is live, waiting, and unchanged since the person saw it.
 *  - A channel that already has the name is only used if the card said so. Otherwise one client's contact could be
 *    invited into another client's channel.
 *  - One run at a time: a reaction on the card is the lock, because Slack accepts it only once, whoever asks.
 *  - Each step is written to the card as it finishes, and never done twice. A client invite whose outcome Slack
 *    didn't confirm is not sent again until a person has looked and taps Try again.
 *  - It posts in the new team channel. In the client's channel it posts one thing, once: the welcome message that was
 *    on the card, word for word (`sendWelcome` in `client-send.js`). Before the invite, so it is there when they join.
 */

export const LOCK_REACTION = 'gear';

/** Cards this process is setting up right now. @type {Set<string>} */
const inFlight = new Set();

/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('./onboarding-record.js').Card} Card */
/** @typedef {import('./onboarding-record.js').Onboarding} Onboarding */
/** @typedef {import('./onboarding-record.js').Steps} Steps */
/** @typedef {import('../schedules/draft-pipeline.js').WorkspaceChannel} WorkspaceChannel */
/** @typedef {{ info: Function, error: Function }} Logger */
/** @typedef {{ name: string, website: string, email: string, key: string, designers: string[], just?: Onboarding['just'], welcome?: string }} Typed - Without `just` or `welcome`, a card keeps what it had. */

/** What a Slack error means for the person reading the card. @type {Record<string, string>} */
const MEANING = {
  missing_scope: 'the bot doesn’t have this Slack permission yet. An admin needs to update the app',
  restricted_action: 'the workspace’s settings don’t let the bot do this. An admin can allow it',
  no_permission: 'the workspace’s settings don’t let the bot do this. An admin can allow it',
  name_taken: 'the name is taken by a channel I can’t see. It may be archived, or private without me in it',
  not_in_channel: 'I’m not in that channel. Invite me, then try again',
  not_paid: 'Slack Connect needs a paid Slack plan',
  invalid_email: 'Slack doesn’t accept that email address',
  ratelimited: 'Slack is asking to slow down. Try again in a minute',
};

/** @param {any} e @returns {string} */
const said = (e) => e?.data?.error || (e?.code === 'slack_webapi_rate_limited_error' ? 'ratelimited' : '');
/** @param {any} e @returns {string} */
const explain = (e) => (said(e) ? MEANING[said(e)] || `Slack said ${said(e)}` : e?.message || 'no reason given');

/** @param {Map<string, WorkspaceChannel>} channels @param {string} name */
const named = (channels, name) => [...channels.values()].find((c) => c.name === name)?.id || '';

// ---- Making and changing a card -------------------------------------------------------------------

/**
 * Fill in what the card has to say about channels and clients that already exist.
 * @param {{ conventions: Conventions, channels: Map<string, WorkspaceChannel>, record: Onboarding }} args
 * @returns {Pick<Onboarding, 'found_internal' | 'found_client' | 'note'>}
 */
export function surroundings({ conventions, channels, record }) {
  const names = channelNames(record.key);
  const match = matchClient(
    { company: record.name, email: record.email, website: record.website, title: record.title },
    knownClients(conventions, channels.values()),
  );
  const before = record.paid_before;
  const note = !match
    ? before && `They paid us before, for “${before}”. If you work with them now, tap “${dismissLabel(record)}”.`
    : match.sure
      ? `This looks like ${match.client.name}, who we already work with: ${match.why}.`
      : `This may be ${match.client.name}, who we already work with: ${match.why}. If so, tap “${dismissLabel(record)}”.`;
  return { found_internal: named(channels, names.internal), found_client: named(channels, names.client), note };
}

/** A text as the Edit form gives it back, to tell whether someone changed it. @param {string} text */
const asInForm = (text) => fromRichText(toRichText(text));

/**
 * The welcome message for what a card says now. What someone wrote themselves stays theirs.
 * @param {{ client: WebClient, conventions: Conventions, before: Onboarding, after: Pick<Onboarding, 'name' | 'website' | 'just'>, given?: string }} args - `given`: the text as someone just left it.
 * @returns {Promise<Pick<Onboarding, 'welcome' | 'welcome_own'>>}
 */
export async function welcomeFor({ client, conventions, before, after, given }) {
  if (after.just) return { welcome: '', welcome_own: false };
  const { welcomeSender } = onboardingSettings(conventions);
  const [first] = welcomeSender ? await firstNames(client, [welcomeSender]) : [];
  const contact = first === welcomeSender ? '' : first;
  const standard = welcomeMessage({ name: after.name, website: after.website, contact });
  const changed = given !== undefined && asInForm(given) !== asInForm(before.welcome);
  const text = changed ? given : before.welcome;
  if (!text) return { welcome: standard, welcome_own: false };
  const welcome = welcomeAfter({ welcome: text, own: changed || before.welcome_own, before, after, contact });
  return { welcome, welcome_own: asInForm(welcome) !== asInForm(standard) };
}

/** The short name suggested for a client, in the style of the channels we have: "Fuse AI" → "fuseai". @param {string} name */
export const suggestKey = (name) => squash(name.normalize('NFKD')).slice(0, 40);

/** @typedef {{ problems: Record<string, string> } | { card: Card }} Saved - `problems` by field. */

/**
 * Save what an approver typed into the form, or asked for in the card's thread: a change to a card, or a new card
 * when there is none.
 * @param {{ client: WebClient, conventions: Conventions, userId: string, typed: Typed, channelId?: string, ts?: string, rev?: number }} args
 * @returns {Promise<Saved>}
 */
export async function submitForm(args) {
  const { approvers } = onboardingSettings(args.conventions);
  if (!approvers.includes(args.userId)) return { problems: { name: 'Only an approver can do this.' } };
  return saveTyped(args);
}

/**
 * Someone on the team asks for a client's channels, or for the whole setup. It only makes a new card: an approver
 * still has to approve it, so anyone on the team may ask.
 * @param {{ client: WebClient, conventions: Conventions, userId: string, typed: Typed }} args
 * @returns {Promise<Saved>}
 */
export async function askForChannels({ client, conventions, userId, typed }) {
  if (!onboardingSettings(conventions).enabled) return { problems: { name: 'Client onboarding is switched off.' } };
  const people = createPeople({ client, conventions, ...(await whoAmI(client)) });
  const { side, isBot } = await people.get(userId);
  if (side !== 'team' || isBot) return { problems: { name: 'Only someone on our team can ask for this.' } };
  const key = typed.key || suggestKey(typed.name);
  if (typed.just) {
    const channels = await listChannels(client);
    const names = channelsOf({ just: typed.just }).map((kind) => channelNames(key)[kind]);
    if (names.every((name) => named(channels, name))) {
      const which = names.map((name) => `<#${named(channels, name)}>`).join(' and ');
      return { problems: { key: `${which} already exist${names.length > 1 ? '' : 's'}.` } };
    }
  }
  return saveTyped({ client, conventions, userId, typed: { ...typed, key } });
}

/**
 * @param {{ client: WebClient, conventions: Conventions, userId: string, typed: Typed, channelId?: string, ts?: string, rev?: number }} args
 * @returns {Promise<Saved>}
 */
async function saveTyped({ client, conventions, userId, typed, channelId, ts, rev }) {
  const settings = onboardingSettings(conventions);
  const { teamId, botUserId } = await whoAmI(client);
  const clean = {
    name: typed.name.replace(/\s+/g, ' ').trim().slice(0, 80),
    website: typed.website.trim(),
    email: typed.email.trim().toLowerCase(),
    key: typed.key.trim().toLowerCase().replace(/^#/, ''),
    designers: [...new Set(typed.designers)].filter((id) => !settings.team.includes(id)),
  };
  /** @type {Record<string, string>} */
  const problems = { ...fieldProblems(clean, settings) };

  const people = createPeople({ client, conventions, teamId, botUserId });
  for (const id of clean.designers) {
    const person = await people.get(id);
    if (person.side !== 'team' || person.isBot) problems.designers = 'Pick people from our own team only.';
  }
  let given = typed.welcome;
  if (given !== undefined) {
    for (const [, id] of given.matchAll(/<@([A-Z0-9]+)/g)) await people.get(id);
    given = withoutTags(given, people.nameOf).text;
    if (!given) problems.welcome = 'There is no text in the welcome message.';
    else if (given.length > MAX_WELCOME_CHARS) {
      problems.welcome = `That is ${given.length} characters, and I can post at most ${MAX_WELCOME_CHARS}. Shorten it.`;
    }
  }
  const card = channelId && ts ? await loadCard({ client, channelId, ts, botUserId }) : null;
  if (ts && !card) problems.name = 'I can’t find that card any more.';
  if (card && (card.record.rev !== rev || !canEdit(card.record))) {
    problems.name = 'The card changed while this was open. Close this and tap Edit again.';
  }
  const other = (await recentCards({ client, settings })).find(
    (c) => c.ts !== ts && c.record.key === clean.key && !['dismissed', 'existing'].includes(c.record.status),
  );
  if (other) problems.key ||= `Another card already has this name: ${other.record.name}.`;
  if (Object.keys(problems).length) return { problems };

  const base = card?.record || newRecord({ started_by: userId, test: settings.dryRun });
  // Nothing exists from this card yet, or it could not be changed: it starts over.
  const record = {
    ...base,
    ...clean,
    just: typed.just ?? base.just,
    guessed: base.guessed && clean.name === base.name,
    status: /** @type {const} */ ('waiting'),
    problems: [],
    steps: {},
    approved_by: '',
    approved_at: 0,
  };
  Object.assign(
    record,
    surroundings({ conventions, channels: await listChannels(client), record }),
    await welcomeFor({ client, conventions, before: base, after: record, given }),
  );
  if (!card) return { card: await postCard({ client, conventions, record }) };
  await unlock(client, card);
  return { card: await saveCard({ client, conventions, card, patch: record }) };
}

/** A card can be changed until something has been created from it. @param {Onboarding} r */
export const canEdit = (r) =>
  ['waiting', 'existing', 'dismissed'].includes(r.status) ||
  (r.status === 'partly' && !r.steps.internal && !r.steps.client);

/**
 * "Not a new client". Returns what to tell the person who tapped, or ''.
 * @param {{ client: WebClient, conventions: Conventions, channelId: string, ts: string, rev: number, userId: string }} args
 * @returns {Promise<string>}
 */
export async function dismissOnboarding({ client, conventions, channelId, ts, rev, userId }) {
  if (!onboardingSettings(conventions).approvers.includes(userId)) return 'Only an approver can do this.';
  const { botUserId } = await whoAmI(client);
  const card = await loadCard({ client, channelId, ts, botUserId });
  if (!card || card.record.rev !== rev || card.record.status !== 'waiting')
    return 'This card changed. Look at it again.';
  await saveCard({ client, conventions, card, patch: { status: 'dismissed', approved_by: userId } });
  return '';
}

/**
 * A payment came in through a link that has a card. The card learns who paid, and so mostly who to invite.
 * @param {{ client: WebClient, conventions: Conventions, card: Card, payment: import('../integrations/contra-payments.js').Payment }} args
 * @returns {Promise<Card | null>} Null when it has to wait, because the card is being used right now.
 */
export async function addPayment({ client, conventions, card, payment: p }) {
  const { id } = card.record;
  if (inFlight.has(id)) return null;
  inFlight.add(id);
  try {
    const { botUserId } = await whoAmI(client);
    const current = await loadCard({ client, channelId: card.channelId, ts: card.ts, botUserId });
    if (!current || current.record.status === 'running') return null;
    const { record: r } = current;
    const waiting = r.status === 'waiting';
    const learned = waiting && !r.just && !r.email && p.email;
    const record = {
      ...r,
      payments: [...new Set([...r.payments, ...p.ids])],
      paid_at: p.paidAt,
      payer: p.payer,
      paid_before: p.earlier[0] || r.paid_before,
      email: learned ? p.email : r.email,
    };
    if (waiting) {
      record.website ||= companyDomain(record.email);
      const channels = await listChannels(client);
      Object.assign(
        record,
        surroundings({ conventions, channels, record }),
        await welcomeFor({ client, conventions, before: r, after: record }),
      );
    }
    const saved = await saveCard({ client, conventions, card: current, patch: record });
    // A changed card notifies nobody, so what matters is said in its thread.
    const by = p.payer ? ` by ${escapeMrkdwn(p.payer)}` : '';
    const text = learned
      ? `This was paid${by}. I added their email, ${escapeMrkdwn(p.email)}, as the contact. If someone else should get the invite, reply with their email.`
      : waiting
        ? `This was paid${by}. It’s still waiting for your approval.`
        : r.steps.invite === 'none' && p.email
          ? `This was paid${by}, ${escapeMrkdwn(p.email)}. Nobody from the client was invited yet, so invite them from <#${r.steps.client}>.`
          : '';
    if (text) {
      await client.chat.postMessage({
        channel: card.channelId,
        thread_ts: card.ts,
        text,
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      });
    }
    return saved;
  } finally {
    inFlight.delete(id);
  }
}

// ---- Setting it up --------------------------------------------------------------------------------

/** @param {WebClient} client @param {Card} card */
const unlock = (client, card) =>
  client.reactions.remove({ channel: card.channelId, timestamp: card.ts, name: LOCK_REACTION }).catch(() => {});

/**
 * Approve, or try again. Returns what to tell the person who tapped, or '' when the card says it all.
 * @param {{ client: WebClient, conventions: Conventions, channelId: string, ts: string, rev: number, userId: string, logger?: Logger, now?: () => number, sender?: WebClient, makeDashboard?: typeof createDashboardProject }} args
 * @returns {Promise<string>}
 */
export async function approveOnboarding({
  client,
  conventions,
  channelId,
  ts,
  rev,
  userId,
  logger = console,
  now = Date.now,
  sender = withoutRetries(client),
  makeDashboard = createDashboardProject,
}) {
  const settings = onboardingSettings(conventions);
  const { botUserId } = await whoAmI(client);

  /** @param {Card | null} card @returns {string} Why it can't be set up, or ''. */
  const objection = (card) => {
    if (!settings.enabled) return 'Client onboarding is switched off.';
    if (!settings.approvers.includes(userId)) return 'Only an approver can do this.';
    if (!card) return 'I can’t find that card any more.';
    const { record: r } = card;
    if (r.test !== settings.dryRun) return 'This card is from before the bot’s test run was switched on or off.';
    if (r.status === 'running' && now() - r.running_since < RUN_LIFE_MS) return 'This is already being set up.';
    if (!['waiting', 'partly', 'running'].includes(r.status)) return 'This card is closed.';
    if (r.rev !== rev) return 'This card changed since you opened it. Look at it again, then tap the button.';
    return notReady(r, settings);
  };

  let card = await loadCard({ client, channelId, ts, botUserId });
  let why = objection(card);
  if (why || !card) return why;
  const { id } = card.record;
  if (inFlight.has(id)) return 'This is already being set up.';
  inFlight.add(id);
  let locked = false;
  try {
    try {
      await client.reactions.add({ channel: channelId, timestamp: ts, name: LOCK_REACTION });
    } catch (e) {
      // A run cut off by a restart leaves its lock behind. Only then may it be taken over.
      if (said(e) !== 'already_reacted') throw e;
      if (card.record.status !== 'running') return 'This is already being set up.';
    }
    locked = true;
    card = await loadCard({ client, channelId, ts, botUserId });
    why = objection(card);
    if (why || !card) return why;
    return await setUp({ client, conventions, card, botUserId, userId, logger, now, sender, makeDashboard });
  } finally {
    if (locked && card) await unlock(client, card);
    inFlight.delete(id);
  }
}

/**
 * @param {{ client: WebClient, conventions: Conventions, card: Card, botUserId: string, userId: string, logger: Logger, now: () => number, sender: WebClient, makeDashboard: typeof createDashboardProject }} args
 * @returns {Promise<string>}
 */
async function setUp({ client, conventions, card: first, botUserId, userId, logger, now, sender, makeDashboard }) {
  const settings = onboardingSettings(conventions);
  let card = first;
  const { key, name, email, website, designers, just, welcome } = card.record;
  const kinds = channelsOf(card.record);
  const names = channelNames(key);
  /** @type {Steps} */
  const steps = { ...card.record.steps };
  const save = async (/** @type {Partial<Onboarding>} */ patch = {}) => {
    card = await saveCard({ client, conventions, card, patch: { steps: { ...steps }, ...patch } });
  };

  // The channels must be as the card showed them, or be ones an earlier run of this very card made.
  const channels = await listChannels(client);
  for (const kind of kinds) {
    const there = named(channels, names[kind]);
    if (steps[kind] || there === card.record[`found_${kind}`]) continue;
    const info = there ? /** @type {any} */ ((await client.conversations.info({ channel: there })).channel) : null;
    const since = card.record.approved_at;
    if (since && info?.creator === botUserId && info.created * 1000 >= since - 60_000) {
      steps[kind] = there;
      continue;
    }
    await save({ ...surroundings({ conventions, channels, record: card.record }), status: 'waiting' });
    return `#${names[kind]} ${there ? 'now exists' : 'is no longer there'}. I updated the card, so check it and approve again.`;
  }

  await save({
    status: 'running',
    problems: [],
    approved_by: userId,
    approved_at: card.record.approved_at || now(),
    running_since: now(),
  });
  logger.info(`Onboarding ${key}: approved by ${userId}${card.record.test ? ' (test run)' : ''}.`);

  if (card.record.test) {
    await save({ status: 'done' });
    return '';
  }

  /** @type {string[]} */
  const problems = [];
  const attempt = async (/** @type {string} */ what, /** @type {() => Promise<void>} */ work) => {
    try {
      await work();
    } catch (e) {
      logger.error(`Onboarding ${key}: ${what} failed: ${/** @type {any} */ (e).message}`);
      problems.push(`${what}: ${explain(e)}.`);
    }
    await save();
  };

  for (const kind of kinds) {
    if (steps[kind]) continue;
    await attempt(`#${names[kind]}`, async () => {
      const found = card.record[`found_${kind}`];
      if (found) {
        if (!channels.get(found)?.isMember) throw Object.assign(new Error(), { data: { error: 'not_in_channel' } });
        if (kind === 'internal') await assertOurs({ client, conventions, channelId: found, name: names.internal });
        steps[kind] = found;
        return;
      }
      const res = await client.conversations.create({ name: names[kind], is_private: kind === 'client' });
      steps[kind] = /** @type {any} */ (res.channel).id;
    });
  }

  const team = [...new Set([...settings.team, ...designers])];
  let teamInClient = 0;
  if (!steps.team) {
    await attempt('Inviting the team', async () => {
      /** @type {string[]} */
      const missed = [];
      for (const kind of kinds) {
        const channel = steps[kind];
        if (!channel) continue;
        for (const user of team) {
          try {
            await client.conversations.invite({ channel, users: user });
          } catch (e) {
            if (said(e) !== 'already_in_channel') {
              missed.push(`${(await firstNames(client, [user]))[0]} to #${names[kind]} (${explain(e)})`);
              continue;
            }
          }
          if (kind === 'client') teamInClient++;
        }
      }
      if (missed.length) throw new Error(`I couldn’t add ${missed.join(', ')}`);
      steps.team = kinds.every((kind) => steps[kind]);
    });
  }

  const finish = async () => {
    await save({ status: problems.length ? 'partly' : 'done', problems });
    logger.info(`Onboarding ${key}: ${problems.length ? `partly done, ${problems.length} problem(s)` : 'done'}.`);
    return '';
  };
  if (just) return await finish();

  const theirs = steps.client;
  if (theirs && steps.welcome !== 'sent') {
    await attempt('Sending the welcome message', async () => {
      steps.welcome = 'sending';
      await save();
      const result = await sendWelcome({
        client,
        sender,
        card,
        targetId: theirs,
        name: names.client,
        text: welcome,
        logger,
      });
      if (result.status === 'sent') {
        steps.welcome = 'sent';
        return;
      }
      if (result.status === 'unknown') {
        steps.welcome = 'unsure';
        throw new Error('Slack didn’t confirm it. Try again posts it only if it isn’t there');
      }
      delete steps.welcome;
      const { reason } = /** @type {{ reason: string }} */ (result);
      throw Object.assign(new Error(reason), result.status === 'failed' && { data: { error: reason } });
    });
  }

  if (!email) steps.invite = 'none';
  else if (steps.client && steps.invite !== 'sent') {
    if (steps.invite === 'sending') {
      // The last run stopped right here, so nobody knows whether the email went out.
      steps.invite = 'unsure';
      problems.push(`I can’t tell if ${email} was invited. Look in #${names.client} first. Try again sends an invite.`);
    } else if (!steps.team && !teamInClient) {
      problems.push(`I held the invite to ${email}, because nobody from the team is in #${names.client} yet.`);
    } else await attempt(`Inviting ${email}`, () => inviteClient({ client, sender, steps, email, names, save }));
  }

  // Only for a client that has its channels: until then the name can still change.
  if (!steps.dashboard && steps.internal && steps.client) {
    await attempt('Making the dashboard', async () => {
      const made =
        settings.createDashboard &&
        (await makeDashboard(key, { name, website }, { key: `onboarding:${card.record.id}`, approvedBy: userId }));
      steps.dashboard = made ? 'made' : 'by_hand';
    });
  }

  const { internal } = steps;
  if (internal && steps.client && !steps.intro) {
    await attempt('Posting in the team channel', async () => {
      await assertOurs({ client, conventions, channelId: internal, name: names.internal });
      const text = introMessage({ record: { ...card.record, steps }, settings });
      await client.chat.postMessage({ channel: internal, text, unfurl_links: false, unfurl_media: false });
      steps.intro = true;
    });
  }

  return await finish();
}

/**
 * Send the client's contact a Slack Connect invite to their channel. Slack emails them.
 * @param {{ client: WebClient, sender: WebClient, steps: Steps, email: string, names: { client: string }, save: () => Promise<void> }} args
 */
async function inviteClient({ client, sender, steps, email, names, save }) {
  const channel = /** @type {string} */ (steps.client);
  const info = /** @type {any} */ ((await client.conversations.info({ channel })).channel);
  if (info?.name !== names.client || classifyChannelName(info.name).kind !== 'client-external') {
    throw new Error(`#${info?.name || channel} isn’t the client’s channel, so I invited nobody`);
  }
  steps.invite = 'sending';
  await save();
  try {
    // Not limited: clients bring in the rest of their team themselves.
    await sender.conversations.inviteShared({ channel, emails: [email], external_limited: false });
    steps.invite = 'sent';
  } catch (e) {
    const error = said(e);
    if (error === 'already_in_channel') {
      steps.invite = 'sent';
      return;
    }
    if (error && !UNSURE_ERRORS.has(error)) {
      delete steps.invite;
      throw new Error(`${explain(e)}. You can also invite them by hand from #${names.client}`);
    }
    steps.invite = 'unsure';
    throw new Error(`Slack didn’t confirm it. Look in #${names.client} first. Try again sends another invite`);
  }
}

/**
 * The first message in the new team channel.
 * @param {{ record: Onboarding, settings: import('./onboarding-record.js').OnboardingSettings }} args
 */
function introMessage({ record: r, settings }) {
  const { steps } = r;
  /** @type {Record<string, string>} */
  const invited = {
    sent: `${r.email} has been invited to it.`,
    none: 'Nobody from the client is invited yet, because there was no email.',
  };
  const syncs = steps.internal !== r.found_internal || steps.client !== r.found_client;
  const todo = [
    steps.dashboard === 'by_hand' &&
      `${settings.dashboardOwner ? `<@${settings.dashboardOwner}> please make` : 'Make'} the dashboard, with \`${r.key}\` as its link.`,
    syncs
      ? 'The daily dashboard sync is on. It starts by itself once the dashboard exists.'
      : 'Both channels existed before, so the daily dashboard sync has to be switched on in the bot’s config.',
    steps.welcome !== 'sent' &&
      `The welcome message isn’t in <#${steps.client}> yet. The card with the approval says why, and can try again.`,
    'The bot’s client updates and silence alerts aren’t part of this. They need this client added in its config.',
  ].filter(Boolean);
  return (
    `:tada: *${escapeMrkdwn(r.name)}* is a new client, approved by <@${r.approved_by}>.\n` +
    `Their channel is <#${steps.client}>${steps.welcome === 'sent' ? ', with the welcome message in it' : ''}. ${invited[steps.invite || ''] || `The invite to ${r.email} hasn’t gone out yet.`}\n` +
    todo.map((t) => `• ${t}`).join('\n')
  );
}

// ---- What the daily dashboard sync needs ----------------------------------------------------------

/**
 * Clients set up this way, as the daily dashboard sync wants them: dashboard link → its two channels. They are the
 * pairs of channels where the bot made at least one, which stays true however long the project runs.
 * @param {{ client: WebClient, conventions: Conventions }} args
 * @returns {Promise<Record<string, { client_channel: string, internal_channel: string }>>}
 */
export async function onboardedProjects({ client, conventions }) {
  const settings = onboardingSettings(conventions);
  if (!settings.enabled || settings.dryRun) return {};
  const { botUserId } = await whoAmI(client);
  const channels = [...(await listChannels(client)).values()];
  /** @type {Record<string, { client_channel: string, internal_channel: string }>} */
  const projects = {};
  for (const theirs of channels) {
    const { kind, clientKey } = classifyChannelName(theirs.name);
    const ours = channels.find((c) => clientKey && c.name === channelNames(clientKey).internal);
    if (kind !== 'client-external' || !clientKey || !ours) continue;
    if (![theirs.creator, ours.creator].includes(botUserId)) continue;
    projects[clientKey] = { client_channel: theirs.id, internal_channel: ours.id };
  }
  return projects;
}
