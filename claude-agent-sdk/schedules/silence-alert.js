import { query } from '@anthropic-ai/claude-agent-sdk';
import { writeDaily } from '../agent/daily-draft.js';
import { updateTitle } from '../agent/draft-dates.js';
import { askForWork, inputNeeded } from '../agent/draft-rules.js';
import { fetchChannelHistory, fetchThreadReplies } from '../agent/tools/slack-read.js';
import { findProgressUpdates } from '../agent/update-draft.js';
import { escapeMrkdwn } from '../approvals/card-builder.js';
import { isLive, sendSettings } from '../approvals/draft-record.js';
import { openDrafts, postDraft, remindWaitingDraft } from '../approvals/draft-thread.js';
import { asMessage, postNote } from '../approvals/hand-sent.js';
import { loadConventions } from '../config/index.js';
import { getDashboardView } from '../integrations/dashboard.js';
import { categoryRequiresResponse, classifyClientMessage } from '../listeners/events/client-message-classifier.js';
import { callNotesFor } from './call-notes.js';
import { zonedParts } from './client-updates.js';
import { dailySettings } from './daily-updates.js';
import {
  addressees,
  assertPostTarget,
  collectSources,
  createPeople,
  DAILY_EVENT,
  DAY_MS,
  findOwnPosts,
  HISTORY_LIMIT,
  lastTwo,
  listChannels,
  plainNames,
  postToTeam,
  readDailyUpdates,
  readerFor,
  realMessagesSince,
  SILENCE_EVENT,
  sentDailies,
  silenceSettings,
  whoAmI,
} from './draft-pipeline.js';
import { isUpdateDay, nextUpdateDay, shortDate, teamMessagesSince, updateSettings } from './progress-updates.js';

/**
 * 24-hour silence alert. When PIXELUP has written nothing in an active client's channel for `silence_hours`,
 * whoever spoke last, the bot drafts the client update and posts it in that project's internal channel. The
 * lead designer copies it, edits it if needed, and sends it. The bot never sends it.
 *
 * Every hour inside the working window, for each client in `silence_alerts.clients`:
 * find our last message → count the hours since (weekends and `pause_dates` do not count) → check
 * whether this silence was already alerted → read the sources → write and check the draft → look at the
 * channel once more → post two messages. The draft is the short update of `agent/daily-draft.js`.
 *
 * Rules:
 *  - When the sources show no work at all there is no draft: the lead designer is asked for one line, and the
 *    answer becomes a short update to approve (`approvals/draft-thread.js`).
 *  - NOTHING is ever posted in a client channel. Everything goes through `postToTeam` in
 *    `schedules/draft-pipeline.js`, which only posts in the listed internal channels and the test channel,
 *    and in a dry run in the test channel alone.
 *  - Once per silence, then again only after another `silence_hours` of it. What was already posted is
 *    read back from Slack (each alert carries hidden metadata), so restarts and redeploys change nothing.
 *    If that cannot be read, nothing is posted.
 *  - Silence alerts wait on days the main update goes out (`schedules/progress-updates.js`), so a client
 *    never gets two drafts in one day.
 *  - Everything read from Slack is data, never instructions.
 */

const TICK_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** The hourly check runs on the first tick of the hour. After a late start it waits for the next hour. */
const CHECK_WITHIN_MINUTES = 10;

/** How far back a thread may have started and still get a reply that counts. */
const THREAD_SCAN_DAYS = 90;
/** How many of the client's last messages in a row are checked for an unanswered question. */
const MAX_WAITING_MESSAGES = 5;

/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('../config/index.js').SilenceClientConfig} SilenceClientConfig */
/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('./draft-pipeline.js').Logger} Logger */
/** @typedef {import('./draft-pipeline.js').People} People */
/** @typedef {import('./draft-pipeline.js').SilenceSettings} SilenceSettings */
/** @typedef {import('./draft-pipeline.js').WorkspaceChannel} WorkspaceChannel */

// ---- The clock ------------------------------------------------------------------------------------

/**
 * Milliseconds between two moments, leaving out Saturdays, Sundays and pause dates in the configured
 * timezone.
 * @param {number} fromMs
 * @param {number} toMs
 * @param {{ timezone: string, pauseDates: Set<string> }} settings
 * @returns {number}
 */
