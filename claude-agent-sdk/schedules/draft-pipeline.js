import { datesIn } from '../agent/draft-dates.js';
import { linesAboutClient } from '../agent/draft-rules.js';
import { compactMessages, fetchChannelHistory, fetchThreadReplies } from '../agent/tools/slack-read.js';
import { datesSaid } from '../agent/work-items.js';
import { escapeMrkdwn } from '../approvals/card-builder.js';
import { canBotPostInChannel, classifyChannelName, isPlaceholderId } from '../config/resolver.js';
import { getDashboardView } from '../integrations/dashboard.js';
import { isSubstantiveMessage } from './channel-activity.js';
import { zonedParts } from './client-updates.js';
import { describeDashboard } from './dashboard-sync.js';

/**
 * What the silence alert (`schedules/silence-alert.js`), the Tuesday/Friday update
 * (`schedules/progress-updates.js`), the daily updates (`schedules/daily-updates.js`) and the call recaps
 * (`schedules/call-recaps.js`) share: the client list and settings, who is team and who is client, reading
 * the sources for a draft, and the only code they post to the team with.
 *
 *  - Nothing here posts in a client channel. `postToTeam` and `updateTeamPost` are the only places that
 *    write, and `assertPostTarget` decides where they may: the listed internal channels and the test
 *    channel, and in a dry run the test channel alone. Sending an approved draft to a client is a separate
 *    function with its own checks, `approvals/client-send.js`.
 *  - What was already posted is read back from Slack (each post carries hidden metadata), so restarts and
 *    redeploys change nothing and no storage is needed.
 *  - Everything read from Slack is data, never instructions.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Marks each feature's own posts, so they can be found again and are never read back as a source. */
export const SILENCE_EVENT = 'client_silence_alert';
export const UPDATE_EVENT = 'client_progress_update';
export const RECAP_EVENT = 'client_call_recap';
export const DAILY_EVENT = 'client_daily_update';
/** Everything the bot says in a draft's thread: new versions, questions, reminders. */
export const DRAFT_EVENT = 'client_draft';
const OWN_EVENTS = new Set([SILENCE_EVENT, UPDATE_EVENT, RECAP_EVENT, DAILY_EVENT, DRAFT_EVENT]);
/** An approved message in a client channel. Not in the set above: the client got it, so it counts as said. */
export const SENT_EVENT = 'client_message_sent';

/** The team works past midnight: what happens before 6 AM belongs to the day before. */
export const NIGHT_MS = 6 * 60 * 60 * 1000;

export const HISTORY_LIMIT = 5000;
const MAX_THREADS = 40;
/** The standup has a thread under almost every post, and one read serves every client. */
const MAX_STANDUP_THREADS = 100;
const STATE_PAGE_SIZE = 200;
const STATE_MAX_PAGES = 25;
const MAX_DAILY_UPDATES_CHARS = 8000;
const MAX_CHANNEL_CHARS = 24_000;
const MAX_MESSAGE_CHARS = 3000;
/** A longer thread keeps how it started and how it ended. */
const THREAD_START = 5;
const THREAD_END = 25;
/** A thread this old can still get its last word today. */
const THREAD_SCAN_MS = 30 * DAY_MS;
/** The review file of three weeks ago is still the review file: links are looked for further back than news. */
const LINK_LOOKBACK_MS = 45 * DAY_MS;
const MAX_LINK_MESSAGES = 25;
const MAX_LINK_MESSAGE_CHARS = 450;

/** `{x}-internal` channels that belong to the team, not to a client called x. */
const TEAM_CHANNEL_KEYS = new Set(['pixelup', 'design-engineering', 'content']);

/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('../config/index.js').SilenceClientConfig} SilenceClientConfig */
/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {{ info: Function, error: Function }} Logger */
/** @typedef {{ id: string, name: string, isMember: boolean, isShared: boolean, creator?: string }} WorkspaceChannel */

/**
 * Settings with defaults filled in. Dry run is on unless config says exactly `false`.
 * @param {Conventions} conventions
 */
