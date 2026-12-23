import { fetchChannelHistory } from '../agent/tools/slack-read.js';
import { isPlaceholderId } from '../config/resolver.js';
import { tldvInvitees } from '../integrations/tldv.js';
import {
  hasExternalParticipant,
  ignoredTitlePattern,
  isDailyStandupTitle,
  matchClientForMeeting,
} from '../listeners/events/meeting-transcript.js';
import { messageToMrkdwn, plainText, tldvTitle } from '../listeners/events/tldv-sales-thread.js';
import { findCallClient, squash } from './call-matching.js';
import { zonedParts } from './client-updates.js';
import { HISTORY_LIMIT } from './draft-pipeline.js';

/**
 * Reading call notes. tl;dv posts them in its Slack channel; this finds those posts, says which client each call
 * was with (decided in code, never guessed) and gives the notes as text. The call recaps
 * (`schedules/call-recaps.js`) are written from them, and every client update reads them as a source.
 *
 * The posts do not say who was on the call. tl;dv's own API does, so with `TLDV_API_KEY` set a call is matched by
 * who was invited, and without it by its title alone.
 */

/** Shorter than this is a title with a "View recording" button, not notes. */
const MIN_NOTES_CHARS = 80;
/** Per call, when the notes are one source among others. */
const MAX_CALL_NOTES_CHARS = 12_000;

/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('./draft-pipeline.js').Logger} Logger */
/** @typedef {import('./draft-pipeline.js').SilenceSettings} SilenceSettings */

/**
 * tl;dv's post about one call. `emails`: who was invited, empty when that is not known.
 * @typedef {{ ts: string, ms: number, title: string, emails: string[], message: any, client: string | null }} NoteSet
 */

/**
 * Settings with defaults filled in.
 * @param {Conventions} conventions
 */
export function recapSettings(conventions) {
  const cfg = conventions.call_recaps || {};
  // Named after Fireflies, which used to fill that channel. Our own domains and titles to ignore are still kept there.
  const meetings = conventions.meeting_transcripts;
  return {
    enabled: cfg.enabled === true,
    waitMs: (cfg.wait_minutes ?? 10) * 60_000,
    lateMs: (cfg.late_hours ?? 24) * 60 * 60_000,
    alsoTag: cfg.also_tag || [],
    salesWords: cfg.sales_title_words || ['discovery', 'intro', 'proposal'],
    tldvChannel: conventions.tldv_sales_threads?.tldv_channel_id || '',
    salesChannel: conventions.tldv_sales_threads?.sales_channel_id || '',
    standupChannel: meetings?.standup_channel_id || '',
    internalDomains: meetings?.internal_email_domains?.length ? meetings.internal_email_domains : ['pixelup.in'],
    ignoredTitles: meetings?.ignore_title_patterns || [],
  };
}

/** @typedef {ReturnType<typeof recapSettings>} RecapSettings */

// ---- Reading the notes ----------------------------------------------------------------------------

/** The meeting a tl;dv post links to. @param {any} message @returns {string} */
export function meetingIdOf(message) {
  return JSON.stringify(message).match(/tldv\.io\/app\/meetings\/([a-f0-9]{24})/i)?.[1] || '';
}

/**
 * tl;dv's posts about calls, oldest first.
 * @param {{ reader: WebClient, recaps: RecapSettings, sinceMs: number, logger?: Logger, invitees?: typeof tldvInvitees }} args
 * @returns {Promise<NoteSet[]>}
 */