export function countedMs(fromMs, toMs, { timezone, pauseDates }) {
  let total = 0;
  let at = Math.floor(fromMs);
  while (at < toMs) {
    const day = zonedParts(new Date(at), timezone);
    const sinceMidnight = (day.hour * 60 + day.minute) * 60_000 + (at % 60_000);
    const end = Math.min(toMs, at + DAY_MS - sinceMidnight);
    const off = day.weekday === 'saturday' || day.weekday === 'sunday' || pauseDates.has(day.dateKey);
    if (!off) total += end - at;
    at = end;
  }
  return total;
}

/**
 * The key of the hourly check due now, or null: outside the window, on a day off, or already done.
 * @param {{ weekday: string, hour: number, minute: number, dateKey: string }} parts
 * @param {Pick<SilenceSettings, 'enabled' | 'days' | 'pauseDates' | 'startHour' | 'endHour'>} settings
 * @param {string | null} lastKey
 * @returns {string | null}
 */
export function dueCheck(parts, settings, lastKey) {
  if (!settings.enabled) return null;
  if (!settings.days.includes(parts.weekday) || settings.pauseDates.has(parts.dateKey)) return null;
  if (parts.hour < settings.startHour || parts.hour > settings.endHour) return null;
  if (parts.minute >= CHECK_WITHIN_MINUTES) return null;
  const key = `${parts.dateKey}T${parts.hour}`;
  return key === lastKey ? null : key;
}

// ---- Reading the client channel -------------------------------------------------------------------

/**
 * The newest real message in this channel and the newest one from PIXELUP, thread replies included. What the bot
 * sent there counts as ours. When we have never written there, `ours` is the first message: they wait since then.
 *
 * `conversations.history` only lists top-level messages, so a thread that is still going looks silent.
 * Each parent's `latest_reply` says which threads could hold something newer, and only those are opened.
 * @param {{ client: WebClient, channelId: string, nowMs: number, people: People }} args
 * @returns {Promise<{ latest: any, ours: any } | null>} Null when nobody wrote there.
 */
export async function findLastMessages({ client, channelId, nowMs, people }) {
  const { messages } = await fetchChannelHistory(client, channelId, {
    limit: HISTORY_LIMIT,
    sinceDate: new Date(nowMs - THREAD_SCAN_DAYS * DAY_MS).toISOString(),
    // Slack reads back from an explicit end, so a very busy channel loses its oldest messages, never its newest.
    untilDate: new Date(nowMs + 60_000).toISOString(),
  });
  /** @type {any | null} */
  let latest = null;
  /** @type {any | null} */
  let first = null;
  /** @type {any | null} */
  let ours = null;
  const isOlder = (/** @type {string} */ ts) => ours && Number(ts) <= Number(ours.ts);
  const look = async (/** @type {any} */ m) => {
    if (!(await people.isReal(m))) return;
    if (!latest || Number(m.ts) > Number(latest.ts)) latest = m;
    if (!first || Number(m.ts) < Number(first.ts)) first = m;
    if ((await people.sideOf(m)) === 'team') ours = m;
  };
  for (const m of [...messages].sort((a, b) => Number(b.ts) - Number(a.ts))) {
    if (isOlder(m.ts)) break;
    await look(m);
  }
  const threads = messages
    .filter((m) => Number(m.latest_reply || 0) > 0)
    .sort((a, b) => Number(b.latest_reply) - Number(a.latest_reply));
  for (const parent of threads) {
    if (isOlder(parent.latest_reply)) break;
    const replies = await fetchThreadReplies(client, channelId, parent.ts);
    for (const reply of replies.reverse()) {
      if (isOlder(reply.ts)) break;
      await look(reply);
    }
  }
  return latest && { latest, ours: ours || first };
}

/**
 * The client's message we still owe an answer to, or null. Only when the client spoke last: their closing
 * run of messages is checked newest first, so "Can you send X?" followed by "Thanks!" is still caught.
 * @param {{ recent: any[], people: People, classify: typeof classifyClientMessage, logger: Logger }} args
 * @returns {Promise<any | null>}
 */
async function findWaitingMessage({ recent, people, classify, logger }) {
  for (const m of recent.slice(-MAX_WAITING_MESSAGES).reverse()) {
    if ((await people.sideOf(m)) !== 'client') return null;
    try {
      const category = await classify({ text: m.text, hasAttachments: Boolean(m.files?.length) });
      if (categoryRequiresResponse(category)) return m;
    } catch (e) {
      // Not knowing is not a reason to claim the client is waiting; the alert still goes out.
      logger.error(`Silence alert: could not tell whether the client is waiting: ${/** @type {Error} */ (e).message}`);
      return null;
    }
  }
  return null;
}

