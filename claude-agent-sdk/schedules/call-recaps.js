import { query } from '@anthropic-ai/claude-agent-sdk';
import { writeClientRecap, writeInternalNotes } from '../agent/call-recap.js';
import { summarizeMeeting, summarizeStandup } from '../agent/meeting-summary.js';
import { escapeMrkdwn } from '../approvals/card-builder.js';
import { isLive, sendSettings } from '../approvals/draft-record.js';
import { openDrafts, postDraft } from '../approvals/draft-thread.js';
import { loadConventions } from '../config/index.js';
import { isTldvConfigured, tldvInvitees } from '../integrations/tldv.js';
import { fetchBookings, matchBooking, teamFirstNamesFrom } from '../listeners/events/tldv-sales-thread.js';
import { matchNoteSets, readNoteSets, readNotes, recapSettings } from './call-notes.js';
import { zonedParts } from './client-updates.js';
import {
  addressees,
  assertPostTarget,
  clientNames,
  DAY_MS,
  findOwnPosts,
  linksShared,
  plainNames,
  postToTeam,
  RECAP_EVENT,
  readerFor,
  silenceSettings,
} from './draft-pipeline.js';

/**
 * Call recaps. After a client call, the bot posts two messages in that client's internal channel: notes for
 * the team, and a recap for the client, which the lead designer approves.
 *
 * tl;dv posts its notes in one Slack channel. That channel is swept every couple of minutes instead of acting on
 * each post, so a call is recapped once, a few minutes after its notes came in.
 *
 *  - Which client a call was with is decided in code (`schedules/call-matching.js`), never guessed.
 *  - Clients, dry run and the posting guard are the silence alert's (`schedules/draft-pipeline.js`), so
 *    nothing here can post in a client channel.
 *  - Every post carries hidden metadata with the notes it was written from, read back from Slack before
 *    posting. A restart neither loses a recap nor repeats one, and no storage is needed.
 *  - Our own daily standup gives its action items to #daily-updates. A client that is only on the older `clients`
 *    list gets one short recap for the team. Both used to come from Fireflies.
 */

const SWEEP_MS = 2 * 60 * 1000;
/** A call that failed is tried again this often and this many times. */
const RETRY_MS = 10 * 60 * 1000;
const MAX_TRIES = 3;

/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('./draft-pipeline.js').Logger} Logger */
/** @typedef {import('./draft-pipeline.js').SilenceSettings} SilenceSettings */

/** @typedef {import('./call-notes.js').NoteSet} NoteSet */

// ---- What this process already settled ------------------------------------------------------------

/** Calls and posts that need nothing more, so a sweep does not look them up again. */
/** @type {Set<string>} */
const settled = new Set();
/** @type {Map<string, { tries: number, nextAt: number }>} */
const attempts = new Map();

/** Test hook, and what a restart does. */
export function resetCallRecapMemory() {
  settled.clear();
  attempts.clear();
}

/** @param {string} id */
function settle(id) {
  settled.add(id);
  if (settled.size > 1000) settled.delete(/** @type {string} */ (settled.values().next().value));
}

// ---- The sweep ------------------------------------------------------------------------------------

/**
 * @typedef {Object} Recap
 * @property {string} key
 * @property {string} name
 * @property {string} title
 * @property {string} notes - The first message.
 * @property {string} recap - The second message, or '' when none passed the checks.
 * @property {string[]} problems - Why there is no client recap.
 * @property {boolean} sent
 *
 * @typedef {{ title: string, what: string, channel: string, text: string, sent: boolean }} ShortRecap
 * @typedef {{ title: string, reason: string }} Skipped
 */

/** @param {NoteSet} set */
const sourceId = (set) => `tldv:${set.ts}`;

/**
 * Recap every client call that is due one.
 * @param {{ client: WebClient, logger?: Logger, conventions?: Conventions, deliver?: boolean, only?: string[], asOf?: number, now?: () => number, query?: typeof query, invitees?: typeof tldvInvitees }} args - `asOf` replays a past moment: nothing written after it is read.
 * @returns {Promise<{ recaps: Recap[], short: ShortRecap[], unmatched: Array<{ title: string, sent: boolean }>, skipped: Skipped[], failed: Skipped[] }>}
 */