export async function readNoteSets({ reader, recaps, sinceMs, logger = console, invitees = tldvInvitees }) {
  if (!recaps.tldvChannel) return [];
  const { messages } = await fetchChannelHistory(reader, recaps.tldvChannel, {
    limit: HISTORY_LIMIT,
    sinceDate: new Date(sinceMs).toISOString(),
  });
  /** @type {NoteSet[]} */
  const sets = [];
  for (const message of messages) {
    if (!message.bot_id || (message.thread_ts && message.thread_ts !== message.ts)) continue;
    const title = tldvTitle(message);
    if (!title) continue;
    const id = meetingIdOf(message);
    const emails = id
      ? await invitees(id).catch((e) => {
          logger.error(`tl;dv did not say who was on "${title}", so only its title is used: ${e.message}`);
          return [];
        })
      : [];
    sets.push({ ts: message.ts, ms: Number(message.ts) * 1000, title, emails, message, client: null });
  }
  return sets.sort((a, b) => a.ms - b.ms);
}

/**
 * The notes themselves, or null while tl;dv has not written them yet. Each point has a link to its moment in the
 * recording.
 * @param {NoteSet} set
 * @returns {{ text: string, moments: Map<string, string> } | null}
 */
export function readNotes(set) {
  /** @type {Map<string, string>} */
  const moments = new Map();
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
 * Give every call its client, and sort out the ones that have none.
 * @param {{ sets: NoteSet[], conventions: Conventions, settings: SilenceSettings, recaps: RecapSettings }} args
 * @returns {{ skipped: Array<{ set: NoteSet, reason: string }>, standups: NoteSet[], older: Array<{ set: NoteSet, name: string, channelId: string }>, unnamed: NoteSet[] }}
 *   `standups`: our own daily ones. `older`: calls with a client that is only on the older `clients` list.
 *   `unnamed`: calls that may deserve a "couldn't match".
 */
export function matchNoteSets({ sets, conventions, settings, recaps }) {
  // Matched against every active client, so a call with one kept out of a test is not reported as unmatched.
  const clients = Object.fromEntries(
    Object.entries(conventions.silence_alerts?.clients || {}).filter(([, c]) => c.active),
  );
  const sales = new RegExp(`\\b(?:${recaps.salesWords.map(squash).filter(Boolean).join('|') || '(?!)'})\\b`, 'i');
  /** @type {ReturnType<typeof matchNoteSets>} */
  const result = { skipped: [], standups: [], older: [], unnamed: [] };
  for (const set of sets) {
    const skip = (/** @type {string} */ reason) => result.skipped.push({ set, reason });
    const header = { title: set.title, participantEmails: set.emails };
    const outsiders = hasExternalParticipant(header, recaps.internalDomains);
    const found = findCallClient(clients, set);
    const ignoredBy = ignoredTitlePattern(set.title, recaps.ignoredTitles);
    if (isDailyStandupTitle(set.title)) {
      // A client can have a daily standup too, and that one is not the whole team's business.
      if (outsiders || found || matchClientForMeeting(conventions, header)) skip("a client's own standup");
      else result.standups.push(set);
    } else if (ignoredBy) skip(`an internal call ("${ignoredBy}")`);
    // With only the organizer listed, the others joined by link, and one of them may be the client.
    else if (set.emails.length > 1 && !outsiders) skip('an internal call: nobody from outside was invited');
    else if (found && !settings.clients[found].active) skip('kept out of this test');
    else if (found) set.client = found;
    else {
      const older = matchClientForMeeting(conventions, header);
      const channelId = older?.client.internal_channel_id;
      if (older && isPlaceholderId(channelId)) skip(`${older.client.display_name} has no internal channel in config`);
      else if (older) {
        result.older.push({ set, name: older.client.display_name, channelId: /** @type {string} */ (channelId) });
      } else if (sales.test(set.title)) skip('a sales call');
      else result.unnamed.push(set);
    }
  }
  return result;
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
    sets ??= readNoteSets({ reader, recaps, sinceMs, logger })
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
      const notes = readNotes(set);
      if (!notes) continue;
      const { weekday, dateKey } = zonedParts(new Date(set.ms), settings.timezone);
      const text = `[${weekday} ${dateKey}] ${set.title}\n${notes.text.slice(0, MAX_CALL_NOTES_CHARS)}`;
      calls.push({ ms: set.ms, dateKey, text });
    }
    return calls;
  };
}