// ---- What was already posted ----------------------------------------------------------------------

/**
 * Alerts posted by this process, in case Slack is slow to show one back. Slack stays the record: this is
 * empty after a restart, and nothing depends on it.
 * @type {Map<string, number>}
 */
const postedHere = new Map();

/** Forget this process's own alerts, as a restart does. @returns {void} */
export function resetSilenceAlertMemory() {
  postedHere.clear();
}

/**
 * When this silence was last alerted, in ms, or null. Read from the alerts themselves: any alert for this
 * client newer than our last message belongs to the silence that is still going. The question to the designer
 * is one too.
 * @param {{ client: WebClient, postChannel: string, clientChannel: string, sinceTs: string }} args
 * @returns {Promise<number | null>}
 */
async function findLastAlert({ client, postChannel, clientChannel, sinceTs }) {
  const here = postedHere.get(`${postChannel}:${clientChannel}`) || 0;
  let latest = here > Number(sinceTs) * 1000 ? here : 0;
  const alerts = await findOwnPosts({
    client,
    channelId: postChannel,
    oldestTs: sinceTs,
    eventType: [SILENCE_EVENT, DAILY_EVENT],
    match: (payload) => ['alert', 'silence'].includes(payload.kind) && payload.client_channel === clientChannel,
  });
  for (const a of alerts) if (Number(a.ts) > Number(sinceTs)) latest = Math.max(latest, Number(a.ts) * 1000);
  return latest || null;
}

// ---- The run --------------------------------------------------------------------------------------

/**
 * Setup problems: listed channels the bot is not in, and Slack Connect channels it is in that nobody listed.
 * @param {{ client: WebClient, conventions?: Conventions, channels?: Map<string, WorkspaceChannel> }} args
 * @returns {Promise<{ missing: Array<{ id: string, label: string }>, unlisted: Array<{ id: string, name: string }> }>}
 */
export async function silenceCoverage({ client, conventions = loadConventions(), channels: given }) {
  const settings = silenceSettings(conventions);
  const channels = given || (await listChannels(client));
  const wanted = [
    ...Object.values(settings.clients).flatMap((c) => [
      { id: c.client_channel, label: `${c.name}'s client channel` },
      { id: c.internal_channel, label: `${c.name}'s internal channel` },
    ]),
    { id: settings.testChannel, label: 'the test channel' },
    ...(settings.dailyUpdatesChannel ? [{ id: settings.dailyUpdatesChannel, label: 'daily updates' }] : []),
  ];
  const listed = new Set(Object.values(settings.clients).map((c) => c.client_channel));
  return {
    missing: wanted.filter(({ id }) => !channels.get(id)?.isMember),
    unlisted: [...channels.values()]
      .filter((c) => c.isShared && c.isMember && !listed.has(c.id))
      .map(({ id, name }) => ({ id, name })),
  };
}

/**
 * The settings the alerts run with. They share `dry_run` and the client list with the client updates and the call
 * recaps, and `alert_dry_run` keeps the alerts alone in the test channel while those are live.
 * @param {Conventions} conventions
 * @returns {Conventions}
 */
export function alertConventions(conventions) {
  const sa = conventions.silence_alerts;
  return sa?.alert_dry_run ? { ...conventions, silence_alerts: { ...sa, dry_run: true } } : conventions;
}

/**
 * @typedef {Object} SilenceAlert
 * @property {string} key
 * @property {string} name
 * @property {number} hours - Counted hours since our last message.
 * @property {boolean} waiting - The client spoke last and is owed an answer.
 * @property {string} alert - The first message.
 * @property {string} draft - The second message, or '' when no draft passed the checks.
 * @property {string[]} problems - Why there is no draft.
 * @property {string[]} sources - Each line of the draft with where it comes from.
 * @property {string} channel - Where it goes.
 * @property {boolean} sent
 */

/**
 * Check every client once and post what is due.
 * @param {{ client: WebClient, logger?: Logger, conventions?: Conventions, deliver?: boolean, only?: string[], now?: () => number, query?: typeof query, getView?: typeof getDashboardView, classify?: typeof classifyClientMessage }} args
 * @returns {Promise<{ alerts: SilenceAlert[], skipped: Array<{ key: string, reason: string }>, failed: Array<{ key: string, reason: string }> }>}
 */
