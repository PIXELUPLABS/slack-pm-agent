import { compactMessages, fetchChannelHistory, fetchThreadReplies } from '../agent/tools/slack-read.js';

/**
 * What was said in a channel over a stretch of time, threads included, as text for the model. Plain Slack reads:
 * no model call. The dashboard sync reads client channels with it.
 */

/** Per channel. A busy one keeps its opening messages and its latest ones. */
const MAX_CHARS = 6000;
const MAX_THREADS = 12;
const MAX_REPLIES_PER_THREAD = 30;
const MAX_MESSAGES = 600;
/**
 * How much further back than the window to look for threads. Slack finds a thread by when it started, so one
 * that started earlier and got a reply inside the window is otherwise invisible.
 */
const THREAD_SCAN_HOURS = 7 * 24;

/** Slack subtypes that are channel bookkeeping, not team activity. */
const NOISE_SUBTYPES = new Set([
  'channel_join',
  'channel_leave',
  'channel_topic',
  'channel_purpose',
  'channel_name',
  'channel_archive',
  'channel_unarchive',
  'pinned_item',
  'unpinned_item',
  'bot_add',
  'bot_remove',
]);

/**
 * @typedef {Object} ActivityChannel
 * @property {string} id
 * @property {string} name
 * @property {string | null} clientKey
 * @property {boolean} isMember - Bot is in the channel; false means history will fail.
 *
 * @typedef {ActivityChannel & { messageCount: number, text: string, threadsExpanded: number }} ActiveChannel
 */

/**
 * Is this something somebody said or shared, rather than channel bookkeeping?
 * @param {any} m
 * @returns {boolean}
 */
export function isSubstantiveMessage(m) {
  if (m?.type !== 'message') return false;
  if (m.subtype && NOISE_SUBTYPES.has(m.subtype)) return false;
  return Boolean(m.text || m.files?.length || m.attachments?.length || m.reactions?.length);
}

/**
 * Every channel the bot can see, keyed by ID. Membership rides along so
 * a run can report what it could not read instead of silently leaving it out.
 * @param {import('@slack/web-api').WebClient} client
 * @returns {Promise<Map<string, { id: string, name: string, isPrivate: boolean, isMember: boolean }>>}
 */
export async function listWorkspaceChannels(client) {
  /** @type {Map<string, { id: string, name: string, isPrivate: boolean, isMember: boolean }>} */
  const byId = new Map();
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
      if (!c.id) continue;
      byId.set(c.id, {
        id: c.id,
        name: c.name || '',
        isPrivate: Boolean(c.is_private),
        isMember: Boolean(c.is_member),
      });
    }
    cursor = /** @type {any} */ (res).response_metadata?.next_cursor || undefined;
  } while (cursor);
  return byId;
}

/**
 * Start of the window as an ISO timestamp. `fetchChannelHistory` parses
 * it with `Date.parse`, so hour granularity works — a date alone would drag in
 * or cut off part of a day depending on the timezone.
 * @param {Date} now
 * @param {number} hours
 * @returns {string}
 */
export function windowStart(now, hours) {
  return new Date(now.getTime() - hours * 60 * 60 * 1000).toISOString();
}

/**
 * YYYY-MM-DD or ISO timestamp → Slack's epoch-seconds, as a number for comparison.
 * @param {string} value
 * @returns {number}
 */
function toEpochSeconds(value) {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : Math.floor(ms / 1000);
}

/**
 * Mark a thread reply so it can't be misread as a top-level message,
 * and carry just enough of the parent for the reply to make sense.
 * @param {any} reply
 * @param {any} parent
 * @returns {any}
 */
function annotateReply(reply, parent) {
  const full = (parent.text || '').replace(/\s+/g, ' ');
  const excerpt = full.length > 80 ? `${full.slice(0, 80)}…` : full || '(no text)';
  return { ...reply, text: `↳ [reply in thread on "${excerpt}"] ${reply.text || ''}` };
}

