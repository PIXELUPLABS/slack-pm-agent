import { query } from '@anthropic-ai/claude-agent-sdk';
import { updateTitle } from '../agent/draft-dates.js';
import { askForWork, inputNeeded } from '../agent/draft-rules.js';
import { fetchChannelHistory } from '../agent/tools/slack-read.js';
import { findProgressUpdates, writeUpdate } from '../agent/update-draft.js';
import { escapeMrkdwn } from '../approvals/card-builder.js';
import { openDrafts, postDraft } from '../approvals/draft-thread.js';
import { asMessage, postNote } from '../approvals/hand-sent.js';
import { loadConventions } from '../config/index.js';
import { getDashboardView } from '../integrations/dashboard.js';
import { callNotesFor } from './call-notes.js';
import { zonedParts } from './client-updates.js';
import {
  addressees,
  assertPostTarget,
  collectSources,
  createPeople,
  DAILY_EVENT,
  DAY_MS,
  dayStart,
  findOwnPosts,
  HISTORY_LIMIT,
  lastTwo,
  listChannels,
  NIGHT_MS,
  plainNames,
  postToTeam,
  readDailyUpdates,
  readerFor,
  SENT_EVENT,
  sentDailies,
  silenceSettings,
  UPDATE_EVENT,
  whoAmI,
} from './draft-pipeline.js';
import { startDueRuns } from './due-runs.js';

/**
 * Tuesday and Friday updates. At 9 PM the bot drafts the main client update for each active client and
 * posts it in that client's internal channel. The lead designer checks it, edits it, and sends it: the bot
 * never does. If the update has not gone out by midnight, it follows up once, in the draft's thread.
 *
 * Clients, dry run, pause dates and the posting guard are the silence alert's (`schedules/draft-pipeline.js`),
 * so nothing here can post in a client channel either.
 *
 *  - One draft per client per day. Each carries hidden metadata with its date, read back from Slack before
 *    posting. If that cannot be read, nothing is posted.
 *  - A client the team already updated today is skipped. Only new messages count, never a thread reply;
 *    the model then says which of them are progress updates.
 *  - The draft covers everything since the last update the client got, and says so when one was missed. Friday's looks
 *    back over the whole week.
 *  - When the sources show no work at all there is no draft: the lead designer is asked for one line instead, and the
 *    answer becomes a short update to approve, like a daily one (`approvals/draft-thread.js`).
 */

/** The reminder still goes out if the bot was down at `reminder_hour`, up to this many hours later. */
const REMINDER_CATCH_UP_HOURS = 2;
/** How long after the start of an update day its update may still go out: noon the next day. */
const ON_TIME_MS = 36 * 60 * 60 * 1000;

/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('./draft-pipeline.js').Logger} Logger */
/** @typedef {import('./draft-pipeline.js').People} People */
/** @typedef {import('./draft-pipeline.js').SilenceSettings} SilenceSettings */

/**
 * Settings with defaults filled in.
 * @param {Conventions} conventions
 */
export function updateSettings(conventions) {
  const cfg = conventions.progress_updates || {};
  return {
    enabled: cfg.enabled === true,
    days: cfg.days || ['tuesday', 'friday'],
    hour: cfg.hour ?? 21,
    minute: cfg.minute ?? 0,
    reminder: cfg.reminder !== false,
    reminderHour: cfg.reminder_hour ?? 24,
    lookbackDays: cfg.lookback_days ?? 28,
  };
}

/** @typedef {ReturnType<typeof updateSettings>} UpdateSettings */

// ---- Days and dates -------------------------------------------------------------------------------

/**
 * Do updates go out on this day? Also asked for the daily ones.
 * @param {{ weekday: string, dateKey: string }} parts
 * @param {Pick<UpdateSettings, 'enabled' | 'days'>} updates
 * @param {{ pauseDates: Set<string> }} settings
 * @returns {boolean}
 */
export function isUpdateDay(parts, updates, settings) {
  return updates.enabled && updates.days.includes(parts.weekday) && !settings.pauseDates.has(parts.dateKey);
}

/**
 * What is due at this moment, and for which day: the drafts, the reminder, or nothing. A reminder at
 * midnight (`reminder_hour` 24) belongs to the day that just ended, so yesterday is looked at too. With
 * `reminder` off there is none.
 * @param {number} nowMs
 * @param {Pick<UpdateSettings, 'enabled' | 'days' | 'hour' | 'minute' | 'reminderHour'> & { reminder?: boolean }} updates
 * @param {{ timezone: string, pauseDates: Set<string> }} settings
 * @returns {{ phase: 'drafts' | 'reminder', dateKey: string } | null}
 */