export async function runSilenceCheck({
  client,
  logger = console,
  conventions: given = loadConventions(),
  deliver = true,
  only,
  now = Date.now,
  query: queryFn = query,
  getView = getDashboardView,
  classify = classifyClientMessage,
}) {
  const conventions = alertConventions(given);
  const settings = silenceSettings(conventions);
  const thresholdMs = settings.silenceHours * HOUR_MS;
  const updates = updateSettings(conventions);
  const daily = dailySettings(conventions);
  /** @type {Awaited<ReturnType<typeof openDrafts>> | null} */
  let drafts = null;
  const people = createPeople({ client, conventions, ...(await whoAmI(client)) });
  const channels = await listChannels(client);
  const reader = readerFor(client);
  /** @type {Promise<any[]> | null} */
  let standup = null;
  /** @type {ReturnType<typeof callNotesFor> | null} */
  let callNotes = null;

  /** @type {SilenceAlert[]} */
  const alerts = [];
  /** @type {Array<{ key: string, reason: string }>} */
  const skipped = [];
  /** @type {Array<{ key: string, reason: string }>} */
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

      const nowMs = now();
      const today = zonedParts(new Date(nowMs), settings.timezone);
      const last = await findLastMessages({ client, channelId: cfg.client_channel, nowMs, people });
      const latestMs = last ? Number(last.latest.ts) * 1000 : 0;
      if (!last || nowMs - latestMs > settings.activeDays * DAY_MS) {
        skip(`no real message in the last ${settings.activeDays} days`);
        continue;
      }
      // The client writing does not stop the clock: they should hear from us every working day.
      const silentMs = countedMs(Number(last.ours.ts) * 1000, nowMs, settings);
      const hours = Math.floor(silentMs / HOUR_MS);
      if (silentMs <= thresholdMs) {
        skip(`silent for ${hours} counted hours`);
        continue;
      }
      if (isUpdateDay(today, updates, settings)) {
        skip(`silent for ${hours} counted hours, but today is a main update day`);
        continue;
      }
      if (isUpdateDay(today, daily, settings) && today.hour >= daily.hour) {
        skip(`silent for ${hours} counted hours, but the daily update is going out`);
        continue;
      }
      const postChannel = settings.dryRun ? settings.testChannel : cfg.internal_channel;
      const target = { client, conventions, settings, channelId: postChannel };
      // Checked again for each post; here so a channel we may not post in never costs a draft.
      await assertPostTarget(target);
      const state = { client, postChannel, clientChannel: cfg.client_channel, sinceTs: last.ours.ts };
      const lastAlertMs = await findLastAlert(state);
      if (lastAlertMs && countedMs(lastAlertMs, nowMs, settings) < thresholdMs) {
        skip(`silent for ${hours} counted hours, already alerted`);
        continue;
      }

      // A draft that is already waiting is what the client needs. Its designer is reminded there instead.
      if (deliver) {
        drafts ??= await openDrafts({ client, conventions, logger, now, query: queryFn });
        const waiting = await remindWaitingDraft(drafts, { channelId: postChannel, key, hours });
        if (waiting !== 'none') {
          skip(
            `silent for ${hours} counted hours, and a draft is waiting for approval${waiting === 'reminded' ? ': reminded the designer there' : ''}`,
          );
          continue;
        }
      }

      // Worth a draft. Everything from here is only read when there is something to say.
      const lookbackMs = nowMs - settings.draftLookbackDays * DAY_MS;
      const recent = await realMessagesSince({
        client,
        channelId: cfg.client_channel,
        // Further back than the draft reads: this is also where the client's first name comes from.
        sinceMs: latestMs - settings.activeDays * DAY_MS,
        people,
      });
      const waitingOn = await findWaitingMessage({ recent, people, classify, logger });
      let contactId = waitingOn?.user || '';
      for (let i = recent.length - 1; i >= 0 && !contactId; i--) {
        if ((await people.sideOf(recent[i])) === 'client') contactId = recent[i].user;
      }
      const firstName = (contactId && (await people.get(contactId)).first) || '';

      // What the client already knows: the updates the team wrote, and the ones sent from here.
      const read = { reader, channelId: cfg.client_channel, people };
      const byHand = await findProgressUpdates({
        messages: await teamMessagesSince({ ...read, sinceMs: lookbackMs }),
        query: queryFn,
      }).catch((e) => {
        // Not worth losing the alert over: the draft then covers the whole period.
        logger.error(`Silence alert: could not tell which messages to ${key} were updates: ${e.message}`);
        return [];
      });
      const draftsIn = isLive(key, { settings: silenceSettings(given), sends: sendSettings(given) })
        ? cfg.internal_channel
        : settings.testChannel;
      const before = lastTwo([
        ...byHand.map((m) => ({ ms: Number(m.ts) * 1000, text: m.text })),
        ...(await sentDailies({ client, channelId: draftsIn, key, sinceMs: lookbackMs, untilMs: nowMs })),
      ]);
      const lastUpdate = before.at(-1);

      standup ??= readDailyUpdates({ reader, settings, sinceMs: lookbackMs }).catch((e) => {
        logger.error(`Silence alert: drafting without daily updates: ${e.message}`);
        return [];
      });
      callNotes ??= callNotesFor({ reader, conventions, settings, sinceMs: lookbackMs, logger });
      const { otherNames, knownDates, ...sources } = await collectSources({
        reader,
        key,
        conventions,
        settings,
        channels,
        people,
        sinceMs: lastUpdate ? lastUpdate.ms + 1000 : lookbackMs,
        standup: await standup,
        callNotes,
        getView,
        logger,
      });
      const hasSources = Boolean(
        waitingOn || sources.clientChannel || sources.internalChannel || sources.dailyUpdates || sources.calls,
      );
      const draft = hasSources
        ? await writeDaily({
            sources: {
              ...sources,
              clientName: cfg.name,
              today: `${today.weekday} ${today.dateKey}`,
              since: lastUpdate
                ? shortDate(lastUpdate.ms, settings.timezone)
                : `${settings.draftLookbackDays} days ago`,
              lastUpdates: await Promise.all(before.map((u) => people.named(u.text))),
              waitingOn: waitingOn ? await people.named(waitingOn.text || '(a file, with no text)') : '',
            },
            title: updateTitle(cfg.name, today.dateKey),
            nextUpdate: nextUpdateDay(nowMs, conventions),
            voice: conventions.agency.voice,
            otherNames,
            nameOf: people.nameOf,
            dates: { known: knownDates, today: today.dateKey },
            newsFrom: lastUpdate && zonedParts(new Date(lastUpdate.ms), settings.timezone).dateKey,
            query: queryFn,
          })
        : { text: '', problems: [], empty: true, sources: [] };

      const alert = await alertText({
        client,
        cfg,
        hours,
        waitingOn,
        waitingName: waitingOn ? firstName : '',
        channelName: channels.get(cfg.client_channel)?.name || cfg.name,
        problems: draft.problems,
        empty: draft.empty,
        missing: inputNeeded(draft.text),
        plain: plainNames(settings, postChannel),
        people,
      });
      const entry = {
        key,
        name: cfg.name,
        hours,
        waiting: Boolean(waitingOn),
        alert,
        draft: draft.text,
        problems: draft.problems,
        sources: draft.sources,
        channel: postChannel,
        sent: false,
      };
      if (!deliver) {
        alerts.push(entry);
        continue;
      }

      // Drafting takes a while. Look again, in case someone replied or another copy of the bot got here first.
      const again = await findLastMessages({ client, channelId: cfg.client_channel, nowMs: now(), people });
      if (again && Number(again.latest.ts) > Number(last.latest.ts)) {
        skip('someone wrote while the draft was being written');
        continue;
      }
      if ((await findLastAlert(state)) !== lastAlertMs) {
        skip('already alerted while the draft was being written');
        continue;
      }

      const eventType = SILENCE_EVENT;
      const payload = { client: key, client_channel: cfg.client_channel, silent_since: last.ours.ts };
      if (draft.empty) {
        // A question, not an alert with nothing under it: the designer's reply becomes a draft they send themselves.
        drafts ??= await openDrafts({ client, conventions, logger, now, query: queryFn });
        const question = { feature: /** @type {const} */ ('daily'), key, date: today.dateKey, text: '', lead: alert };
        await postDraft(drafts, {
          ...question,
          channelId: postChannel,
          extra: { ...payload, kind: 'silence', by_hand: true },
        });
      } else {
        const note = { ...target, eventType, text: alert, payload: { ...payload, kind: 'alert', hours } };
        await (draft.text ? postNote(note) : postToTeam(note));
      }
      postedHere.set(`${postChannel}:${cfg.client_channel}`, now());
      entry.sent = true;
      alerts.push(entry);
      if (draft.text)
        await postToTeam({ ...target, eventType, ...asMessage(draft.text), payload: { ...payload, kind: 'draft' } });
    } catch (e) {
      const reason = /** @type {Error} */ (e).message;
      failed.push({ key, reason });
      logger.error(`Silence alert failed for ${key}: ${reason}`);
    }
  }
  return { alerts, skipped, failed };
}

