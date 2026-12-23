import { fetchChannelHistory } from '../agent/tools/slack-read.js';
import {
  hasExternalParticipant,
  ignoredTitlePattern,
  isDailyStandupTitle,
  isNotesMessage,
  matchClientForMeeting,
  normalizeSlackText,
  parseTranscriptHeader,
} from '../listeners/events/meeting-transcript.js';
import { messageToMrkdwn, plainText, tldvTitle } from '../listeners/events/tldv-sales-thread.js';
import { findCallClient, squash } from './call-matching.js';
import { zonedParts } from './client-updates.js';
import { HISTORY_LIMIT } from './draft-pipeline.js';

/**
 * Reading call notes. Fireflies and tl;dv post theirs in Slack; this finds those posts, says which client each
 * call was with (decided in code, never guessed) and gives the notes as text. The call recaps
 * (`schedules/call-recaps.js`) are written from them, and every client update reads them as a source.
 */

/** Notes from the other tool under another title are the same call when they came this close together. */
const SAME_CALL_MS = 60 * 60 * 1000;
/** Shorter than this is a title with a "View recording" button, not notes. */
const MIN_NOTES_CHARS = 80;
/** Per call, when the notes are one source among others. */
const MAX_CALL_NOTES_CHARS = 12_000;

/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('./draft-pipeline.js').Logger} Logger */
/** @typedef {import('./draft-pipeline.js').SilenceSettings} SilenceSettings */

/**
 * One tool's post about one call.
 * @typedef {{ tool: 'fireflies' | 'tldv', ts: string, ms: number, title: string, emails: string[], message: any, client: string | null }} NoteSet
 */

/** One call, with the posts about it, oldest first. @typedef {{ client: string, sets: NoteSet[] }} Call */

/**
 * Settings with defaults filled in.
 * @param {Conventions} conventions
 */
export function recapSettings(conventions) {
  const cfg = conventions.call_recaps || {};
  const fireflies = conventions.meeting_transcripts;
  return {
    enabled: cfg.enabled === true,
    waitMs: (cfg.wait_minutes ?? 10) * 60_000,
    lateMs: (cfg.late_hours ?? 24) * 60 * 60_000,
    alsoTag: cfg.also_tag || [],
    salesWords: cfg.sales_title_words || ['discovery', 'intro', 'proposal'],
    firefliesChannel: fireflies?.channel_id || '',
    tldvChannel: conventions.tldv_sales_threads?.tldv_channel_id || '',
    salesChannel: conventions.tldv_sales_threads?.sales_channel_id || '',
    internalDomains: fireflies?.internal_email_domains?.length ? fireflies.internal_email_domains : ['pixelup.in'],
    ignoredTitles: fireflies?.ignore_title_patterns || [],
  };
}

/** @typedef {ReturnType<typeof recapSettings>} RecapSettings */

// ---- Reading the notes ----------------------------------------------------------------------------

/**
 * Posts in both notes channels that are about a call, oldest first.
 * @param {{ reader: WebClient, recaps: RecapSettings, sinceMs: number }} args
 * @returns {Promise<NoteSet[]>}
 */
export async function readNoteSets({ reader, recaps, sinceMs }) {
  /** @type {NoteSet[]} */
  const sets = [];
  for (const [tool, channelId] of /** @type {const} */ ([
    ['fireflies', recaps.firefliesChannel],
    ['tldv', recaps.tldvChannel],
  ])) {
    if (!channelId) continue;
    const { messages } = await fetchChannelHistory(reader, channelId, {
      limit: HISTORY_LIMIT,
      sinceDate: new Date(sinceMs).toISOString(),
    });
    for (const message of messages) {
      if (!message.bot_id || (message.thread_ts && message.thread_ts !== message.ts)) continue;
      const header = tool === 'fireflies' ? parseTranscriptHeader(message.text || '') : null;
      const title = header ? header.title : tldvTitle(message);
      if (!title || (header && !header.participantEmails.length)) continue;
      const emails = header?.participantEmails || [];
      sets.push({ tool, ts: message.ts, ms: Number(message.ts) * 1000, title, emails, message, client: null });
    }
  }
  return sets.sort((a, b) => a.ms - b.ms);
}

/**
 * The notes themselves, or null while the tool has not posted them yet. Fireflies puts them in the thread;
 * tl;dv puts them in the post, each point with a link to its moment in the recording.
 * @param {NoteSet} set
 * @param {{ reader: WebClient, recaps: RecapSettings }} args
 * @returns {Promise<{ text: string, moments: Map<string, string> } | null>}
 */
export async function readNotes(set, { reader, recaps }) {
  /** @type {Map<string, string>} */
  const moments = new Map();
  if (set.tool === 'fireflies') {
    const { messages = [] } = await reader.conversations.replies({
      channel: recaps.firefliesChannel,
      ts: set.ts,
      limit: 50,
    });
    const replies = messages.filter((m) => m.ts !== set.ts && m.bot_id === set.message.bot_id);
    if (!replies.some((m) => isNotesMessage(m.text || ''))) return null;
    return { text: [set.message, ...replies].map((m) => normalizeSlackText(m.text || '')).join('\n\n'), moments };
  }
  const marked = messageToMrkdwn(set.message).replace(
    /<(https?:\/\/[^|>\s]+)\|\s*(\d{1,2}(?::\d{2}){1,2})\s*>/g,
    (_, url, at) => {
      moments.set(at, url);
      return `[${at}]`;
    },
  );
  const text = plainText(marked).trim();
  return text.length - set.title.length < MIN_NOTES_CHARS ? null : { text, moments };
}

