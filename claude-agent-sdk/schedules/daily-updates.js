import { query } from '@anthropic-ai/claude-agent-sdk';
import { writeDaily } from '../agent/daily-draft.js';
import { inputNeeded } from '../agent/draft-rules.js';
import { findProgressUpdates } from '../agent/update-draft.js';
import { escapeMrkdwn } from '../approvals/card-builder.js';
import { isLive } from '../approvals/draft-record.js';
import { openDrafts, postDraft, sweepDrafts } from '../approvals/draft-thread.js';
import { loadConventions } from '../config/index.js';
import { callNotesFor, recapSettings } from './call-notes.js';
import { zonedParts } from './client-updates.js';
import {
  addressees,
  assertPostTarget,
  collectSources,
  DAILY_EVENT,
  DAY_MS,
  dayStart,
  findOwnPosts,
  NIGHT_MS,
  plainNames,
  readDailyUpdates,
  readerFor,
  silenceSettings,
} from './draft-pipeline.js';
import { startDueRuns } from './due-runs.js';
import { duePhase, nextUpdateDay, shortDate, teamMessagesSince } from './progress-updates.js';

/**
 * Daily updates. On the days without a main update, the bot drafts a short one for each active client at 9 PM and
 * posts it in that client's internal channel. Once someone allowed to approves it there, that exact text is sent
 * to the client (`approvals/draft-thread.js`, `approvals/client-send.js`).
 *
 * This file only decides who gets a draft and what it is written from. Clients, dry run and pause dates are the
 * silence alert's (`schedules/draft-pipeline.js`). A client that is not live yet gets its drafts in the test channel.
 *
 *  - One draft per client per day. Each carries hidden metadata with its date, read back from Slack before posting.
 *  - A client the team already updated that day is skipped. What was sent after midnight counts for the day before.
 *  - The draft covers everything since the last update the client got, whoever sent it.
 */

const SWEEP_MS = 5 * 60 * 1000;
const FIRST_SWEEP_MS = 20 * 1000;

/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('./draft-pipeline.js').Logger} Logger */
/** @typedef {{ key: string, reason: string }} Note */

/**
 * Settings with defaults filled in.
 * @param {Conventions} conventions
 */
export function dailySettings(conventions) {
  const cfg = conventions.daily_updates || {};
  return {
    enabled: cfg.enabled === true,
    days: cfg.days || ['monday', 'wednesday', 'thursday'],
    hour: cfg.hour ?? 21,
    minute: cfg.minute ?? 0,
    lookbackDays: cfg.lookback_days ?? 7,
  };
}

/**
 * The last daily update this client was sent, or null. Read from the drafts, which know what became of them.
 * @param {{ client: WebClient, channelId: string, key: string, sinceMs: number }} args
 * @returns {Promise<{ ms: number, text: string } | null>}
 */
async function lastSentDaily({ client, channelId, key, sinceMs }) {
  const sent = await findOwnPosts({
    client,
    channelId,
    oldestTs: (sinceMs / 1000).toFixed(6),
    eventType: DAILY_EVENT,
    match: (payload) => payload.client === key && payload.status === 'sent' && Boolean(payload.sent_ts),
  });
  const last = sent.sort((a, b) => Number(a.payload.sent_ts) - Number(b.payload.sent_ts)).at(-1);
  if (!last) return null;
  const { sent_ts: ts, sent_channel: channel } = last.payload;
  const res = await client.conversations.history({ channel, oldest: ts, latest: ts, inclusive: true, limit: 1 });
  return { ms: Number(ts) * 1000, text: res.messages?.[0]?.text || '' };
}

/**
 * @typedef {Object} DailyUpdate
 * @property {string} key
 * @property {string} name
 * @property {string} lead - The line on top of the draft, or the question when there is none.
 * @property {string} draft - Empty when the designer was asked for a line instead.
 * @property {string} since - What it covers, in words.
 * @property {string} channel
 * @property {boolean} sent - Posted for approval.
 */

/**
 * Draft today's short update for every client that is due one, and post it for approval.
 * @param {{ client: WebClient, logger?: Logger, conventions?: Conventions, deliver?: boolean, only?: string[], asOf?: number, now?: () => number, query?: typeof query }} args - `asOf` replays a past moment: nothing written after it is read.
 * @returns {Promise<{ drafts: DailyUpdate[], skipped: Note[], failed: Note[] }>}
 */