export function duePhase(nowMs, updates, settings) {
  for (const daysBack of [0, 1]) {
    const start = dayStart(nowMs, settings.timezone) - daysBack * DAY_MS;
    const day = zonedParts(new Date(start), settings.timezone);
    const hours = (nowMs - start) / 3_600_000;
    if (!isUpdateDay(day, updates, settings) || hours < updates.hour + updates.minute / 60) continue;
    if (hours < updates.reminderHour) return { phase: 'drafts', dateKey: day.dateKey };
    if (updates.reminder !== false && hours < updates.reminderHour + REMINDER_CATCH_UP_HOURS) {
      return { phase: 'reminder', dateKey: day.dateKey };
    }
  }
  return null;
}

/**
 * The weekday of the next main update, for the shorter ones to point to.
 * @param {number} nowMs
 * @param {Conventions} conventions
 * @returns {string} e.g. "Friday".
 */
export function nextUpdateDay(nowMs, conventions) {
  const settings = silenceSettings(conventions);
  const schedule = { ...updateSettings(conventions), enabled: true };
  const today = dayStart(nowMs - NIGHT_MS, settings.timezone);
  for (let ahead = 1; ahead <= 14; ahead++) {
    const day = zonedParts(new Date(today + ahead * DAY_MS), settings.timezone);
    if (isUpdateDay(day, schedule, settings)) return capitalise(day.weekday);
  }
  return capitalise(schedule.days[0]);
}

/** "Tue Dec 22" @param {number} ms @param {string} timezone */
export function shortDate(ms, timezone) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  const parts = Object.fromEntries(format.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return `${parts.weekday} ${parts.month} ${parts.day}`;
}

/** @param {string} s */
export const capitalise = (s) => s[0].toUpperCase() + s.slice(1);

/**
 * What today's draft covers: from the last update the client got until now.
 *
 * Normally that is the update from the previous update day, and the heading is just its weekday. One sent
 * after midnight, or the next morning, still counts for that day. When that day's update never went out,
 * the draft starts from the last one before or after it and the heading gives that date instead, because
 * "Done since Friday" would be untrue.
 * @param {{ nowMs: number, updates: any[] | null, settings: { timezone: string, pauseDates: Set<string> }, schedule: UpdateSettings }} args - `updates`: the client's earlier updates, oldest first; null when they could not be told apart.
 * @returns {{ sinceMs: number, label: string, last: any | null }}
 */
export function coveredPeriod({ nowMs, updates, settings, schedule }) {
  const { timezone } = settings;
  const today = dayStart(nowMs, timezone);
  let previous = today - 7 * DAY_MS;
  for (let back = 1; back <= 7; back++) {
    const start = today - back * DAY_MS;
    if (isUpdateDay(zonedParts(new Date(start), timezone), { ...schedule, enabled: true }, settings)) {
      previous = start;
      break;
    }
  }
  // A weekday alone is only clear within the last few days: "since Tuesday" on a Tuesday could be either.
  const label =
    today - previous < 7 * DAY_MS
      ? capitalise(zonedParts(new Date(previous), timezone).weekday)
      : shortDate(previous, timezone);
  if (!updates) return { sinceMs: previous, label, last: null };

  const earlier = updates.map((m) => ({ m, ms: Number(m.ts) * 1000 })).filter(({ ms }) => ms < today + NIGHT_MS);
  const onTime = earlier.find(({ ms }) => ms >= previous && ms < previous + ON_TIME_MS);
  if (onTime) return { sinceMs: onTime.ms, label, last: onTime.m };
  const last = earlier.at(-1);
  const sinceMs = last ? last.ms : nowMs - schedule.lookbackDays * DAY_MS;
  return { sinceMs, label: shortDate(sinceMs, timezone), last: last?.m || null };
}

/**
 * What Friday's draft covers. It shows how far the week came, so it reads from Monday on, also when an update went out
 * on Tuesday. When the last update is older than that, it reads from there, like any other day.
 * @param {{ nowMs: number, period: ReturnType<typeof coveredPeriod>, timezone: string }} args
 * @returns {{ sinceMs: number, label: string, week: boolean }} `week`: this is Friday's.
 */