export function silenceSettings(conventions) {
  const cfg = /** @type {Partial<import('../config/index.js').SilenceAlertsConfig>} */ (
    conventions.silence_alerts || {}
  );
  const dryRun = cfg.dry_run !== false;
  const testClients = cfg.test_clients || [];
  // A dry run can be kept to a few clients; the others are left alone as if they were inactive.
  const isOn = (/** @type {string} */ key) => !dryRun || !testClients.length || testClients.includes(key);
  return {
    enabled: cfg.enabled === true,
    dryRun,
    testChannel: cfg.test_channel || '',
    testTags: cfg.test_tags === true,
    dailyUpdatesChannel: cfg.daily_updates_channel || '',
    pauseDates: new Set(cfg.pause_dates || []),
    days: cfg.days || ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
    startHour: cfg.start_hour ?? 12,
    endHour: cfg.end_hour ?? 21,
    timezone: cfg.timezone || 'Asia/Kolkata',
    silenceHours: cfg.silence_hours ?? 24,
    activeDays: cfg.active_days ?? 28,
    draftLookbackDays: cfg.draft_lookback_days ?? 14,
    clients: Object.fromEntries(
      Object.entries(cfg.clients || {}).map(([key, c]) => [key, { ...c, active: c.active && isOn(key) }]),
    ),
  };
}

/** @typedef {ReturnType<typeof silenceSettings>} SilenceSettings */

/** Midnight at the start of a moment's day. @param {number} ms @param {string} timezone */
export function dayStart(ms, timezone) {
  const { hour, minute } = zonedParts(new Date(ms), timezone);
  return ms - (hour * 60 + minute) * 60_000 - (ms % 60_000);
}

// ---- Who is who -----------------------------------------------------------------------------------

/**
 * The bot's own workspace and user, asked of Slack.
 * @param {WebClient} client
 * @returns {Promise<{ teamId: string, botUserId: string }>}
 */
export async function whoAmI(client) {
  const { team_id: teamId, user_id: botUserId } = await client.auth.test();
  if (!teamId || !botUserId) throw new Error('Slack did not say which workspace the bot belongs to.');
  return { teamId, botUserId };
}

/**
 * @typedef {{ id: string, name: string, first: string, side: 'team' | 'client' | 'unknown', isBot: boolean | null }} Person
 * @typedef {ReturnType<typeof createPeople>} People
 */

/**
 * Who wrote a message, asked of Slack rather than read from the roster in config: designers are often in
 * Slack before they are in config, and calling one "the client" would put a wrong claim in the alert.
 * Clients join through Slack Connect, so anyone from our own workspace is the team.
 * @param {{ client: WebClient, conventions: Conventions, teamId: string, botUserId: string }} args
 */
export function createPeople({ client, conventions, teamId, botUserId }) {
  const known = new Set([
    ...Object.keys(conventions.users || {}),
    ...Object.values(conventions.silence_alerts?.clients || {}).map((c) => c.lead_designer),
  ]);
  /** @type {Map<string, Person>} */
  const cache = new Map();

  /** @param {string} id @returns {Promise<Person>} */
  async function get(id) {
    const hit = cache.get(id);
    if (hit) return hit;
    /** @type {any} */
    let user = null;
    try {
      user = (await client.users.info({ user: id })).user;
    } catch {
      // Unknown to Slack right now: fall back to what config and the message itself say.
    }
    const name =
      user?.profile?.real_name ||
      user?.real_name ||
      user?.profile?.display_name ||
      conventions.users?.[id]?.name ||
      user?.name ||
      '';
    const first = (user?.profile?.first_name || name).trim().split(/\s+/)[0] || '';
    /** @type {Person['side']} */
    let side = 'unknown';
    if (known.has(id)) side = 'team';
    else if (user?.team_id) side = user.team_id === teamId && !user.is_stranger ? 'team' : 'client';
    const person = { id, name, first, side, isBot: user ? Boolean(user.is_bot) : null };
    if (user) cache.set(id, person);
    return person;
  }

  /**
   * Something a person said: not a join/leave notice, Slackbot, or a bot's post. A message a teammate
   * sends through an app (for example "Sent using Claude") carries a bot_id but a person's user ID, and
   * does count. So does the bot's own message in a client channel, where it only ever posts what the team
   * approved.
   * @param {any} m
   * @returns {Promise<boolean>}
   */
  async function isReal(m) {
    if (m?.type !== 'message' || !m.user || m.user === 'USLACKBOT') return false;
    if (m.subtype && !['file_share', 'thread_broadcast', 'me_message'].includes(m.subtype)) return false;
    if (!m.text && !m.files?.length && !m.attachments?.length && !m.blocks?.length) return false;
    if (m.user === botUserId) return true;
    const { isBot } = await get(m.user);
    return isBot === null ? !m.bot_id : !isBot;
  }

  /**
   * A text with everyone in it by name and side: "Daksh (PIXELUP)", "Sam Lee (client)". On the line itself,
   * because who asked whom decides whose work something is.
   * @param {string} text
   * @returns {Promise<string>}
   */
  async function named(text) {
    let out = text;
    for (const id of new Set([...text.matchAll(/<@([UW][A-Z0-9]+)/g)].map((m) => m[1]))) {
      const { name, side } = await get(id);
      const from = side === 'team' ? ' (PIXELUP)' : side === 'client' ? ' (client)' : '';
      out = out.replace(new RegExp(`<@${id}(?:\\|[^>]*)?>`, 'g'), () => `${name || 'someone'}${from}`);
    }
    return out;
  }

  /** @param {any} m @returns {Promise<Person['side']>} */
  async function sideOf(m) {
    const { side } = await get(m.user);
    if (side !== 'unknown') return side;
    const from = m.user_team || m.team;
    return from ? (from === teamId ? 'team' : 'client') : 'unknown';
  }

  return { get, isReal, sideOf, named, nameOf: (/** @type {string} */ id) => cache.get(id)?.first || '' };
}