export async function runDailyUpdates({
  client,
  logger = console,
  conventions = loadConventions(),
  deliver = true,
  only,
  asOf,
  now = () => asOf ?? Date.now(),
  query: queryFn = query,
}) {
  const nowMs = now();
  const d = await openDrafts({ client, conventions, logger, now, query: queryFn });
  const { settings, sends, people } = d;
  const daily = dailySettings(conventions);
  const channels = await d.channels();
  const { timezone } = settings;
  const day = zonedParts(new Date(nowMs), timezone);
  const dayStartMs = dayStart(nowMs, timezone);
  const lookbackMs = nowMs - daily.lookbackDays * DAY_MS;
  const reader = readerFor(client, { untilMs: asOf });

  /** Read once for every client, and only when one needs it. @type {Promise<any[]> | null} */
  let standup = null;
  const callNotes = callNotesFor({ reader, conventions, settings, sinceMs: lookbackMs, logger });

  /** @type {DailyUpdate[]} */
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
        const names = away.map((id) => (channels.has(id) ? `#${channels.get(id)?.name}` : id));
        skip(`the bot is not in ${names.join(', ')}`);
        continue;
      }
      const live = isLive(key, { settings, sends });
      const channelId = live ? cfg.internal_channel : settings.testChannel;
      // Checked again when it is posted; here so a channel we may not post in never costs a draft.
      await assertPostTarget({ client, conventions, settings, channelId });
      const alreadyDrafted = async () =>
        (
          await findOwnPosts({
            client,
            channelId,
            oldestTs: (dayStartMs / 1000).toFixed(6),
            eventType: DAILY_EVENT,
            match: (payload) => payload.client === key && payload.date === day.dateKey,
          })
        ).length > 0;
      if (deliver && (await alreadyDrafted())) {
        skip('already got the draft for this day');
        continue;
      }

      // What the client last heard from us: a message the team wrote, or a daily update sent from here.
      const read = { reader, channelId: cfg.client_channel, people };
      const ours = await teamMessagesSince({ ...read, sinceMs: lookbackMs });
      const updates = await findProgressUpdates({ messages: ours, query: queryFn });
      const isToday = (/** @type {any} */ m) => Number(m.ts) * 1000 >= dayStartMs + NIGHT_MS;
      if (updates.some(isToday)) {
        skip('PIXELUP already sent an update this day');
        continue;
      }
      const lastByHand = updates.at(-1);
      const lastFromHere = await lastSentDaily({ client, channelId, key, sinceMs: lookbackMs });
      const last = [
        ...(lastByHand ? [{ ms: Number(lastByHand.ts) * 1000, text: lastByHand.text }] : []),
        ...(lastFromHere && lastFromHere.ms <= nowMs ? [lastFromHere] : []),
      ]
        .sort((a, b) => a.ms - b.ms)
        .at(-1);
      const sinceMs = last ? last.ms + 1000 : lookbackMs;

      standup ??= readDailyUpdates({ reader, settings, sinceMs: lookbackMs }).catch((e) => {
        logger.error(`Daily updates: drafting without the standup: ${e.message}`);
        return [];
      });
      const {
        otherNames,
        knownDates,
        dashboard: _,
        ...sources
      } = await collectSources({
        reader,
        key,
        conventions,
        settings,
        channels,
        people,
        sinceMs,
        standup: await standup,
        callNotes,
        // The main updates read the dashboard. This one is about what people said today.
        getView: null,
        logger,
      });

      const since = last ? shortDate(last.ms, timezone) : `more than ${daily.lookbackDays} days ago`;
      const hasSources = Boolean(
        sources.clientChannel || sources.internalChannel || sources.dailyUpdates || sources.calls,
      );
      const written = hasSources
        ? await writeDaily({
            sources: {
              ...sources,
              clientName: cfg.name,
              today: `${day.weekday} ${day.dateKey}`,
              since,
              lastUpdate: await people.named(last?.text || ''),
            },
            nextUpdate: nextUpdateDay(nowMs, conventions),
            voice: conventions.agency.voice,
            otherNames,
            nameOf: people.nameOf,
            dates: { known: knownDates, today: day.dateKey },
            query: queryFn,
          })
        : { text: '', problems: [], empty: true };

      const { who, where } = await addressees({
        cfg,
        channelName: channels.get(cfg.client_channel)?.name || '',
        plain: plainNames(settings, channelId),
        people,
      });
      const lead = written.text
        ? `${who} here's today's update for ${where}. ${escapeMrkdwn(inputNeeded(written.text))}`.trim()
        : written.empty
          ? `${who} I found nothing for ${cfg.name} today. Reply with one line and I'll draft it.`
          : `${who} I couldn't write a safe ${cfg.name} update today: ${escapeMrkdwn(written.problems.join(', and '))}. Reply with one line and I'll draft it from that.`;
      const entry = { key, name: cfg.name, lead, draft: written.text, since, channel: channelId, sent: false };
      if (deliver) {
        // Drafting takes a while. Look again, in case the team or another copy of the bot got here first.
        const lastSeen = Number(ours.at(-1)?.ts || 0);
        const newer = (await teamMessagesSince({ ...read, sinceMs: dayStartMs + NIGHT_MS })).filter(
          (m) => Number(m.ts) > lastSeen,
        );
        if (newer.length && (await findProgressUpdates({ messages: newer, query: queryFn })).length) {
          skip('PIXELUP sent an update while the draft was being written');
          continue;
        }
        if (await alreadyDrafted()) {
          skip('already got the draft for this day');
          continue;
        }
        await postDraft(d, { feature: 'daily', key, channelId, date: day.dateKey, text: written.text, lead });
        entry.sent = true;
      }
      drafts.push(entry);
    } catch (e) {
      const reason = /** @type {Error} */ (e).message;
      failed.push({ key, reason });
      logger.error(`Daily update failed for ${key}: ${reason}`);
    }
  }
  return { drafts, skipped, failed };
}