export function weekOrPeriod({ nowMs, period, timezone }) {
  const friday = zonedParts(new Date(nowMs), timezone).weekday === 'friday';
  const monday = dayStart(nowMs, timezone) - 4 * DAY_MS;
  // Sent in the night from Sunday to Monday still belongs to the week before.
  if (!friday || period.sinceMs < monday + NIGHT_MS) return { ...period, week: friday };
  return { sinceMs: monday, label: 'Monday', week: true };
}

// ---- Reading --------------------------------------------------------------------------------------

/**
 * New messages the team wrote in a client channel since a moment, oldest first. Thread replies are left
 * out: an update is a new message, and an answer in a thread is not one. So is what the bot sent after an
 * approval, a daily update or a recap: neither stands in for the main update.
 * @param {{ reader: WebClient, channelId: string, sinceMs: number, people: People }} args
 * @returns {Promise<any[]>}
 */
export async function teamMessagesSince({ reader, channelId, sinceMs, people }) {
  const { messages } = await fetchChannelHistory(reader, channelId, {
    limit: HISTORY_LIMIT,
    sinceDate: new Date(sinceMs).toISOString(),
  });
  /** @type {any[]} */
  const ours = [];
  for (const m of messages.sort((a, b) => Number(a.ts) - Number(b.ts))) {
    if ((m.thread_ts && m.thread_ts !== m.ts) || m.metadata?.event_type === SENT_EVENT) continue;
    if ((await people.isReal(m)) && (await people.sideOf(m)) === 'team') ours.push(m);
  }
  return ours;
}

/**
 * This client's posts for one day's update: the "ready" message, the draft and nothing else.
 * @param {{ client: WebClient, postChannel: string, clientChannel: string, dateKey: string, dayStartMs: number }} args
 * @returns {Promise<Array<{ ts: string, payload: any }>>}
 */
async function findUpdatePosts({ client, postChannel, clientChannel, dateKey, dayStartMs }) {
  return findOwnPosts({
    client,
    channelId: postChannel,
    oldestTs: (dayStartMs / 1000).toFixed(6),
    eventType: UPDATE_EVENT,
    match: (payload) => payload.client_channel === clientChannel && payload.date === dateKey,
  });
}

// ---- The runs -------------------------------------------------------------------------------------

/**
 * @typedef {{ key: string, reason: string }} Note
 *
 * @typedef {Object} UpdateDraft
 * @property {string} key
 * @property {string} name
 * @property {string} ready - The first message.
 * @property {string} draft - The second message, or '' when no draft passed the checks.
 * @property {string[]} problems - Why there is no draft.
 * @property {string} since - What the draft covers, as its heading says.
 * @property {string[]} sources - Each line of the draft with where it comes from.
 * @property {number} lateEdits - Replaying a past day: messages read whose wording changed after it.
 * @property {boolean} sent
 */

/**
 * What both runs need to know about the workspace.
 * @param {{ client: WebClient, conventions: Conventions, nowMs: number }} args
 */
async function openWorkspace({ client, conventions, nowMs }) {
  const settings = silenceSettings(conventions);
  const day = zonedParts(new Date(nowMs), settings.timezone);
  return {
    settings,
    schedule: updateSettings(conventions),
    people: createPeople({ client, conventions, ...(await whoAmI(client)) }),
    channels: await listChannels(client),
    day,
    dayStartMs: dayStart(nowMs, settings.timezone),
    weekday: capitalise(day.weekday),
  };
}

/**
 * Draft today's update for every client that is due one, and post it.
 * @param {{ client: WebClient, logger?: Logger, conventions?: Conventions, deliver?: boolean, only?: string[], asOf?: number, now?: () => number, query?: typeof query, getView?: typeof getDashboardView }} args - `asOf` replays a past moment: nothing written after it is read, and dashboards, which only show today, are left out.
 * @returns {Promise<{ drafts: UpdateDraft[], skipped: Note[], failed: Note[] }>}
 */