export async function runCallRecaps({
  client,
  logger = console,
  conventions = loadConventions(),
  deliver = true,
  only,
  asOf,
  now = () => asOf ?? Date.now(),
  query: queryFn = query,
  invitees = tldvInvitees,
}) {
  const nowMs = now();
  const settings = silenceSettings(conventions);
  const recaps = recapSettings(conventions);
  /** @type {Awaited<ReturnType<typeof runCallRecaps>>} */
  const result = { recaps: [], short: [], unmatched: [], skipped: [], failed: [] };

  // Twice the window, so what was already posted about a call is still found at the end of it.
  const sinceMs = nowMs - 2 * recaps.lateMs;
  const reader = readerFor(client, { untilMs: asOf });
  const sets = await readNoteSets({ reader, recaps, sinceMs, logger, invitees });
  const { skipped, standups, older, unnamed } = matchNoteSets({ sets, conventions, settings, recaps });
  const isRecent = (/** @type {NoteSet} */ s) => s.ms >= nowMs - recaps.lateMs;
  result.skipped = skipped.filter((s) => isRecent(s.set)).map((s) => ({ title: s.set.title, reason: s.reason }));

  /**
   * Run one piece of work with a limited number of tries, unless it needs nothing more.
   * @param {string} id
   * @param {string} title
   * @param {() => Promise<boolean>} work - Resolves to true when it needs nothing more.
   */
  const attempt = async (id, title, work) => {
    if (deliver && settled.has(id)) return;
    const past = attempts.get(id) || { tries: 0, nextAt: 0 };
    if (deliver && (past.tries >= MAX_TRIES || nowMs < past.nextAt)) return;
    try {
      if ((await work()) && deliver) settle(id);
      attempts.delete(id);
    } catch (e) {
      const reason = /** @type {Error} */ (e).message;
      if (deliver) attempts.set(id, { tries: past.tries + 1, nextAt: nowMs + RETRY_MS });
      result.failed.push({ title, reason });
      logger.error(`Call recap failed for "${title}": ${reason}`);
    }
  };

  /** Asked for once, and only when a call needs them. @type {Promise<Awaited<ReturnType<typeof openWorkspace>>> | null} */
  let workspace = null;
  const openWorkspace = async () => {
    const drafts = await openDrafts({ client, conventions, logger, now, query: queryFn });
    return { drafts, people: drafts.people, channels: await drafts.channels() };
  };
  /**
   * The client recap, for the lead designer to approve. With dry run off and the client not live yet there is
   * nothing to approve: it is posted as plain text, to copy and send by hand.
   * @param {{ key: string, channelId: string, text: string, date: string, sources: string }} args
   */
  const postRecap = async ({ key, channelId, text, date, sources }) => {
    const extra = { client: key, sources, kind: 'recap' };
    if (!approvable(key)) {
      await postToTeam({ client, conventions, settings, channelId, text, eventType: RECAP_EVENT, payload: extra });
      return;
    }
    workspace ??= openWorkspace();
    const { drafts, people, channels } = await workspace;
    const cfg = settings.clients[key];
    const { where } = await addressees({
      cfg,
      channelName: channels.get(cfg.client_channel)?.name || '',
      plain: plainNames(settings, channelId),
      people,
    });
    const lead = `Client recap for ${where}.`;
    await postDraft(drafts, { feature: 'recap', key, channelId, date, text, lead, extra });
  };
  const approvable = (/** @type {string} */ key) =>
    settings.dryRun || isLive(key, { settings, sends: sendSettings(conventions) });
  const oldestTs = (sinceMs / 1000).toFixed(6);

  for (const set of sets) {
    const { client: key, title } = set;
    if (!key || (only?.length && !only.includes(key))) continue;
    if (!isRecent(set) || nowMs < set.ms + recaps.waitMs) continue;
    const cfg = settings.clients[key];
    const source = sourceId(set);
    await attempt(source, title, async () => {
      const postChannel = settings.dryRun ? settings.testChannel : cfg.internal_channel;
      const target = { client, conventions, settings, channelId: postChannel, eventType: RECAP_EVENT };
      // Checked again for each post; here so a channel we may not post in never costs a recap.
      await assertPostTarget(target);
      const findPosts = () =>
        findOwnPosts({
          client,
          channelId: postChannel,
          oldestTs,
          eventType: RECAP_EVENT,
          match: (p) =>
            p.client === key &&
            String(p.sources || '')
              .split(',')
              .includes(source),
        });
      const posted = deliver ? await findPosts() : [];
      const notesPost = posted.find((p) => p.payload.kind === 'notes');
      // Both messages are there, or there is no second one to come.
      if (notesPost && (notesPost.payload.recap !== 'yes' || posted.some((p) => p.payload.kind === 'recap')))
        return true;

      const ready = readNotes(set);
      if (!ready) return false;

      workspace ??= openWorkspace();
      const { people, channels } = await workspace;
      const voice = conventions.agency.voice;
      const { otherNames } = clientNames({ key, conventions, settings, channels });
      const day = zonedParts(new Date(set.ms), settings.timezone);
      const material = {
        clientName: cfg.name,
        today: `${day.weekday} ${day.dateKey}`,
        notes: [ready.text],
        teamPeople: Object.values(conventions.users).map((u) => u.name),
        // "carol.lee@acme.com" is Carol, and Carol reads the recap.
        clientPeople: set.emails
          .filter((e) => (cfg.email_domains || []).some((d) => e.toLowerCase().endsWith(`@${d.toLowerCase()}`)))
          .map((e) => e.split(/[@._+\d-]/)[0].toLowerCase())
          .filter((n) => n.length > 2)
          .map((n) => n[0].toUpperCase() + n.slice(1)),
      };

      /** The client recap, with links to work the client already has. Without them it is still a recap. */
      const clientRecap = async () => {
        const links = await linksShared({
          reader,
          channelId: cfg.client_channel,
          sinceMs: set.ms,
          timezone: settings.timezone,
          people,
        }).catch((e) => {
          logger.error(`Call recap for ${key}: writing without links: ${e.message}`);
          return '';
        });
        return writeClientRecap({ call: { ...material, links }, voice, otherNames, query: queryFn });
      };

      if (notesPost) {
        // The bot stopped between the two messages: the second is still owed.
        const recap = await clientRecap();
        if (!recap.text) throw new Error(`no safe client recap: ${recap.problems.join(', and ')}`);
        if ((await findPosts()).some((p) => p.payload.kind === 'recap')) return true;
        await postRecap({ key, channelId: postChannel, text: recap.text, date: day.dateKey, sources: source });
        return true;
      }

      // Two separate turns: the client recap is never written next to the retainer cues.
      const [internal, recap] = await Promise.all([
        writeInternalNotes({ call: material, moments: ready.moments, query: queryFn }),
        clientRecap(),
      ]);
      const plain = plainNames(settings, postChannel);
      const { who } = await addressees({ cfg, channelName: '', plain, people });
      /** @type {string[]} */
      const tags = [who];
      for (const user of recaps.alsoTag.filter((u) => u !== cfg.lead_designer)) {
        tags.push(plain ? `@${escapeMrkdwn((await people.get(user)).first || user)}` : `<@${user}>`);
      }
      const intro = recap.text
        ? approvable(key)
          ? "The client recap is below. Reply in its thread with changes, or approve it and I'll send it."
          : 'The client recap is below. Edit it if needed and send it today.'
        : `I couldn't write a safe client recap this time: ${escapeMrkdwn(recap.problems.join(', and '))}. Please write that one yourself and send it today.`;
      const notes = [
        `${tags.join(' ')} Notes from today's ${cfg.name} call. ${intro}`,
        internal.text ||
          `I couldn't write the internal notes this time: ${escapeMrkdwn(internal.problems.join(', and '))}.`,
      ].join('\n\n');
      /** @type {Recap} */
      const entry = { key, name: cfg.name, title, notes, recap: recap.text, problems: recap.problems, sent: false };
      if (!deliver) {
        result.recaps.push(entry);
        return true;
      }
      // Writing takes a while. Look again, in case another copy of the bot got here first.
      if ((await findPosts()).length) return false;
      await postToTeam({
        ...target,
        text: notes,
        payload: { client: key, sources: source, kind: 'notes', recap: recap.text ? 'yes' : 'no' },
      });
      entry.sent = true;
      result.recaps.push(entry);
      if (recap.text) {
        await postRecap({ key, channelId: postChannel, text: recap.text, date: day.dateKey, sources: source });
      }
      return true;
    });
  }

  /**
   * One short post for the team about a call: the standup's action items, or an older client's recap.
   * @param {{ set: NoteSet, kind: 'standup' | 'short', what: string, channelId: string, write: (notes: string) => Promise<string> }} args
   */
  const postShort = async ({ set, kind, what, channelId, write }) => {
    if (!isRecent(set) || nowMs < set.ms + recaps.waitMs) return;
    await attempt(sourceId(set), set.title, async () => {
      const where = settings.dryRun ? settings.testChannel : channelId;
      const target = { client, conventions, settings, channelId: where, noticeChannel: channelId };
      await assertPostTarget(target);
      const isPosted = async () =>
        (
          await findOwnPosts({
            client,
            channelId: where,
            oldestTs,
            eventType: RECAP_EVENT,
            match: (p) => p.kind === kind && p.sources === sourceId(set),
          })
        ).length > 0;
      if (deliver && (await isPosted())) return true;
      const notes = readNotes(set);
      if (!notes) return false;
      const text = (await write(notes.text)).trim();
      if (!text) throw new Error(`${what} came back empty`);
      const entry = { title: set.title, what, channel: where, text, sent: false };
      if (deliver) {
        if (await isPosted()) return true;
        await postToTeam({ ...target, text, eventType: RECAP_EVENT, payload: { kind, sources: sourceId(set) } });
        entry.sent = true;
      }
      result.short.push(entry);
      return true;
    });
  };
  if (!only?.length) {
    const options = { conventions, query: queryFn };
    for (const set of recaps.standupChannel ? standups : []) {
      const write = (/** @type {string} */ notesText) =>
        summarizeStandup({ title: set.title, headerText: '', notesText }, options);
      await postShort({ set, kind: 'standup', what: 'standup action items', channelId: recaps.standupChannel, write });
    }
    for (const { set, name, channelId } of older) {
      const write = (/** @type {string} */ notesText) =>
        summarizeMeeting({ displayName: name, title: set.title, headerText: '', notesText }, options);
      await postShort({ set, kind: 'short', what: `short ${name} recap`, channelId, write });
    }
  }

  // Calls that nothing ties to a client.
  /** @type {Promise<import('../listeners/events/tldv-sales-thread.js').Booking[]> | null} */
  let bookings = null;
  for (const set of only?.length ? [] : unnamed) {
    if (!isRecent(set) || nowMs < set.ms + recaps.waitMs) continue;
    await attempt(sourceId(set), set.title, async () => {
      if (recaps.salesChannel) {
        bookings ??= fetchBookings(client, recaps.salesChannel, Math.floor((sinceMs - 45 * DAY_MS) / 1000));
        const teamFirstNames = teamFirstNamesFrom(conventions);
        if (matchBooking({ title: set.title, postedAt: set.ms, bookings: await bookings, teamFirstNames })) {
          result.skipped.push({ title: set.title, reason: 'a sales call booked in #sales' });
          return true;
        }
      }
      const entry = { title: set.title, sent: false };
      if (deliver) {
        // Live, the reply goes under the tl;dv post. A dry run stays in the test channel.
        const where = settings.dryRun ? settings.testChannel : recaps.tldvChannel;
        const mine = (/** @type {any} */ p) => p?.kind === 'unmatched' && p.sources === sourceId(set);
        const replied = settings.dryRun
          ? await findOwnPosts({ client, channelId: where, oldestTs, eventType: RECAP_EVENT, match: mine })
          : /** @type {any[]} */ (
              (
                await client.conversations.replies({
                  channel: where,
                  ts: set.ts,
                  limit: 50,
                  include_all_metadata: true,
                })
              ).messages || []
            ).filter((m) => m.metadata?.event_type === RECAP_EVENT && mine(m.metadata.event_payload));
        if (replied.length) return true;
        await postToTeam({
          client,
          conventions,
          settings,
          channelId: where,
          noticeChannel: recaps.tldvChannel,
          text: `:grey_question: I couldn't match this call ("${escapeMrkdwn(set.title)}") to a client, so I didn't write a recap. Next time, put the client's name in the call title.`,
          eventType: RECAP_EVENT,
          payload: { kind: 'unmatched', sources: sourceId(set) },
          ...(!settings.dryRun && { threadTs: set.ts }),
        });
        entry.sent = true;
      }
      result.unmatched.push(entry);
      return true;
    });
  }
  return result;
}