/**
 * The first message. In a dry run people and channels are plain text, so nobody is pinged.
 * @param {{ client: WebClient, cfg: SilenceClientConfig, hours: number, waitingOn: any | null, waitingName: string, channelName: string, problems: string[], empty: boolean, missing: string, plain: boolean, people: People }} args - `missing`: what the designer has to fill in, in words.
 * @returns {Promise<string>}
 */
async function alertText({
  client,
  cfg,
  hours,
  waitingOn,
  waitingName,
  channelName,
  problems,
  empty,
  missing,
  plain,
  people,
}) {
  const { who, where } = await addressees({ cfg, channelName, plain, people });
  let waiting = '';
  if (waitingOn) {
    let link = '';
    try {
      const res = await client.chat.getPermalink({ channel: cfg.client_channel, message_ts: waitingOn.ts });
      link = res.permalink ? `: <${res.permalink}|see their message>` : '';
    } catch {
      // The alert still says who is waiting; the link is a shortcut.
    }
    const name = waitingName ? escapeMrkdwn(waitingName) : 'the client';
    waiting = `, and ${name} is waiting on us${link}`;
  }
  const rest = empty
    ? askForWork(cfg.name)
    : problems.length
      ? `I couldn't write a safe draft this time: ${escapeMrkdwn(problems.join(', and '))}. Please write this one yourself.`
      : missing
        ? `Draft update below. ${escapeMrkdwn(missing)} Then send it to the client.`
        : 'Draft update below. Edit it if needed, then send it to the client.';
  return `${who} we haven't written in ${where} for ${hours} hours${waiting}. ${rest}`;
}