// ---- Which call, which client ---------------------------------------------------------------------

/**
 * Give every post its client, and say what to do with the ones that have none.
 * @param {{ sets: NoteSet[], conventions: Conventions, settings: SilenceSettings, recaps: RecapSettings }} args
 * @returns {{ skipped: Array<{ set: NoteSet, reason: string }>, unnamed: NoteSet[] }} `unnamed`: tl;dv posts that may deserve a "couldn't match".
 */
export function matchNoteSets({ sets, conventions, settings, recaps }) {
  // Matched against every active client, so a call with one kept out of a test is not reported as unmatched.
  const clients = Object.fromEntries(
    Object.entries(conventions.silence_alerts?.clients || {}).filter(([, c]) => c.active),
  );
  /** @type {Array<{ set: NoteSet, reason: string }>} */
  const skipped = [];
  /** @type {NoteSet[]} */
  const unnamed = [];
  /** @type {NoteSet[]} */
  const leftOver = [];
  for (const set of sets) {
    const skip = (/** @type {string} */ reason) => skipped.push({ set, reason });
    const header = { title: set.title, participantEmails: set.emails };
    const ignoredBy = ignoredTitlePattern(set.title, recaps.ignoredTitles);
    if (isDailyStandupTitle(set.title)) skip('a standup');
    else if (ignoredBy) skip(`an internal call ("${ignoredBy}")`);
    else if (set.tool === 'fireflies' && !hasExternalParticipant(header, recaps.internalDomains)) {
      skip('an internal call: nobody from outside joined');
    } else {
      const found = findCallClient(clients, set);
      if (found && !settings.clients[found].active) skip('kept out of this test');
      else if (found) set.client = found;
      else leftOver.push(set);
    }
  }
  const sales = new RegExp(`\\b(?:${recaps.salesWords.map(squash).filter(Boolean).join('|') || '(?!)'})\\b`, 'i');
  for (const set of leftOver) {
    const skip = (/** @type {string} */ reason) => skipped.push({ set, reason });
    // The recap listener for #meeting-transcripts answers these in their own thread.
    if (set.tool === 'fireflies') {
      skip('not a call with a listed client');
      continue;
    }
    // The same title in Fireflies a few minutes away is the same call, and Fireflies knows who was on it.
    const twin = sets.find(
      (s) => s.tool === 'fireflies' && squash(s.title) === squash(set.title) && Math.abs(s.ms - set.ms) <= SAME_CALL_MS,
    );
    if (twin?.client) set.client = twin.client;
    else if (twin) skip('the same call is in #meeting-transcripts, and is handled there');
    else if (matchClientForMeeting(conventions, { title: set.title, participantEmails: [] })) {
      skip('a client that gets the short recap');
    } else if (sales.test(set.title)) skip('a sales call');
    else unnamed.push(set);
  }
  return { skipped, unnamed };
}

/**
 * Put the posts about the same call together: same client, the other tool, and either the same title or
 * close in time.
 * @param {NoteSet[]} sets - Oldest first.
 * @param {number} lateMs - How far apart two posts with the same title can be.
 * @returns {Call[]}
 */
export function groupCalls(sets, lateMs) {
  /** @type {Call[]} */
  const calls = [];
  for (const set of sets) {
    if (!set.client) continue;
    const open = calls.filter((c) => c.client === set.client && c.sets.every((s) => s.tool !== set.tool));
    const sameTitle = open.filter(
      (c) => squash(c.sets[0].title) === squash(set.title) && set.ms - c.sets[0].ms <= lateMs,
    );
    const call = sameTitle.at(-1) || open.filter((c) => set.ms - c.sets[0].ms <= SAME_CALL_MS).at(-1);
    if (call) call.sets.push(set);
    else calls.push({ client: set.client, sets: [set] });
  }
  return calls;
}

// ---- As a source for a client update --------------------------------------------------------------

/**
 * The notes of a client's calls, for the drafts. The posts are read once for every client, and only when one
 * needs them. A draft is still written when they cannot be read.
 * @param {{ reader: WebClient, conventions: Conventions, settings: SilenceSettings, sinceMs: number, logger: Logger }} args - `sinceMs`: how far back calls are looked for.
 * @returns {(key: string) => Promise<Array<{ ms: number, dateKey: string, text: string }>>} Oldest first.
 */
export function callNotesFor({ reader, conventions, settings, sinceMs, logger }) {
  const recaps = recapSettings(conventions);
  /** @type {Promise<NoteSet[]> | null} */
  let sets = null;
  return async (key) => {
    sets ??= readNoteSets({ reader, recaps, sinceMs })
      .then((found) => {
        matchNoteSets({ sets: found, conventions, settings, recaps });
        return found;
      })
      .catch((e) => {
        logger.error(`Drafting without call notes: ${e.message}`);
        return [];
      });
    const calls = [];
    for (const set of (await sets).filter((s) => s.client === key)) {
      const notes = await readNotes(set, { reader, recaps });
      if (!notes) continue;
      const { weekday, dateKey } = zonedParts(new Date(set.ms), settings.timezone);
      const text = `[${weekday} ${dateKey}] ${set.title}\n${notes.text.slice(0, MAX_CALL_NOTES_CHARS)}`;
      calls.push({ ms: set.ms, dateKey, text });
    }
    return calls;
  };
}