export async function runProgressUpdates({
  client,
  logger = console,
  conventions = loadConventions(),
  deliver = true,
  only,
  asOf,
  now = () => asOf ?? Date.now(),
  query: queryFn = query,
  getView = getDashboardView,
}) {
  const nowMs = now();
  const { settings, schedule, people, channels, day, dayStartMs, weekday } = await openWorkspace({
    client,
    conventions,
    nowMs,
  });
  const lookbackMs = nowMs - schedule.lookbackDays * DAY_MS;
  /** @type {Promise<any[]> | null} */
  let standup = null;
  /** @type {ReturnType<typeof callNotesFor> | null} */
  let callNotes = null;
  /** @type {Awaited<ReturnType<typeof openDrafts>> | null} */
  let waiting = null;

  /** @type {UpdateDraft[]} */
  const drafts = [];
  /** @type {Note[]} */
  const skipped = [];
  /** @type {Note[]} */
  const failed = [];

  for (const [key, cfg] of Object.entries(settings.clients)) {
    if (only?.length && !only.includes(key)) continue;
    const skip = (/** @type {string} */ reason) => skipped.push({ key, reason });
    if (!cfg.active) {
      skip('marked inactive');
      continue;
    }
    try {
      const away = [cfg.client_channel, cfg.internal_channel].filter((id) => !channels.get(id)?.isMember);
      if (away.length) {
        skip(
          `the bot is not in ${away.map((id) => (channels.has(id) ? `#${channels.get(id)?.name}` : id)).join(', ')}`,
        );
        continue;
      }
      const postChannel = settings.dryRun ? settings.testChannel : cfg.internal_channel;
      const target = { client, conventions, settings, channelId: postChannel };
      const state = { client, postChannel, clientChannel: cfg.client_channel, dateKey: day.dateKey, dayStartMs };
      // Checked again for each post; here so a channel we may not post in never costs a draft.
      await assertPostTarget(target);
      const alreadyPosted = async () =>
        (await findUpdatePosts(state)).length > 0 ||
        // The question that stands in for a draft when there was nothing to write from.
        (
          await findOwnPosts({
            client,
            channelId: postChannel,
            oldestTs: (dayStartMs / 1000).toFixed(6),
            eventType: DAILY_EVENT,
            match: (payload) => payload.client === key && payload.date === day.dateKey && payload.kind !== 'silence',
          })
        ).length > 0;
      if (deliver && (await alreadyPosted())) {
        skip('already got the draft for this day');
        continue;
      }

      /** @type {Set<string>} */
      const edited = new Set();
      const reader = readerFor(client, { untilMs: asOf, onLateEdit: (m) => edited.add(m.ts) });
      const read = { reader, channelId: cfg.client_channel, people };
      const ours = await teamMessagesSince({ ...read, sinceMs: lookbackMs });
      /** @type {any[] | null} */
      let updates = null;
      try {
        updates = await findProgressUpdates({ messages: ours, query: queryFn });
      } catch (e) {
        // One draft too many is easy to ignore; a missing one is not. So draft anyway.
        logger.error(
          `Progress updates ${key}: could not tell which messages were updates: ${/** @type {Error} */ (e).message}`,
        );
      }
      if (updates?.some((m) => Number(m.ts) * 1000 >= dayStartMs + NIGHT_MS)) {
        skip('PIXELUP already sent an update this day');
        continue;
      }

      const period = coveredPeriod({ nowMs, updates, settings, schedule });
      const { last } = period;
      const { sinceMs, label, week } = weekOrPeriod({ nowMs, period, timezone: settings.timezone });
      const dailies = await sentDailies({ client, channelId: postChannel, key, sinceMs: lookbackMs, untilMs: nowMs });
      const asSaid = (/** @type {any} */ m) => ({ ms: Number(m.ts) * 1000, text: m.text });
      const before = lastTwo([...(updates || []).map(asSaid), ...dailies]);
      // The last main update is what this one builds on, also when two daily ones came after it.
      if (last && !before.some((u) => u.ms === Number(last.ts) * 1000)) before.unshift(asSaid(last));
      standup ??= readDailyUpdates({
        reader: readerFor(client, { untilMs: asOf }),
        settings,
        sinceMs: lookbackMs,
      }).catch((e) => {
        logger.error(`Progress updates: drafting without daily updates: ${e.message}`);
        return [];
      });
      callNotes ??= callNotesFor({
        reader: readerFor(client, { untilMs: asOf }),
        conventions,
        settings,
        sinceMs: lookbackMs,
        logger,
      });
      const { otherNames, knownDates, ...sources } = await collectSources({
        reader,
        key,
        conventions,
        settings,
        channels,
        people,
        // The last updates are given to the model on their own, so the messages start right after them.
        sinceMs: last && sinceMs === period.sinceMs ? sinceMs + 1000 : sinceMs,
        standup: await standup,
        callNotes,
        getView: asOf === undefined ? getView : null,
        logger,
      });
      const draft = await writeUpdate({
        sources: {
          ...sources,
          clientName: cfg.name,
          today: `${day.weekday} ${day.dateKey}`,
          lastUpdates: await Promise.all(before.map((u) => people.named(u.text))),
        },
        headings: { title: updateTitle(cfg.name, day.dateKey), since: label, week },
        voice: conventions.agency.voice,
        otherNames,
        nameOf: people.nameOf,
        dates: { known: knownDates, today: day.dateKey },
        newsFrom: zonedParts(new Date(sinceMs), settings.timezone).dateKey,
        query: queryFn,
      });

      const { who, where } = await addressees({
        cfg,
        channelName: channels.get(cfg.client_channel)?.name || '',
        plain: plainNames(settings, postChannel),
        people,
      });
      const missing = inputNeeded(draft.text);
      const ready = draft.empty
        ? `${who} ${askForWork(cfg.name)}`
        : draft.problems.length
          ? `${who} ${weekday} update for ${where}: I couldn't write a safe draft this time: ${escapeMrkdwn(draft.problems.join(', and '))}. Please write this one yourself.`
          : missing
            ? `${who} ${weekday} update for ${where} is below. ${escapeMrkdwn(missing)} Then send it to the client.`
            : `${who} ${weekday} update for ${where} is ready. Check it, edit it if needed, then send it to the client.`;
      /** @type {UpdateDraft} */
      const entry = {
        key,
        name: cfg.name,
        ready,
        draft: draft.text,
        problems: draft.problems,
        since: label,
        sources: draft.sources,
        lateEdits: edited.size,
        sent: false,
      };
      if (!deliver) {
        drafts.push(entry);
        continue;
      }

      // Drafting takes a while. Look again, in case the team or another copy of the bot got here first.
      const lastSeen = Number(ours.at(-1)?.ts || 0);
      const newer = (await teamMessagesSince({ ...read, sinceMs: dayStartMs + NIGHT_MS })).filter(
        (m) => Number(m.ts) > lastSeen,
      );
      if (newer.length && (await findProgressUpdates({ messages: newer, query: queryFn })).length) {
        skip('PIXELUP sent an update while the draft was being written');
        continue;
      }
      if (await alreadyPosted()) {
        skip('already got the draft for this day');
        continue;
      }

      if (draft.empty) {
        waiting ??= await openDrafts({ client, conventions, logger, now, query: queryFn });
        // The designer sends this update, so the draft made from their line gets no Approve button either.
        const question = { feature: /** @type {const} */ ('daily'), key, date: day.dateKey, text: '', lead: ready };
        await postDraft(waiting, { ...question, channelId: postChannel, extra: { by_hand: true } });
        entry.sent = true;
        drafts.push(entry);
        continue;
      }
      const eventType = UPDATE_EVENT;
      const payload = { client: key, client_channel: cfg.client_channel, date: day.dateKey };
      const note = { ...target, eventType, text: ready, payload: { ...payload, kind: 'ready' } };
      await (draft.text ? postNote(note) : postToTeam(note));
      entry.sent = true;
      drafts.push(entry);
      if (draft.text)
        await postToTeam({ ...target, eventType, ...asMessage(draft.text), payload: { ...payload, kind: 'draft' } });
    } catch (e) {
      const reason = /** @type {Error} */ (e).message;
      failed.push({ key, reason });
      logger.error(`Progress update failed for ${key}: ${reason}`);
    }
  }
  return { drafts, skipped, failed };
}