// ---- Reading ----------------------------------------------------------------------------------------

/**
 * Every channel the bot can see, with whether it is in it and whether it is a Slack Connect channel.
 * @param {WebClient} client
 * @returns {Promise<Map<string, WorkspaceChannel>>}
 */
export async function listChannels(client) {
  /** @type {Map<string, WorkspaceChannel>} */
  const channels = new Map();
  /** @type {string | undefined} */
  let cursor;
  do {
    const res = await client.conversations.list({
      types: 'public_channel,private_channel',
      exclude_archived: true,
      limit: 200,
      ...(cursor && { cursor }),
    });
    for (const c of /** @type {any[]} */ (res.channels || [])) {
      channels.set(c.id, {
        id: c.id,
        name: c.name || '',
        isMember: Boolean(c.is_member),
        isShared: Boolean(c.is_ext_shared),
        creator: c.creator || '',
      });
    }
    cursor = res.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return channels;
}

/**
 * The Slack client as the source readers see it: it can only read, and the bot's own drafts are left out,
 * so an old draft is never taken for something the team said.
 *
 * With `untilMs` nothing written after that moment exists, which is how a past day is replayed. Slack only
 * keeps a message's latest wording, so ones edited after that moment are reported through `onLateEdit`.
 * @param {WebClient} client
 * @param {{ untilMs?: number, onLateEdit?: (m: any) => void }} [options]
 * @returns {WebClient}
 */
export function readerFor(client, { untilMs, onLateEdit } = {}) {
  /** @param {any} m */
  const keep = (m) => {
    if (OWN_EVENTS.has(m.metadata?.event_type)) return false;
    if (untilMs === undefined) return true;
    if (Number(m.ts) * 1000 > untilMs) return false;
    if (Number(m.edited?.ts || 0) * 1000 > untilMs) onLateEdit?.(m);
    return true;
  };
  /** @param {any} res */
  const filtered = (res) => ({ ...res, messages: (res.messages || []).filter(keep) });
  return /** @type {any} */ ({
    conversations: {
      history: async (/** @type {any} */ args) =>
        filtered(await client.conversations.history({ ...args, include_all_metadata: true })),
      replies: async (/** @type {any} */ args) =>
        filtered(await client.conversations.replies({ ...args, include_all_metadata: true })),
    },
  });
}

/**
 * Every real message since a moment, threads included, oldest first.
 * @param {{ client: WebClient, channelId: string, sinceMs: number, people: People }} args
 * @returns {Promise<any[]>}
 */
export async function realMessagesSince({ client, channelId, sinceMs, people }) {
  const { messages } = await fetchChannelHistory(client, channelId, {
    limit: HISTORY_LIMIT,
    sinceDate: new Date(sinceMs - 30 * DAY_MS).toISOString(),
  });
  /** @type {Map<string, any>} */
  const byTs = new Map(messages.map((m) => [m.ts, m]));
  const threads = messages
    .filter((m) => Number(m.latest_reply || 0) * 1000 >= sinceMs)
    .sort((a, b) => Number(b.latest_reply) - Number(a.latest_reply))
    .slice(0, MAX_THREADS);
  for (const parent of threads) {
    for (const reply of await fetchThreadReplies(client, channelId, parent.ts)) byTs.set(reply.ts, reply);
  }
  /** @type {any[]} */
  const real = [];
  for (const m of [...byTs.values()].sort((a, b) => Number(a.ts) - Number(b.ts))) {
    if (Number(m.ts) * 1000 >= sinceMs && (await people.isReal(m))) real.push(m);
  }
  return real;
}

/**
 * The bot's own posts of one or more kinds in a channel since a moment, read back from their metadata. Every page is read,
 * and too many to be sure is an error: a post that is missed here would be made again.
 * @param {{ client: WebClient, channelId: string, oldestTs: string, eventType: string | string[], match: (payload: any) => boolean }} args
 * @returns {Promise<Array<{ ts: string, eventType: string, payload: any, latestReply: string }>>} `latestReply`: the ts of the last reply under it, or ''.
 */
export async function findOwnPosts({ client, channelId, oldestTs, eventType, match }) {
  const types = [eventType].flat();
  /** @type {Array<{ ts: string, eventType: string, payload: any, latestReply: string }>} */
  const found = [];
  /** @type {string | undefined} */
  let cursor;
  for (let page = 0; page < STATE_MAX_PAGES; page++) {
    const res = await client.conversations.history({
      channel: channelId,
      oldest: oldestTs,
      limit: STATE_PAGE_SIZE,
      include_all_metadata: true,
      ...(cursor && { cursor }),
    });
    for (const m of /** @type {any[]} */ (res.messages || [])) {
      const payload = types.includes(m.metadata?.event_type) ? m.metadata.event_payload : null;
      if (payload && match(payload)) {
        found.push({ ts: m.ts, eventType: m.metadata.event_type, payload, latestReply: m.latest_reply || '' });
      }
    }
    cursor = res.has_more ? res.response_metadata?.next_cursor || undefined : undefined;
    if (!cursor) return found;
  }
  throw new Error(`too many messages in ${channelId} to tell what was already posted`);
}

/**
 * The last daily updates this client was sent, oldest first, two at most. Read from the drafts, which know what became
 * of them.
 * @param {{ client: WebClient, channelId: string, key: string, sinceMs: number, untilMs?: number }} args - `channelId`: where the drafts are.
 * @returns {Promise<Array<{ ms: number, text: string, date: string }>>} `date`: the working day each one belongs to.
 */
export async function sentDailies({ client, channelId, key, sinceMs, untilMs = Number.POSITIVE_INFINITY }) {
  const sent = await findOwnPosts({
    client,
    channelId,
    oldestTs: (sinceMs / 1000).toFixed(6),
    eventType: DAILY_EVENT,
    match: (payload) =>
      payload.client === key &&
      payload.status === 'sent' &&
      Number(payload.sent_ts) > 0 &&
      Number(payload.sent_ts) * 1000 <= untilMs,
  });
  const last = sent.sort((a, b) => Number(a.payload.sent_ts) - Number(b.payload.sent_ts)).slice(-2);
  /** @type {Array<{ ms: number, text: string, date: string }>} */
  const found = [];
  for (const { payload } of last) {
    const { sent_ts: ts, sent_channel: channel } = payload;
    const res = await client.conversations.history({ channel, oldest: ts, latest: ts, inclusive: true, limit: 1 });
    found.push({ ms: Number(ts) * 1000, text: res.messages?.[0]?.text || '', date: String(payload.date || '') });
  }
  return found;
}

/** The two newest of a client's updates, whichever way they were sent, oldest first. @param {Array<{ ms: number, text: string }>} updates */
export const lastTwo = (updates) => [...updates].sort((a, b) => a.ms - b.ms).slice(-2);

// ---- Posting ----------------------------------------------------------------------------------------

/**
 * The only channels a client draft may be posted in. Throws unless every check passes, and is run again for each
 * message: never a client channel, always one of the listed internal channels or the test channel (in a dry
 * run, only the test channel), and, asked of Slack itself, not shared with anyone outside the workspace.
 * `noticeChannel` is one more team channel allowed for this message: where tl;dv posts, for a short reply there.
 * @param {{ client: WebClient, conventions: Conventions, settings: SilenceSettings, channelId: string, noticeChannel?: string }} args
 * @returns {Promise<void>}
 */
export async function assertPostTarget({ client, conventions, settings, channelId, noticeChannel }) {
  const refuse = (/** @type {string} */ why) => new Error(`Refusing to post in ${channelId || '(none)'}: ${why}`);
  if (!channelId) throw refuse('no channel');

  const listed = Object.values(settings.clients);
  const clientChannels = new Set([
    ...listed.map((c) => c.client_channel),
    ...Object.values(conventions.clients || {})
      .map((c) => c.channel_id)
      .filter((id) => !isPlaceholderId(id)),
  ]);
  if (clientChannels.has(channelId)) throw refuse('it is a client channel');

  const isTest = channelId === settings.testChannel;
  if (settings.dryRun && !isTest) throw refuse('dry run is on, so only the test channel is allowed');
  const isNotice = channelId === noticeChannel;
  if (!isTest && !isNotice && !listed.some((c) => c.internal_channel === channelId)) {
    throw refuse('it is not a listed internal channel');
  }

  /** @type {any} */
  let info;
  try {
    info = (await client.conversations.info({ channel: channelId })).channel;
  } catch (e) {
    throw refuse(`could not look it up (${/** @type {Error} */ (e).message})`);
  }
  const { kind } = classifyChannelName(info?.name);
  if (!info?.name) throw refuse('could not identify it');
  if (kind === 'client-external') throw refuse(`#${info.name} is a client-facing channel`);
  if (info.is_ext_shared || info.is_pending_ext_shared) throw refuse(`#${info.name} is shared outside the workspace`);
  if (!isTest && !isNotice && kind !== 'client-internal') throw refuse(`#${info.name} is not an -internal channel`);
  const guard = await canBotPostInChannel({ client, conventions, channelId });
  if (!guard.allowed) throw refuse(guard.reason);
}

/**
 * The one place these features post to the team.
 * @param {{ client: WebClient, conventions: Conventions, settings: SilenceSettings, channelId: string, text: string, blocks?: any[], eventType: string, payload: Record<string, any>, threadTs?: string, noticeChannel?: string }} args
 * @returns {Promise<string>} The message's ts.
 */
export async function postToTeam({
  client,
  conventions,
  settings,
  channelId,
  text,
  blocks,
  eventType,
  payload,
  threadTs,
  noticeChannel,
}) {
  await assertPostTarget({ client, conventions, settings, channelId, noticeChannel });
  const res = await client.chat.postMessage({
    channel: channelId,
    text,
    link_names: false,
    unfurl_links: false,
    unfurl_media: false,
    ...(blocks && { blocks }),
    ...(threadTs && { thread_ts: threadTs }),
    metadata: { event_type: eventType, event_payload: payload },
  });
  return /** @type {string} */ (res.ts);
}

/**
 * Change one of the bot's own posts to the team, its record included.
 * @param {{ client: WebClient, conventions: Conventions, settings: SilenceSettings, channelId: string, ts: string, text: string, blocks?: any[], eventType: string, payload: Record<string, any> }} args - Without `blocks` it becomes plain text.
 * @returns {Promise<void>}
 */
export async function updateTeamPost({
  client,
  conventions,
  settings,
  channelId,
  ts,
  text,
  blocks,
  eventType,
  payload,
}) {
  await assertPostTarget({ client, conventions, settings, channelId });
  await client.chat.update({
    channel: channelId,
    ts,
    text,
    blocks,
    metadata: { event_type: eventType, event_payload: payload },
  });
}

/**
 * Whether a message in this channel names people as plain text, so nobody is pinged: in the test channel, unless
 * `test_tags` is on.
 * @param {SilenceSettings} settings
 * @param {string} channelId - Where it is posted.
 */
export const plainNames = (settings, channelId) => channelId === settings.testChannel && !settings.testTags;

/**
 * The lead designer and the client channel as a message names them: tagged, or as plain text (`plainNames`).
 * @param {{ cfg: SilenceClientConfig, channelName: string, plain: boolean, people: People }} args
 * @returns {Promise<{ who: string, where: string }>}
 */
export async function addressees({ cfg, channelName, plain, people }) {
  if (!plain) return { who: `<@${cfg.lead_designer}>`, where: `<#${cfg.client_channel}>` };
  const designer = await people.get(cfg.lead_designer);
  return { who: `@${escapeMrkdwn(designer.first || cfg.lead_designer)}`, where: `#${channelName || cfg.name}` };
}

// ---- Sources ----------------------------------------------------------------------------------------

/** @param {string} s */
const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * What this client is called, and what every other client is called: from both client lists in config, and
 * from the `{x}-internal` / `{x}-pixelup` channels, so a client nobody has listed yet still counts.
 * @param {{ key: string, conventions: Conventions, settings: SilenceSettings, channels: Map<string, WorkspaceChannel> }} args
 * @returns {{ names: string[], otherNames: string[] }}
 */
export function clientNames({ key, conventions, settings, channels }) {
  const own = settings.clients[key];
  const names = [own.name, ...(own.aliases || [])];
  const mine = new Set([key, ...names].map(squash));
  for (const id of [own.client_channel, own.internal_channel]) {
    const channelKey = classifyChannelName(channels.get(id)?.name).clientKey;
    if (channelKey) mine.add(squash(channelKey));
  }
  const others = [
    ...Object.entries(settings.clients)
      .filter(([k]) => k !== key)
      .flatMap(([, c]) => [c.name, ...(c.aliases || [])]),
    ...Object.values(conventions.clients || {}).flatMap((c) => [
      c.display_name,
      .../** @type {any} */ (c.aliases || []),
    ]),
    ...[...channels.values()]
      .map((c) => classifyChannelName(c.name).clientKey || '')
      .filter((k) => k && !TEAM_CHANNEL_KEYS.has(k)),
  ];
  /** @type {Map<string, string>} */
  const unique = new Map();
  for (const name of others) {
    if (name && squash(name) && !mine.has(squash(name)) && !unique.has(squash(name))) unique.set(squash(name), name);
  }
  return { names, otherNames: [...unique.values()] };
}

/**
 * @param {{ reader: WebClient, settings: SilenceSettings, sinceMs: number }} args
 * @returns {Promise<any[]>} Standup posts, oldest first.
 */
export async function readDailyUpdates({ reader, settings, sinceMs }) {
  if (!settings.dailyUpdatesChannel) return [];
  const { messages } = await fetchChannelHistory(reader, settings.dailyUpdatesChannel, {
    limit: HISTORY_LIMIT,
    sinceDate: new Date(sinceMs).toISOString(),
  });
  /** @type {Map<string, any>} */
  const byTs = new Map(messages.map((m) => [m.ts, m]));
  const parents = messages
    .filter((m) => m.reply_count > 0)
    .sort((a, b) => Number(b.ts) - Number(a.ts))
    .slice(0, MAX_STANDUP_THREADS);
  for (const parent of parents) {
    for (const reply of await fetchThreadReplies(reader, settings.dailyUpdatesChannel, parent.ts)) {
      byTs.set(reply.ts, reply);
    }
  }
  return [...byTs.values()].sort((a, b) => Number(a.ts) - Number(b.ts));
}

/**
 * The standup since a moment, cut down to the lines about one client.
 * @param {{ posts: any[], sinceMs: number, names: string[], otherNames: string[], timezone: string, people: People }} args
 * @returns {Promise<string>}
 */
async function dailyUpdatesAbout({ posts, sinceMs, names, otherNames, timezone, people }) {
  /** @type {string[]} */
  const parts = [];
  let size = 0;
  for (const m of posts.filter((p) => Number(p.ts) * 1000 >= sinceMs).reverse()) {
    const lines = linesAboutClient(m.text, names, otherNames);
    if (!lines) continue;
    const { dateKey, weekday } = zonedParts(new Date(Number(m.ts) * 1000), timezone);
    const who = m.user ? (await people.get(m.user)).name || 'someone' : 'bot';
    const part = `[${weekday} ${dateKey}] ${who}:\n${lines}`;
    size += part.length;
    if (size > MAX_DAILY_UPDATES_CHARS && parts.length) break;
    parts.unshift(part);
  }
  return parts.join('\n\n');
}

/**
 * The client's dashboard with only what the client can see on it, or '' when there is none.
 * @param {{ key: string, conventions: Conventions, getView: typeof getDashboardView, logger: Logger }} args
 * @returns {Promise<string>}
 */
async function dashboardFor({ key, conventions, getView, logger }) {
  if (!conventions.dashboard_sync?.projects?.[key]) return '';
  try {
    const view = await getView(key);
    if (view.project.archived) return '';
    return describeDashboard({
      ...view,
      tasks: view.tasks.filter((t) => t.client_visible),
      recent_updates: view.recent_updates.filter((u) => u.published),
    });
  } catch (e) {
    logger.error(`${key}: drafting without the dashboard: ${/** @type {Error} */ (e).message}`);
    return '';
  }
}

/**
 * Every link PIXELUP shared in a client channel, each under the message it came with, so a draft can link to work the
 * client already has. Oldest first; a link shared again counts from the last time. Messages with a password are left out.
 * @param {{ reader: WebClient, channelId: string, sinceMs: number, timezone: string, people: People }} args - `sinceMs`: where the draft's news starts.
 * @returns {Promise<string>}
 */
export async function linksShared({ reader, channelId, sinceMs, timezone, people }) {
  const { messages } = await fetchChannelHistory(reader, channelId, {
    limit: HISTORY_LIMIT,
    sinceDate: new Date(sinceMs - LINK_LOOKBACK_MS).toISOString(),
  });
  const LINK = /<(https?:\/\/[^|>]+)(?:\|([^>]*))?>/g;
  /** @type {string[]} */
  const parts = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const m of messages.sort((a, b) => Number(b.ts) - Number(a.ts))) {
    if (parts.length >= MAX_LINK_MESSAGES) break;
    const said = String(m.text || '');
    if (/\bpass(?:word|code)\b/i.test(said) || !(await people.isReal(m)) || (await people.sideOf(m)) !== 'team')
      continue;
    const links = [...said.matchAll(LINK)].filter(([, url]) => !seen.has(url));
    if (!links.length) continue;
    for (const [, url] of links) seen.add(url);
    const { weekday, dateKey } = zonedParts(new Date(Number(m.ts) * 1000), timezone);
    const words = said.replace(LINK, (_all, _url, label) => (label && !/^https?:|\//.test(label) ? label : '[link]'));
    parts.unshift(
      [
        `[${weekday} ${dateKey}] ${words.replace(/\s+/g, ' ').trim().slice(0, MAX_LINK_MESSAGE_CHARS)}`,
        ...links.map(
          ([, url, label]) => `    link: ${url}${label && !/\//.test(label) ? ` on the words "${label}"` : ''}`,
        ),
      ].join('\n'),
    );
  }
  return people.named(parts.join('\n'));
}

/**
 * What was said in a channel since a moment, one conversation at a time: each message with all its replies under
 * it, so how a request ended is read together with the request. A thread that got a reply since then is there
 * from its first message, however old that is.
 * @param {{ reader: WebClient, channelId: string, name: string, sinceMs: number, timezone: string }} args
 * @returns {Promise<{ text: string, dates: string[] }>} `dates`: every date mentioned, also a little before that moment.
 */
async function readConversations({ reader, channelId, name, sinceMs, timezone }) {
  const msOf = (/** @type {any} */ m) => Number(m.ts) * 1000;
  /** @type {Array<{ parent: any, replies: any[], lastMs: number }>} */
  const conversations = [];
  try {
    const { messages } = await fetchChannelHistory(reader, channelId, {
      limit: HISTORY_LIMIT,
      sinceDate: new Date(sinceMs - THREAD_SCAN_MS).toISOString(),
    });
    const known = new Set(messages.map((m) => m.ts));
    // A reply also sent to the channel is read in its thread.
    const parents = messages.filter((m) => !m.thread_ts || m.thread_ts === m.ts || !known.has(m.thread_ts));
    const open = new Set(
      parents
        .filter((m) => m.reply_count > 0 && Number(m.latest_reply || 0) * 1000 >= sinceMs)
        .sort((a, b) => Number(b.latest_reply) - Number(a.latest_reply))
        .slice(0, MAX_THREADS),
    );
    for (const parent of parents) {
      const replies = open.has(parent)
        ? (await fetchThreadReplies(reader, channelId, parent.ts)).filter((r) => r.ts !== parent.ts)
        : [];
      const said = [parent, ...replies].filter(isSubstantiveMessage);
      if (said.length) conversations.push({ parent, replies, lastMs: Math.max(...said.map(msOf)) });
    }
  } catch (e) {
    const code = /** @type {any} */ (e)?.data?.error;
    throw new Error(`could not read #${name}: ${code || String(e)}`);
  }

  const dayOf = (/** @type {any} */ m) => zonedParts(new Date(msOf(m)), timezone);
  const line = (/** @type {any} */ m) => {
    const { weekday, dateKey, hour, minute } = dayOf(m);
    const at = `${weekday.slice(0, 3)} ${dateKey} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const { reply_count: _, ...message } = m;
    const text = compactMessages([message], { maxChars: Number.MAX_SAFE_INTEGER }).replace(/^\[ts:[\d.]+\]/, `[${at}]`);
    return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
  };
  /** @type {string[]} */
  const parts = [];
  let size = 0;
  let left = 0;
  // Newest first against the size limit, so what is left out is the oldest.
  const recent = conversations.filter((c) => c.lastMs >= sinceMs).sort((a, b) => b.lastMs - a.lastMs);
  for (const { parent, replies } of recent) {
    const said = replies.filter(isSubstantiveMessage).sort((a, b) => msOf(a) - msOf(b));
    const skipped = Math.max(0, said.length - THREAD_START - THREAD_END);
    const shown = skipped
      ? [
          ...said.slice(0, THREAD_START).map(line),
          `[${skipped} replies left out]`,
          ...said.slice(-THREAD_END).map(line),
        ]
      : said.map(line);
    const part = [line(parent), ...shown.map((r) => `    ↳ ${r}`)].join('\n');
    if (parts.length && size + part.length > MAX_CHANNEL_CHARS) {
      left = recent.length - parts.length;
      break;
    }
    size += part.length;
    parts.unshift(part);
  }
  if (left) parts.unshift(`[${left} older conversations left out]`);
  return {
    text: parts.join('\n\n'),
    dates: conversations
      .flatMap((c) => [c.parent, ...c.replies])
      .flatMap((m) => datesIn(m.text, dayOf(m).dateKey).flatMap((d) => d.keys)),
  };
}

/**
 * @typedef {Object} ClientSources
 * @property {string} clientChannel
 * @property {string} internalChannel
 * @property {string} dailyUpdates - Standup lines about this client only.
 * @property {string} calls - Notes of calls with this client since that moment, or empty.
 * @property {string} dashboard - The dashboard as the client sees it, or empty.
 * @property {string} links - Every link PIXELUP shared with the client, each under the message it came with.
 * @property {string[]} otherNames - Every other client's names, which a draft may not contain.
 * @property {Set<string>} knownDates - Every date the client was given, in their channel or on a call.
 */

/**
 * Everything a draft for one client is written from.
 * @param {{ reader: WebClient, key: string, conventions: Conventions, settings: SilenceSettings, channels: Map<string, WorkspaceChannel>, people: People, sinceMs: number, standup: any[], callNotes: ReturnType<typeof import('./call-notes.js').callNotesFor>, getView: typeof getDashboardView | null, logger: Logger }} args - `getView: null` leaves the dashboard out.
 * @returns {Promise<ClientSources>}
 */
export async function collectSources({
  reader,
  key,
  conventions,
  settings,
  channels,
  people,
  sinceMs,
  standup,
  callNotes,
  getView,
  logger,
}) {
  const cfg = settings.clients[key];
  const { names, otherNames } = clientNames({ key, conventions, settings, channels });
  const read = (/** @type {string} */ channelId) =>
    readConversations({
      reader,
      channelId,
      name: channels.get(channelId)?.name || channelId,
      sinceMs,
      timezone: settings.timezone,
    });
  const { text: clientChannel, dates } = await read(cfg.client_channel);
  const { text: internalChannel } = await read(cfg.internal_channel);
  const calls = await callNotes(key);
  const links = await linksShared({
    reader,
    channelId: cfg.client_channel,
    sinceMs,
    timezone: settings.timezone,
    people,
  });
  return {
    clientChannel: await people.named(clientChannel),
    internalChannel: await people.named(internalChannel),
    dailyUpdates: await dailyUpdatesAbout({
      posts: standup,
      sinceMs,
      names,
      otherNames,
      timezone: settings.timezone,
      people,
    }),
    calls: calls
      .filter((c) => c.ms >= sinceMs)
      .map((c) => c.text)
      .join('\n\n'),
    dashboard: getView ? await dashboardFor({ key, conventions, getView, logger }) : '',
    links,
    otherNames,
    knownDates: new Set([...dates, ...datesSaid(calls)]),
  };
}