/**
 * Start the sweep. Returns null when disabled.
 * @param {WebClient} client
 * @param {Logger} logger
 * @returns {NodeJS.Timeout | null}
 */
export function startCallRecapScheduler(client, logger) {
  const conventions = loadConventions();
  const recaps = recapSettings(conventions);
  if (!recaps.enabled) {
    logger.info('Call recaps disabled (call_recaps.enabled is not true).');
    return null;
  }
  let running = false;
  const sweep = () => {
    if (running) return;
    running = true;
    runCallRecaps({ client, logger })
      .then(({ recaps: done, short, unmatched }) => {
        if (!done.length && !short.length && !unmatched.length) return;
        logger.info(
          `Call recaps: ${[...done.map((r) => r.key), ...short.map((r) => r.what)].join(', ') || 'none'} posted, ` +
            `${unmatched.length} not matched to a client.`,
        );
      })
      .catch((e) => logger.error(`Call recaps failed: ${e.message}`))
      .finally(() => {
        running = false;
      });
  };
  const handle = setInterval(sweep, SWEEP_MS);
  handle.unref?.();
  const { dryRun } = silenceSettings(conventions);
  logger.info(
    `Call recaps started (${recaps.waitMs / 60_000} minutes after a call's tl;dv notes, matched by ${isTldvConfigured() ? 'who was invited' : 'title only: TLDV_API_KEY is not set'}, dry run ${dryRun ? 'ON: posting only in the test channel' : 'OFF'}).`,
  );
  return handle;
}