/**
 * Follow up with the designer, once and in the draft's thread, when the update has not gone out since the
 * draft was posted. Run before the drafts are due, it is about yesterday's.
 * @param {{ client: WebClient, logger?: Logger, conventions?: Conventions, deliver?: boolean, only?: string[], asOf?: number, now?: () => number, query?: typeof query }} args
 * @returns {Promise<{ reminders: Array<{ key: string, text: string, sent: boolean }>, skipped: Note[], failed: Note[] }>}
 */
export async function runUpdateReminders({
  client,
  logger = console,
  conventions = loadConventions(),
  deliver = true,
  only,
  asOf,
  now = () => asOf ?? Date.now(),
  query: queryFn = query,
}) {
  const { hour, minute } = updateSettings(conventions);
  const draftsAfterMs = (hour * 60 + minute) * 60_000;
  const nowMs = now();
  const isNextDay = nowMs - dayStart(nowMs, silenceSettings(conventions).timezone) < draftsAfterMs;
  const { settings, people, channels, day, dayStartMs, weekday } = await openWorkspace({
    client,
    conventions,
    nowMs: isNextDay ? nowMs - DAY_MS : nowMs,
  });
  const reader = readerFor(client, { untilMs: asOf });

  /** @type {Array<{ key: string, text: string, sent: boolean }>} */
  const reminders = [];
  /** @type {Note[]} */
  const skipped = [];
  /** @type {Note[]} */
  const failed = [];

  for (const [key, cfg] of Object.entries(settings.clients)) {
    if (!cfg.active || (only?.length && !only.includes(key))) continue;
    const skip = (/** @type {string} */ reason) => skipped.push({ key, reason });
    try {
      const postChannel = settings.dryRun ? settings.testChannel : cfg.internal_channel;
      const posts = await findUpdatePosts({
        client,
        postChannel,
        clientChannel: cfg.client_channel,
        dateKey: day.dateKey,
        dayStartMs,
      });
      const thread = posts.find((p) => p.payload.kind === 'draft') || posts.find((p) => p.payload.kind === 'ready');
      if (!thread) {
        skip('got no draft this day');
        continue;
      }
      const replies = await client.conversations.replies({
        channel: postChannel,
        ts: thread.ts,
        limit: 200,
        include_all_metadata: true,
      });
      const reminded = /** @type {any[]} */ (replies.messages || []).some(
        (m) => m.metadata?.event_type === UPDATE_EVENT && m.metadata.event_payload?.kind === 'reminder',
      );
      if (reminded) {
        skip('already reminded');
        continue;
      }
      // Any other message to the client, like an answer to a question, does not mean the update went out.
      const since = await teamMessagesSince({
        reader,
        channelId: cfg.client_channel,
        sinceMs: dayStartMs + draftsAfterMs,
        people,
      });
      const sent = await findProgressUpdates({ messages: since, query: queryFn }).catch((e) => {
        logger.error(`Update reminder ${key}: could not tell which messages were updates: ${e.message}`);
        return since;
      });
      if (sent.length) {
        skip('the update has gone out');
        continue;
      }

      const { who, where } = await addressees({
        cfg,
        channelName: channels.get(cfg.client_channel)?.name || '',
        plain: plainNames(settings, postChannel),
        people,
      });
      const todo = thread.payload.kind === 'draft' ? 'check the draft above and send it' : 'write it and send it';
      const text = `${who} the ${weekday} update hasn't gone out in ${where} yet. Please ${todo}.`;
      const entry = { key, text, sent: false };
      if (deliver) {
        await postToTeam({
          client,
          conventions,
          settings,
          channelId: postChannel,
          text,
          eventType: UPDATE_EVENT,
          payload: { client: key, client_channel: cfg.client_channel, date: day.dateKey, kind: 'reminder' },
          threadTs: thread.ts,
        });
        entry.sent = true;
      }
      reminders.push(entry);
    } catch (e) {
      const reason = /** @type {Error} */ (e).message;
      failed.push({ key, reason });
      logger.error(`Update reminder failed for ${key}: ${reason}`);
    }
  }
  return { reminders, skipped, failed };
}