/**
 * Start the daily runs. Returns null when disabled.
 * @param {WebClient} client
 * @param {Logger} logger
 * @returns {NodeJS.Timeout | null}
 */
export function startDailyUpdateScheduler(client, logger) {
  const conventions = loadConventions();
  const settings = silenceSettings(conventions);
  const daily = dailySettings(conventions);
  if (!daily.enabled) {
    logger.info('Daily updates disabled (daily_updates.enabled is not true).');
    return null;
  }
  const handle = startDueRuns({
    name: 'Daily updates',
    logger,
    // Late is fine until midnight. Reminders and expiry are the sweep's.
    due: () => {
      const due = duePhase(Date.now(), { ...daily, reminderHour: 24 }, settings);
      return due?.phase === 'drafts' ? due : null;
    },
    run: (_, only) => runDailyUpdates({ client, logger, only }).then((r) => ({ ...r, posted: r.drafts.length })),
  });
  const { live_clients: live = [] } = conventions.client_sends || {};
  logger.info(
    `Daily updates started (${daily.days.join('/')} ${daily.hour}:${String(daily.minute).padStart(2, '0')} ${settings.timezone}, ` +
      `dry run ${settings.dryRun ? 'ON: posting only in the test channel' : `OFF, live for ${live.join(', ') || 'nobody'}`}).`,
  );
  return handle;
}

/**
 * Start looking after the drafts that wait for approval: daily updates and call recaps. Returns null when
 * neither is on.
 * @param {WebClient} client
 * @param {Logger} logger
 * @returns {NodeJS.Timeout | null}
 */
export function startDraftSweep(client, logger) {
  const conventions = loadConventions();
  if (!dailySettings(conventions).enabled && !recapSettings(conventions).enabled) return null;
  let running = false;
  const sweep = () => {
    if (running) return;
    running = true;
    openDrafts({ client, logger })
      .then(sweepDrafts)
      .catch((e) => logger.error(`Looking after drafts failed: ${e.message}`))
      .finally(() => {
        running = false;
      });
  };
  // Soon after a start, so what happened while the bot was down is not left for minutes.
  setTimeout(sweep, FIRST_SWEEP_MS).unref?.();
  const handle = setInterval(sweep, SWEEP_MS);
  handle.unref?.();
  return handle;
}