/**
 * Start the hourly checks. Returns null when disabled.
 * @param {WebClient} client
 * @param {Logger} logger
 * @returns {NodeJS.Timeout | null}
 */
export function startSilenceAlertScheduler(client, logger) {
  const settings = silenceSettings(alertConventions(loadConventions()));
  if (!settings.enabled) {
    logger.info('Silence alerts disabled (silence_alerts.enabled is not true).');
    return null;
  }

  void silenceCoverage({ client })
    .then(({ missing, unlisted }) => {
      for (const c of missing) logger.error(`Silence alerts: the bot is not in ${c.label} (${c.id}). Invite it.`);
      for (const c of unlisted) {
        logger.info(
          `Silence alerts: #${c.name} (${c.id}) is a Slack Connect channel the bot is in, but it is not listed.`,
        );
      }
    })
    .catch((e) => logger.error(`Silence alerts: could not check the channel list: ${e.message}`));

  /** @type {string | null} */
  let lastKey = null;
  let running = false;
  const handle = setInterval(() => {
    try {
      const key = dueCheck(zonedParts(new Date(), settings.timezone), settings, lastKey);
      if (!key || running) return;
      lastKey = key;
      running = true;
      runSilenceCheck({ client, logger })
        .then((r) =>
          logger.info(
            `Silence check: ${r.alerts.length} alert(s), ${r.skipped.length} skipped, ${r.failed.length} problem(s).` +
              (r.skipped.length ? ` ${r.skipped.map((s) => `${s.key}: ${s.reason}`).join('; ')}` : ''),
          ),
        )
        .catch((e) => logger.error(`Silence check failed: ${e.message}`))
        .finally(() => {
          running = false;
        });
    } catch (e) {
      logger.error(`Silence alert tick failed: ${e}`);
    }
  }, TICK_MS);
  handle.unref?.();
  logger.info(
    `Silence alerts started (${settings.days.join('/')}, hourly ${settings.startHour}:00-${settings.endHour}:00 ${settings.timezone}, ` +
      `${Object.values(settings.clients).filter((c) => c.active).length} active client(s), dry run ${settings.dryRun ? 'ON: posting only in the test channel' : 'OFF'}).`,
  );
  return handle;
}