/**
 * Start the Tuesday/Friday runs. Returns null when disabled.
 * @param {WebClient} client
 * @param {Logger} logger
 * @returns {NodeJS.Timeout | null}
 */
export function startProgressUpdateScheduler(client, logger) {
  const conventions = loadConventions();
  const settings = silenceSettings(conventions);
  const schedule = updateSettings(conventions);
  if (!schedule.enabled) {
    logger.info('Progress updates disabled (progress_updates.enabled is not true).');
    return null;
  }

  const handle = startDueRuns({
    name: 'Progress updates',
    logger,
    due: () => duePhase(Date.now(), schedule, settings),
    run: (phase, only) =>
      phase === 'drafts'
        ? runProgressUpdates({ client, logger, only }).then((r) => ({ ...r, posted: r.drafts.length }))
        : runUpdateReminders({ client, logger, only }).then((r) => ({ ...r, posted: r.reminders.length })),
  });
  logger.info(
    `Progress updates started (${schedule.days.join('/')} ${schedule.hour}:${String(schedule.minute).padStart(2, '0')}, ` +
      `follow-up ${!schedule.reminder ? 'off' : schedule.reminderHour === 24 ? 'at midnight' : `at ${schedule.reminderHour}:00`}, ${settings.timezone}, dry run ${settings.dryRun ? 'ON: posting only in the test channel' : 'OFF'}).`,
  );
  return handle;
}