/**
 * The threads that got a reply inside the window, whenever they started, with those replies.
 * @param {{ client: import('@slack/web-api').WebClient, channelId: string, parents: any[], sinceTs: number, untilTs: number }} args
 * @returns {Promise<{ threads: Array<{ parent: any, replies: any[] }>, threadsExpanded: number, threadsSkipped: number }>}
 */
async function fetchWindowReplies({ client, channelId, parents, sinceTs, untilTs }) {
  const candidates = parents
    .filter((m) => (m.reply_count || 0) > 0 && Number(m.latest_reply || 0) >= sinceTs)
    .sort((a, b) => Number(b.latest_reply || 0) - Number(a.latest_reply || 0));

  const expand = candidates.slice(0, MAX_THREADS);
  /** @type {Array<{ parent: any, replies: any[] }>} */
  const threads = [];
  let threadsExpanded = 0;

  for (const parent of expand) {
    const all = await fetchThreadReplies(client, channelId, parent.thread_ts || parent.ts);
    const inWindow = all
      // The first one is the parent itself. It is handled as a top-level message when it belongs to the
      // window, and as context when it doesn't.
      .filter((r) => r.ts !== parent.ts)
      .filter((r) => {
        const ts = Number(r.ts);
        return ts >= sinceTs && ts <= untilTs;
      })
      .filter(isSubstantiveMessage);
    if (inWindow.length) threadsExpanded++;
    threads.push({ parent, replies: inWindow });
  }

  return { threads, threadsExpanded, threadsSkipped: candidates.length - expand.length };
}

/**
 * Read each channel's window. Quiet channels drop out here, so they never reach a prompt. The history read goes
 * further back than the window to find older threads; only what was written inside the window is returned.
 * @param {{ client: import('@slack/web-api').WebClient, channels: ActivityChannel[], since: string, until?: string }} args
 * @returns {Promise<{ active: ActiveChannel[], quiet: ActivityChannel[], unreadable: Array<ActivityChannel & { error: string }> }>}
 */
export async function gatherChannelActivity({ client, channels, since, until }) {
  /** @type {ActiveChannel[]} */
  const active = [];
  /** @type {ActivityChannel[]} */
  const quiet = [];
  /** @type {Array<ActivityChannel & { error: string }>} */
  const unreadable = [];

  const sinceTs = toEpochSeconds(since);
  const untilTs = until ? toEpochSeconds(until) : Number.MAX_SAFE_INTEGER;
  const scanSince = new Date((sinceTs - THREAD_SCAN_HOURS * 3600) * 1000).toISOString();

  for (const ch of channels) {
    if (!ch.isMember) {
      unreadable.push({ ...ch, error: 'not_in_channel (invite the bot)' });
      continue;
    }
    try {
      const { messages } = await fetchChannelHistory(client, ch.id, {
        limit: MAX_MESSAGES,
        sinceDate: scanSince,
        untilDate: until,
      });

      const topLevel = messages.filter((m) => Number(m.ts) >= sinceTs).filter(isSubstantiveMessage);
      const { threads, threadsExpanded, threadsSkipped } = await fetchWindowReplies({
        client,
        channelId: ch.id,
        parents: messages,
        sinceTs,
        untilTs,
      });
      const annotatedReplies = threads.flatMap((t) =>
        t.replies.slice(-MAX_REPLIES_PER_THREAD).map((r) => annotateReply(r, t.parent)),
      );
      const substantive = [...topLevel, ...annotatedReplies];
      if (!substantive.length) {
        quiet.push(ch);
        continue;
      }

      const note = threadsSkipped
        ? `\n[${threadsSkipped} more thread(s) in this channel had replies in the window but were not expanded.]`
        : '';
      const text = compactMessages(substantive, { maxChars: MAX_CHARS, truncation: 'arc' });
      active.push({ ...ch, messageCount: substantive.length, threadsExpanded, text: text + note });
    } catch (e) {
      const code = /** @type {any} */ (e)?.data?.error;
      unreadable.push({ ...ch, error: code || String(e) });
    }
  }
  return { active, quiet, unreadable };
}
