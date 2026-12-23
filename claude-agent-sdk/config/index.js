import { readFileSync, writeFileSync } from 'node:fs';

import { isPlaceholderId, resetResolverCache } from './resolver.js';

/**
 * @typedef {Object} ClientConfig
 * @property {string} display_name
 * @property {string} channel_id - External client channel ({key}-pixelup); the bot never posts here.
 * @property {string} [internal_channel_id] - Internal channel ({key}-internal).
 * @property {string} list_id
 * @property {string} qa_list_id
 * @property {string} folder_id
 * @property {string[]} [aliases] - Extra names a meeting title may use for this client (matched case-insensitively).
 * @property {string[]} [email_domains] - Participant email domains that identify this client (e.g. "crossword.ai").
 */

/**
 * @typedef {Object} UserConfig
 * @property {string} name
 * @property {number} clickup_user_id
 * @property {'lead' | 'member'} role
 */

/**
 * @typedef {Object} IssueKindConfig
 * @property {string} tag - ClickUp tag name; must already exist in the space.
 * @property {string} [task_type] - ClickUp task type name (e.g. "Bug"). Omitted → the list's default type.
 */

/**
 * @typedef {Object} InternalListConfig
 * @property {string} display_name
 * @property {string} list_id
 * @property {string} [default_status] - This list has its own status pipeline, separate from clickup.statuses.
 * @property {string} [assignee_slack_id] - Everything logged here is assigned to this person.
 * @property {Record<string, IssueKindConfig>} [kinds] - Tag/type per issue kind (bug, feature).
 */

/**
 * @typedef {Object} SilenceClientConfig
 * @property {string} name - What alerts and drafts call this client.
 * @property {string} client_channel - Slack channel ID shared with the client. Only ever read.
 * @property {string} internal_channel - Slack channel ID the alert and draft are posted in.
 * @property {string} lead_designer - Slack user ID tagged on the alert.
 * @property {boolean} active - false skips this client entirely.
 * @property {string[]} [aliases] - Other names the team uses for this client.
 * @property {string[]} [email_domains] - Who joins their calls (e.g. "final.ai"), for matching call notes to the client.
 */

/**
 * @typedef {Object} SilenceAlertsConfig
 * @property {boolean} [enabled]
 * @property {boolean} [dry_run] - On unless exactly false.
 * @property {string} test_channel
 * @property {string[]} [test_clients] - While dry_run is on, only these clients are handled. Empty: all of them.
 * @property {boolean} [test_tags] - Tag people for real in the test channel. Off: names are plain text there.
 * @property {string} [daily_updates_channel]
 * @property {string[]} [pause_dates] - YYYY-MM-DD. No checks that day, and its hours do not count as silence.
 * @property {string[]} [days]
 * @property {number} [start_hour] - First check of the day.
 * @property {number} [end_hour] - Last check of the day (inclusive).
 * @property {string} [timezone]
 * @property {number} [silence_hours]
 * @property {number} [active_days]
 * @property {number} [draft_lookback_days]
 * @property {Record<string, SilenceClientConfig>} clients
 */

/**
 * @typedef {Object} DailyUpdatesConfig
 * @property {boolean} [enabled]
 * @property {string[]} [days]
 * @property {number} [hour] - When drafts are posted. After downtime they still go out until midnight.
 * @property {number} [minute]
 * @property {number} [lookback_days] - The furthest back a draft reads when no earlier update is found.
 */

/**
 * @typedef {Object} ClientSendsConfig
 * @property {string[]} [live_clients] - Client keys whose approved drafts go to the client channel. Everyone else's stay in the test channel.
 * @property {string[]} [approvers] - Slack user IDs who can approve or change a daily update besides the lead designer. Recaps are the lead designer's alone, except in the test channel.
 * @property {number} [reminder_hour] - One reminder in the draft's thread. 24 is midnight, at the end of that day.
 * @property {number} [expires_hour] - The next day, when an unapproved draft expires.
 */

/**
 * @typedef {Object} ProgressUpdatesConfig
 * @property {boolean} [enabled]
 * @property {string[]} [days]
 * @property {number} [hour] - When drafts are posted. After downtime they still go out until `reminder_hour`.
 * @property {number} [minute]
 * @property {number} [reminder_hour] - When the designer is followed up with if the update has not gone out yet. 24 is midnight, at the end of that day.
 * @property {number} [lookback_days] - How far back to look for the last update the client got.
 */

/**
 * @typedef {Object} CallRecapsConfig
 * @property {boolean} [enabled]
 * @property {number} [wait_minutes] - How long after the first notes to wait for the other tool's.
 * @property {number} [late_hours] - How long the other tool's notes may still arrive and be added in the thread.
 * @property {string[]} [also_tag] - Slack user IDs tagged on every recap besides the lead designer.
 * @property {string[]} [sales_title_words] - A tl;dv title with one of these, naming no client, is a sales call.
 */

/**
 * @typedef {Object} OnboardingConfig
 * @property {boolean} [enabled]
 * @property {boolean} [dry_run] - On unless exactly false. Cards go to `silence_alerts.test_channel`, and approving one creates nothing.
 * @property {string} channel - Slack channel ID the cards are posted in. They show the client's email, so an internal one.
 * @property {string[]} approvers - Slack user IDs who can approve, edit and start one, and get the Contra sign-in link.
 * @property {string[]} team - Slack user IDs added to both channels of every new client.
 * @property {string} [welcome_sender] - Asked to send the welcome message. The first approver when absent.
 * @property {string} [dashboard_owner] - Asked to make the dashboard while the bot can't.
 * @property {boolean} [create_dashboard] - Ask the dashboard to make the project itself. It can't yet, so leave this off.
 * @property {string} payments_since - YYYY-MM-DD, IST. Contra payments from before this day are ignored.
 * @property {number} [check_minutes] - How often to look at Contra.
 */

/**
 * @typedef {Object} Conventions
 * @property {{ name: string, voice: string }} agency
 * @property {{ task_name_format: string, priorities: Record<string, number>, default_priority: string, statuses: string[], default_status: string, qa_statuses?: string[], qa_default_status?: string, project_stage_field?: { id: string, options: Record<string, string> } }} clickup
 * @property {{ list_name: string, tasks: string[] }} [scaffold_template]
 * @property {Record<string, ClientConfig>} clients
 * @property {Record<string, UserConfig>} users
 * @property {Record<string, InternalListConfig>} [internal_lists] - Non-client ClickUp lists (e.g. Automation Ideas in Operations) the agent may log to.
 * @property {{ drafts_channel_id: string, conversation_channel_ids?: string[], registration_alert_slack_id?: string }} channels
 * @property {{ enabled: boolean, days: string[], hour: number, minute: number, timezone: string }} client_updates
 * @property {{ enabled?: boolean, recipient_slack_id?: string, days?: string[], hour?: number, minute?: number, timezone?: string, lookback_hours?: number, monday_lookback_hours?: number, thread_scan_hours?: number, internal_channels?: string[], weekly_review?: { enabled?: boolean, day?: string, lookback_hours?: number, thread_scan_hours?: number } }} [daily_brief] - Morning founder brief from internal channels; `weekly_review` turns one weekday into a week-in-review instead.
 * @property {{ enabled?: boolean, channel_id: string, standup_channel_id?: string, internal_email_domains?: string[], ignore_title_patterns?: string[] }} [meeting_transcripts] - Fireflies transcript → internal recap automation, with daily standup action items routed separately.
 * @property {{ enabled?: boolean, days?: string[], hour?: number, minute?: number, timezone?: string, lookback_hours?: number, projects?: Record<string, { client_channel: string, internal_channel: string }> }} [dashboard_sync] - Daily: each client dashboard reads its client's `{client}-pixelup` channel (`client_channel`) and gets one card, a summary plus proposed changes, posted in its `{key}-internal` channel (`internal_channel`). Each is a name or ID. Never posts in the client channel.
 * @property {SilenceAlertsConfig} [silence_alerts] - When a client channel has had no real message for `silence_hours` counted hours (weekends and `pause_dates` excluded), drafts the client update and posts it in that client's internal channel for the lead designer to send. `dry_run` (on unless exactly false) sends everything to `test_channel` instead, pinging nobody unless `test_tags` is on.
 * @property {ProgressUpdatesConfig} [progress_updates] - Drafts the main client update on the configured days and posts it in each client's internal channel, then reminds the lead designer once at `reminder_hour`. Clients, `dry_run`, `test_channel`, `pause_dates` and timezone all come from `silence_alerts`. Not to be confused with `client_updates`, the older ClickUp-based drafts (off).
 * @property {DailyUpdatesConfig} [daily_updates] - Short Monday/Wednesday/Thursday updates, drafted for approval. Clients, `dry_run`, `test_channel` and `pause_dates` come from `silence_alerts`.
 * @property {ClientSendsConfig} [client_sends] - Who may approve daily updates and call recaps, and which clients really get them.
 * @property {OnboardingConfig} [onboarding] - A client payment on Contra (or a start by hand) becomes a card, and approving it creates both Slack channels, invites the team and the client, and drafts the welcome.
 * @property {CallRecapsConfig} [call_recaps] - After a client call, posts internal notes and a client-ready recap in that client's internal channel, from the Fireflies and tl;dv notes. Clients, `dry_run` and `test_channel` come from `silence_alerts`; the notes channels from `meeting_transcripts` and `tldv_sales_threads`.
 * @property {{ enabled?: boolean, tldv_channel_id: string, sales_channel_id: string, lookback_days?: number, max_hours_after_call?: number }} [tldv_sales_threads] - Copies each tl;dv call-notes post from `tldv_channel_id` into the thread of the matching PIXELUP Leads "A call was booked" message in `sales_channel_id`. Matched by the lead's name or business in the tl;dv title plus the booked call time; `lookback_days` bounds the #sales history read, `max_hours_after_call` how long after the call the notes may arrive.
 * @property {{ enabled?: boolean, threshold_hours?: number, ack_emoji?: string[] }} [client_response_watchdog] - Nudges the team in a client's internal channel when a client message in their {key}-pixelup channel goes unanswered for threshold_hours; repeats every threshold_hours until a team member replies or reacts with one of ack_emoji (default: thumbs-up / check-mark) on the tracked message.
 */

const DEFAULT_PATH = new URL('./conventions.json', import.meta.url);

/** @type {Conventions | null} */
let cached = null;

/**
 * Validate the conventions shape, throwing a single error listing every problem.
 * @param {any} data
 * @returns {Conventions}
 */
export function validateConventions(data) {
  /** @type {string[]} */
  const problems = [];

  if (!data || typeof data !== 'object') {
    throw new Error('conventions.json: file must contain a JSON object');
  }

  for (const key of ['agency', 'clickup', 'clients', 'users', 'channels', 'client_updates']) {
    if (!data[key] || typeof data[key] !== 'object') problems.push(`missing or invalid "${key}" section`);
  }

  if (data.clickup) {
    if (typeof data.clickup.task_name_format !== 'string') problems.push('clickup.task_name_format must be a string');
    if (!data.clickup.priorities || typeof data.clickup.priorities !== 'object') {
      problems.push('clickup.priorities must be an object');
    } else if (data.clickup.default_priority && !(data.clickup.default_priority in data.clickup.priorities)) {
      problems.push(`clickup.default_priority "${data.clickup.default_priority}" is not in clickup.priorities`);
    }
  }

  if (data.clients) {
    for (const [key, client] of Object.entries(data.clients)) {
      for (const field of ['display_name', 'channel_id', 'list_id', 'qa_list_id', 'folder_id']) {
        if (typeof (/** @type {any} */ (client)?.[field]) !== 'string') {
          problems.push(`clients.${key}.${field} must be a string`);
        }
      }
      const internal = /** @type {any} */ (client)?.internal_channel_id;
      if (internal !== undefined && typeof internal !== 'string') {
        problems.push(`clients.${key}.internal_channel_id must be a string when present`);
      }
      for (const listField of ['aliases', 'email_domains']) {
        const value = /** @type {any} */ (client)?.[listField];
        if (
          value !== undefined &&
          (!Array.isArray(value) || value.some((/** @type {any} */ v) => typeof v !== 'string'))
        ) {
          problems.push(`clients.${key}.${listField} must be an array of strings when present`);
        }
      }
    }
  }

  if (data.users) {
    for (const [slackId, user] of Object.entries(data.users)) {
      const u = /** @type {any} */ (user);
      if (typeof u?.name !== 'string') problems.push(`users.${slackId}.name must be a string`);
      if (typeof u?.clickup_user_id !== 'number') problems.push(`users.${slackId}.clickup_user_id must be a number`);
      if (u?.role !== 'lead' && u?.role !== 'member') problems.push(`users.${slackId}.role must be "lead" or "member"`);
    }
  }

  if (data.channels && data.channels.conversation_channel_ids !== undefined) {
    if (
      !Array.isArray(data.channels.conversation_channel_ids) ||
      data.channels.conversation_channel_ids.some((/** @type {any} */ id) => typeof id !== 'string')
    ) {
      problems.push('channels.conversation_channel_ids must be an array of strings when present');
    }
  }

  if (data.channels && data.channels.registration_alert_slack_id !== undefined) {
    if (typeof data.channels.registration_alert_slack_id !== 'string') {
      problems.push('channels.registration_alert_slack_id must be a string when present');
    }
  }

  const validDays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

  if (data.client_updates) {
    for (const day of data.client_updates.days || []) {
      if (!validDays.includes(day)) problems.push(`client_updates.days contains invalid day "${day}"`);
    }
  }

  if (data.daily_brief !== undefined) {
    const db = data.daily_brief;
    if (!db || typeof db !== 'object') {
      problems.push('daily_brief must be an object when present');
    } else {
      if (db.enabled !== undefined && typeof db.enabled !== 'boolean') {
        problems.push('daily_brief.enabled must be a boolean when present');
      }
      if (db.recipient_slack_id !== undefined && typeof db.recipient_slack_id !== 'string') {
        problems.push('daily_brief.recipient_slack_id must be a string when present');
      }
      if (db.days !== undefined && !Array.isArray(db.days)) {
        problems.push('daily_brief.days must be an array when present');
      } else {
        for (const day of db.days || []) {
          if (!validDays.includes(day)) problems.push(`daily_brief.days contains invalid day "${day}"`);
        }
      }
      for (const field of ['hour', 'minute', 'lookback_hours', 'monday_lookback_hours', 'thread_scan_hours']) {
        const value = db[field];
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
          problems.push(`daily_brief.${field} must be a non-negative number when present`);
        }
      }
      if (db.timezone !== undefined && typeof db.timezone !== 'string') {
        problems.push('daily_brief.timezone must be a string when present');
      }
      if (
        db.internal_channels !== undefined &&
        (!Array.isArray(db.internal_channels) ||
          db.internal_channels.some((/** @type {any} */ n) => typeof n !== 'string'))
      ) {
        problems.push('daily_brief.internal_channels must be an array of channel-name strings when present');
      }
      if (db.weekly_review !== undefined) {
        const wr = db.weekly_review;
        if (!wr || typeof wr !== 'object') {
          problems.push('daily_brief.weekly_review must be an object when present');
        } else {
          if (wr.enabled !== undefined && typeof wr.enabled !== 'boolean') {
            problems.push('daily_brief.weekly_review.enabled must be a boolean when present');
          }
          if (wr.day !== undefined && !validDays.includes(wr.day)) {
            problems.push(`daily_brief.weekly_review.day is not a valid day: "${wr.day}"`);
          }
          for (const field of ['lookback_hours', 'thread_scan_hours']) {
            const value = wr[field];
            if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
              problems.push(`daily_brief.weekly_review.${field} must be a non-negative number when present`);
            }
          }
          // A review day the schedule never fires on would silently never run.
          const day = wr.day || 'monday';
          if (wr.enabled === true && db.days !== undefined && Array.isArray(db.days) && !db.days.includes(day)) {
            problems.push(`daily_brief.weekly_review.day "${day}" is not in daily_brief.days, so it would never run`);
          }
          // The thread scan has to reach further back than the window it briefs on,
          // or a thread whose parent predates the week is invisible.
          if (
            typeof wr.thread_scan_hours === 'number' &&
            typeof wr.lookback_hours === 'number' &&
            wr.thread_scan_hours < wr.lookback_hours
          ) {
            problems.push('daily_brief.weekly_review.thread_scan_hours must be >= its lookback_hours');
          }
        }
      }
      // The scheduler needs somewhere to send it; the CLI can be told at run time.
      if (db.enabled === true && !db.recipient_slack_id) {
        problems.push('daily_brief.recipient_slack_id is required when daily_brief.enabled is true');
      }
    }
  }

  if (data.meeting_transcripts !== undefined) {
    const mt = data.meeting_transcripts;
    if (!mt || typeof mt !== 'object') {
      problems.push('meeting_transcripts must be an object when present');
    } else {
      if (typeof mt.channel_id !== 'string') problems.push('meeting_transcripts.channel_id must be a string');
      if (mt.standup_channel_id !== undefined && typeof mt.standup_channel_id !== 'string') {
        problems.push('meeting_transcripts.standup_channel_id must be a string when present');
      }
      if (mt.enabled !== undefined && typeof mt.enabled !== 'boolean') {
        problems.push('meeting_transcripts.enabled must be a boolean when present');
      }
      if (
        mt.internal_email_domains !== undefined &&
        (!Array.isArray(mt.internal_email_domains) ||
          mt.internal_email_domains.some((/** @type {any} */ d) => typeof d !== 'string'))
      ) {
        problems.push('meeting_transcripts.internal_email_domains must be an array of strings when present');
      }
      if (
        mt.ignore_title_patterns !== undefined &&
        (!Array.isArray(mt.ignore_title_patterns) ||
          mt.ignore_title_patterns.some((/** @type {any} */ p) => typeof p !== 'string'))
      ) {
        problems.push('meeting_transcripts.ignore_title_patterns must be an array of strings when present');
      }
    }
  }

  if (data.tldv_sales_threads !== undefined) {
    const ts = data.tldv_sales_threads;
    if (!ts || typeof ts !== 'object') {
      problems.push('tldv_sales_threads must be an object when present');
    } else {
      if (ts.enabled !== undefined && typeof ts.enabled !== 'boolean') {
        problems.push('tldv_sales_threads.enabled must be a boolean when present');
      }
      for (const field of ['tldv_channel_id', 'sales_channel_id']) {
        if (typeof ts[field] !== 'string') problems.push(`tldv_sales_threads.${field} must be a string`);
      }
      if (
        typeof ts.tldv_channel_id === 'string' &&
        ts.tldv_channel_id !== '' &&
        ts.tldv_channel_id === ts.sales_channel_id
      ) {
        problems.push('tldv_sales_threads.tldv_channel_id and sales_channel_id must be different channels');
      }
      for (const field of ['lookback_days', 'max_hours_after_call']) {
        if (ts[field] !== undefined && !(typeof ts[field] === 'number' && ts[field] > 0 && ts[field] <= 365)) {
          problems.push(`tldv_sales_threads.${field} must be a number between 0 and 365 when present`);
        }
      }
    }
  }

  if (data.client_response_watchdog !== undefined) {
    const crw = data.client_response_watchdog;
    if (!crw || typeof crw !== 'object') {
      problems.push('client_response_watchdog must be an object when present');
    } else {
      if (crw.enabled !== undefined && typeof crw.enabled !== 'boolean') {
        problems.push('client_response_watchdog.enabled must be a boolean when present');
      }
      if (
        crw.threshold_hours !== undefined &&
        (typeof crw.threshold_hours !== 'number' || !Number.isFinite(crw.threshold_hours) || crw.threshold_hours <= 0)
      ) {
        problems.push('client_response_watchdog.threshold_hours must be a positive number when present');
      }
      if (
        crw.ack_emoji !== undefined &&
        (!Array.isArray(crw.ack_emoji) ||
          crw.ack_emoji.length === 0 ||
          crw.ack_emoji.some((/** @type {any} */ v) => typeof v !== 'string'))
      ) {
        problems.push('client_response_watchdog.ack_emoji must be a non-empty array of strings when present');
      }
    }
  }

  if (data.dashboard_sync !== undefined) {
    const ds = data.dashboard_sync;
    if (!ds || typeof ds !== 'object') {
      problems.push('dashboard_sync must be an object when present');
    } else {
      if (ds.enabled !== undefined && typeof ds.enabled !== 'boolean') {
        problems.push('dashboard_sync.enabled must be a boolean when present');
      }
      if (ds.channel !== undefined) {
        problems.push("dashboard_sync.channel is no longer used: each project's card goes to its own internal_channel");
      }
      if (ds.days !== undefined) {
        if (!Array.isArray(ds.days)) problems.push('dashboard_sync.days must be an array when present');
        else {
          for (const day of ds.days) {
            if (!validDays.includes(day)) problems.push(`dashboard_sync.days contains invalid day "${day}"`);
          }
        }
      }
      if (ds.hour !== undefined && (!Number.isInteger(ds.hour) || ds.hour < 0 || ds.hour > 23)) {
        problems.push('dashboard_sync.hour must be a whole number from 0 to 23 when present');
      }
      if (ds.minute !== undefined && (!Number.isInteger(ds.minute) || ds.minute < 0 || ds.minute > 59)) {
        problems.push('dashboard_sync.minute must be a whole number from 0 to 59 when present');
      }
      if (ds.timezone !== undefined && typeof ds.timezone !== 'string') {
        problems.push('dashboard_sync.timezone must be a string when present');
      }
      if (
        ds.lookback_hours !== undefined &&
        (typeof ds.lookback_hours !== 'number' || !Number.isFinite(ds.lookback_hours) || ds.lookback_hours <= 0)
      ) {
        problems.push('dashboard_sync.lookback_hours must be a positive number when present');
      }
      if (ds.projects !== undefined) {
        if (!ds.projects || typeof ds.projects !== 'object' || Array.isArray(ds.projects)) {
          problems.push(
            'dashboard_sync.projects must be an object of dashboard link → { client_channel, internal_channel }',
          );
        } else {
          // A Slack channel ID (C…/G…); anything else is taken as a channel name.
          const isId = (/** @type {string} */ s) => /^[CG][A-Z0-9]{8,}$/.test(s);
          for (const [slug, entry] of Object.entries(ds.projects)) {
            if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
              problems.push(`dashboard_sync.projects has an invalid dashboard link "${slug}"`);
            }
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
              problems.push(`dashboard_sync.projects.${slug} must be { client_channel, internal_channel }`);
              continue;
            }
            const read = typeof entry.client_channel === 'string' ? entry.client_channel.trim().replace(/^#/, '') : '';
            const post =
              typeof entry.internal_channel === 'string' ? entry.internal_channel.trim().replace(/^#/, '') : '';
            if (!read) {
              problems.push(`dashboard_sync.projects.${slug}.client_channel must be a channel name or ID`);
            } else if (!isId(read) && !/-pixelup$/i.test(read)) {
              problems.push(
                `dashboard_sync.projects.${slug}.client_channel must be the client's {client}-pixelup channel`,
              );
            }
            if (!post) {
              problems.push(`dashboard_sync.projects.${slug}.internal_channel must be a channel name or ID`);
            } else if (/-pixelup$/i.test(post)) {
              problems.push(
                `dashboard_sync.projects.${slug}.internal_channel points at a client-facing channel; the card goes to the -internal one`,
              );
            } else if (!isId(post) && !/-internal$/i.test(post)) {
              problems.push(`dashboard_sync.projects.${slug}.internal_channel must be a {client}-internal channel`);
            }
            if (read && post && read.toLowerCase() === post.toLowerCase()) {
              problems.push(`dashboard_sync.projects.${slug} reads and posts in the same channel`);
            }
            for (const key of Object.keys(entry)) {
              if (key !== 'client_channel' && key !== 'internal_channel') {
                problems.push(`dashboard_sync.projects.${slug} has an unknown setting "${key}"`);
              }
            }
          }
        }
      }
    }
  }

  if (data.silence_alerts !== undefined) problems.push(...silenceAlertProblems(data.silence_alerts, validDays));
  if (data.call_recaps !== undefined) problems.push(...callRecapProblems(data.call_recaps, data));
  if (data.onboarding !== undefined) problems.push(...onboardingProblems(data.onboarding, data));
  if (data.progress_updates !== undefined) {
    problems.push(...progressUpdateProblems(data.progress_updates, data.silence_alerts, validDays));
  }
  if (data.daily_updates !== undefined) problems.push(...dailyUpdateProblems(data.daily_updates, data, validDays));
  if (data.client_sends !== undefined) problems.push(...clientSendProblems(data.client_sends, data.silence_alerts));

  if (data.internal_lists) {
    for (const [key, list] of Object.entries(data.internal_lists)) {
      for (const field of ['display_name', 'list_id']) {
        if (typeof (/** @type {any} */ (list)?.[field]) !== 'string') {
          problems.push(`internal_lists.${key}.${field} must be a string`);
        }
      }
      const defaultStatus = /** @type {any} */ (list)?.default_status;
      if (defaultStatus !== undefined && typeof defaultStatus !== 'string') {
        problems.push(`internal_lists.${key}.default_status must be a string when present`);
      }
      const assignee = /** @type {any} */ (list)?.assignee_slack_id;
      if (assignee !== undefined && typeof assignee !== 'string') {
        problems.push(`internal_lists.${key}.assignee_slack_id must be a string when present`);
      }
      const kinds = /** @type {any} */ (list)?.kinds;
      if (kinds !== undefined) {
        if (!kinds || typeof kinds !== 'object') {
          problems.push(`internal_lists.${key}.kinds must be an object when present`);
        } else {
          for (const [kind, spec] of Object.entries(kinds)) {
            const s = /** @type {any} */ (spec);
            if (typeof s?.tag !== 'string') problems.push(`internal_lists.${key}.kinds.${kind}.tag must be a string`);
            if (s?.task_type !== undefined && typeof s.task_type !== 'string') {
              problems.push(`internal_lists.${key}.kinds.${kind}.task_type must be a string when present`);
            }
          }
        }
      }
    }
  }

  if (data.scaffold_template) {
    if (typeof data.scaffold_template.list_name !== 'string') {
      problems.push('scaffold_template.list_name must be a string');
    }
    if (!Array.isArray(data.scaffold_template.tasks) || data.scaffold_template.tasks.length === 0) {
      problems.push('scaffold_template.tasks must be a non-empty array');
    }
  }

  if (data.clickup?.qa_default_status && data.clickup.qa_statuses) {
    if (!data.clickup.qa_statuses.includes(data.clickup.qa_default_status)) {
      problems.push(`clickup.qa_default_status "${data.clickup.qa_default_status}" is not in clickup.qa_statuses`);
    }
  }

  if (problems.length > 0) {
    throw new Error(`conventions.json is invalid:\n- ${problems.join('\n- ')}`);
  }

  return /** @type {Conventions} */ (data);
}

/**
 * Is this a real calendar date written YYYY-MM-DD?
 * @param {unknown} value
 * @returns {boolean}
 */
function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Everything wrong with a `silence_alerts` block. Channels are IDs only, so what is read and what is
 * posted to can be compared exactly: no channel may be both a client's channel and a place to post.
 * @param {any} sa
 * @param {string[]} validDays
 * @returns {string[]}
 */
function silenceAlertProblems(sa, validDays) {
  /** @type {string[]} */
  const problems = [];
  if (!sa || typeof sa !== 'object' || Array.isArray(sa)) return ['silence_alerts must be an object when present'];

  const isChannel = (/** @type {unknown} */ v) => typeof v === 'string' && /^[CG][A-Z0-9]{8,}$/.test(v);
  const isUser = (/** @type {unknown} */ v) => typeof v === 'string' && /^[UW][A-Z0-9]{8,}$/.test(v);

  for (const field of ['enabled', 'dry_run', 'test_tags']) {
    if (sa[field] !== undefined && typeof sa[field] !== 'boolean') {
      problems.push(`silence_alerts.${field} must be a boolean when present`);
    }
  }
  if (!isChannel(sa.test_channel)) problems.push('silence_alerts.test_channel must be a Slack channel ID');
  if (sa.daily_updates_channel !== undefined && !isChannel(sa.daily_updates_channel)) {
    problems.push('silence_alerts.daily_updates_channel must be a Slack channel ID when present');
  }
  if (sa.timezone !== undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: sa.timezone });
    } catch {
      problems.push(`silence_alerts.timezone is not a valid timezone: "${sa.timezone}"`);
    }
  }
  if (sa.days !== undefined) {
    if (!Array.isArray(sa.days)) problems.push('silence_alerts.days must be an array when present');
    else {
      for (const day of sa.days) {
        if (!validDays.includes(day)) problems.push(`silence_alerts.days contains invalid day "${day}"`);
      }
    }
  }
  if (sa.pause_dates !== undefined) {
    if (!Array.isArray(sa.pause_dates)) problems.push('silence_alerts.pause_dates must be an array when present');
    else {
      // A mistyped holiday would silently not pause anything, so it stops the bot from starting instead.
      for (const date of sa.pause_dates) {
        if (!isCalendarDate(date))
          problems.push(`silence_alerts.pause_dates has an invalid date "${date}" (YYYY-MM-DD)`);
      }
    }
  }
  for (const field of ['start_hour', 'end_hour']) {
    if (sa[field] !== undefined && (!Number.isInteger(sa[field]) || sa[field] < 0 || sa[field] > 23)) {
      problems.push(`silence_alerts.${field} must be a whole number from 0 to 23 when present`);
    }
  }
  if (Number.isInteger(sa.start_hour) && Number.isInteger(sa.end_hour) && sa.start_hour > sa.end_hour) {
    problems.push('silence_alerts.start_hour must not be after end_hour');
  }
  for (const field of ['silence_hours', 'active_days', 'draft_lookback_days']) {
    if (sa[field] !== undefined && !(Number.isFinite(sa[field]) && sa[field] > 0)) {
      problems.push(`silence_alerts.${field} must be a positive number when present`);
    }
  }

  if (!sa.clients || typeof sa.clients !== 'object' || Array.isArray(sa.clients)) {
    problems.push('silence_alerts.clients must be an object of client key → channels and lead designer');
    return problems;
  }
  const known = ['name', 'client_channel', 'internal_channel', 'lead_designer', 'active', 'aliases', 'email_domains'];
  /** @type {Map<string, string>} */
  const domains = new Map();
  for (const [key, entry] of Object.entries(sa.clients)) {
    const at = `silence_alerts.clients.${key}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${at} must be an object`);
      continue;
    }
    const c = /** @type {any} */ (entry);
    if (typeof c.name !== 'string' || !c.name.trim()) problems.push(`${at}.name must be a string`);
    for (const field of ['client_channel', 'internal_channel']) {
      if (!isChannel(c[field])) problems.push(`${at}.${field} must be a Slack channel ID`);
    }
    if (!isUser(c.lead_designer)) problems.push(`${at}.lead_designer must be a Slack user ID`);
    if (typeof c.active !== 'boolean') problems.push(`${at}.active must be true or false`);
    if (
      c.aliases !== undefined &&
      (!Array.isArray(c.aliases) || c.aliases.some((/** @type {any} */ a) => typeof a !== 'string' || !a.trim()))
    ) {
      problems.push(`${at}.aliases must be an array of strings when present`);
    }
    if (c.email_domains !== undefined) {
      if (!Array.isArray(c.email_domains)) problems.push(`${at}.email_domains must be an array when present`);
      else {
        for (const domain of c.email_domains) {
          if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) {
            problems.push(`${at}.email_domains has an invalid domain "${domain}" (lowercase, like "final.ai")`);
          } else if (domains.has(domain)) {
            problems.push(`${at} and ${domains.get(domain)} share the email domain "${domain}"`);
          } else domains.set(domain, key);
        }
      }
    }
    for (const field of Object.keys(c)) {
      if (!known.includes(field)) problems.push(`${at} has an unknown setting "${field}"`);
    }
  }

  if (sa.test_clients !== undefined) {
    if (!Array.isArray(sa.test_clients)) problems.push('silence_alerts.test_clients must be an array when present');
    else {
      for (const key of sa.test_clients) {
        if (!sa.clients[key]) problems.push(`silence_alerts.test_clients has an unknown client "${key}"`);
      }
    }
  }

  const entries = Object.entries(/** @type {Record<string, any>} */ (sa.clients));
  /** @type {Map<string, string>} */
  const clientChannels = new Map();
  for (const [key, c] of entries) {
    if (!isChannel(c?.client_channel)) continue;
    const other = clientChannels.get(c.client_channel);
    if (other) problems.push(`silence_alerts.clients.${key} and ${other} share the same client_channel`);
    clientChannels.set(c.client_channel, key);
  }
  for (const [key, c] of entries) {
    if (clientChannels.has(c?.internal_channel)) {
      problems.push(`silence_alerts.clients.${key}.internal_channel is a client channel; alerts never go there`);
    }
  }
  if (clientChannels.has(sa.test_channel)) {
    problems.push('silence_alerts.test_channel is a client channel; alerts never go there');
  }
  return problems;
}

/**
 * Everything wrong with a `progress_updates` block.
 * @param {any} pu
 * @param {any} sa - `silence_alerts`, which holds the clients and the dry run setting it relies on.
 * @param {string[]} validDays
 * @returns {string[]}
 */
function progressUpdateProblems(pu, sa, validDays) {
  if (!pu || typeof pu !== 'object' || Array.isArray(pu)) return ['progress_updates must be an object when present'];
  /** @type {string[]} */
  const problems = [];
  if (!sa) problems.push('progress_updates needs silence_alerts: its clients, dry_run and pause_dates are used');
  if (pu.enabled !== undefined && typeof pu.enabled !== 'boolean') {
    problems.push('progress_updates.enabled must be a boolean when present');
  }
  if (pu.days !== undefined) {
    if (!Array.isArray(pu.days) || !pu.days.length) problems.push('progress_updates.days must be a non-empty array');
    else {
      for (const day of pu.days) {
        if (!validDays.includes(day)) problems.push(`progress_updates.days contains invalid day "${day}"`);
      }
    }
  }
  for (const [field, max] of /** @type {const} */ ([
    ['hour', 23],
    ['minute', 59],
    ['reminder_hour', 24],
  ])) {
    if (pu[field] !== undefined && (!Number.isInteger(pu[field]) || pu[field] < 0 || pu[field] > max)) {
      problems.push(`progress_updates.${field} must be a whole number from 0 to ${max} when present`);
    }
  }
  if ((pu.reminder_hour ?? 24) <= (pu.hour ?? 21)) {
    problems.push('progress_updates.reminder_hour must be after hour');
  }
  if (pu.lookback_days !== undefined && !(Number.isFinite(pu.lookback_days) && pu.lookback_days >= 7)) {
    problems.push('progress_updates.lookback_days must be at least 7 when present');
  }
  for (const field of ['clients', 'dry_run', 'pause_dates', 'test_channel']) {
    if (pu[field] !== undefined) problems.push(`progress_updates.${field} belongs in silence_alerts, which both use`);
  }
  return problems;
}

/**
 * @param {any} du
 * @param {any} data - The whole config: these run on `silence_alerts`' clients, beside `progress_updates`.
 * @param {string[]} validDays
 * @returns {string[]}
 */
function dailyUpdateProblems(du, data, validDays) {
  if (!du || typeof du !== 'object' || Array.isArray(du)) return ['daily_updates must be an object when present'];
  /** @type {string[]} */
  const problems = [];
  if (!data.silence_alerts) {
    problems.push('daily_updates needs silence_alerts: its clients, dry_run and pause_dates are used');
  }
  if (!data.client_sends) problems.push('daily_updates needs client_sends: it says who may approve them');
  if (du.enabled !== undefined && typeof du.enabled !== 'boolean') {
    problems.push('daily_updates.enabled must be a boolean when present');
  }
  if (du.days !== undefined) {
    if (!Array.isArray(du.days) || !du.days.length) problems.push('daily_updates.days must be a non-empty array');
    else {
      const taken = data.progress_updates?.days || ['tuesday', 'friday'];
      for (const day of du.days) {
        if (!validDays.includes(day)) problems.push(`daily_updates.days contains invalid day "${day}"`);
        else if (taken.includes(day)) problems.push(`daily_updates.days has ${day}, which already has the main update`);
      }
    }
  }
  for (const [field, max] of /** @type {const} */ ([
    ['hour', 23],
    ['minute', 59],
  ])) {
    if (du[field] !== undefined && (!Number.isInteger(du[field]) || du[field] < 0 || du[field] > max)) {
      problems.push(`daily_updates.${field} must be a whole number from 0 to ${max} when present`);
    }
  }
  if (du.lookback_days !== undefined && !(Number.isFinite(du.lookback_days) && du.lookback_days >= 1)) {
    problems.push('daily_updates.lookback_days must be at least 1 when present');
  }
  for (const field of ['clients', 'dry_run', 'pause_dates', 'test_channel']) {
    if (du[field] !== undefined) problems.push(`daily_updates.${field} belongs in silence_alerts, which both use`);
  }
  return problems;
}

/**
 * @param {any} cs
 * @param {any} sa
 * @returns {string[]}
 */
function clientSendProblems(cs, sa) {
  if (!cs || typeof cs !== 'object' || Array.isArray(cs)) return ['client_sends must be an object when present'];
  /** @type {string[]} */
  const problems = [];
  if (!sa) problems.push('client_sends needs silence_alerts: its clients and dry_run are used');
  if (cs.live_clients !== undefined) {
    if (!Array.isArray(cs.live_clients)) problems.push('client_sends.live_clients must be an array when present');
    else {
      // A mistyped client would look live and never get anything.
      for (const key of cs.live_clients) {
        if (!sa?.clients?.[key]) problems.push(`client_sends.live_clients has an unknown client "${key}"`);
      }
    }
  }
  if (
    cs.approvers !== undefined &&
    (!Array.isArray(cs.approvers) || cs.approvers.some((/** @type {any} */ u) => !/^[UW][A-Z0-9]{8,}$/.test(u)))
  ) {
    problems.push('client_sends.approvers must be an array of Slack user IDs when present');
  }
  for (const [field, max] of /** @type {const} */ ([
    ['reminder_hour', 24],
    ['expires_hour', 23],
  ])) {
    if (cs[field] !== undefined && (!Number.isInteger(cs[field]) || cs[field] < 0 || cs[field] > max)) {
      problems.push(`client_sends.${field} must be a whole number from 0 to ${max} when present`);
    }
  }
  return problems;
}

/**
 * Everything wrong with a `call_recaps` block.
 * @param {any} cr
 * @param {any} data - The whole config: the clients and both notes channels are set elsewhere in it.
 * @returns {string[]}
 */
function callRecapProblems(cr, data) {
  if (!cr || typeof cr !== 'object' || Array.isArray(cr)) return ['call_recaps must be an object when present'];
  /** @type {string[]} */
  const problems = [];
  if (!data.silence_alerts) problems.push('call_recaps needs silence_alerts: its clients and dry_run are used');
  if (!data.meeting_transcripts?.channel_id && !data.tldv_sales_threads?.tldv_channel_id) {
    problems.push('call_recaps needs meeting_transcripts.channel_id or tldv_sales_threads.tldv_channel_id');
  }
  if (cr.enabled !== undefined && typeof cr.enabled !== 'boolean') {
    problems.push('call_recaps.enabled must be a boolean when present');
  }
  for (const [field, max] of /** @type {const} */ ([
    ['wait_minutes', 120],
    ['late_hours', 72],
  ])) {
    if (cr[field] !== undefined && !(Number.isFinite(cr[field]) && cr[field] >= 0 && cr[field] <= max)) {
      problems.push(`call_recaps.${field} must be a number from 0 to ${max} when present`);
    }
  }
  if (
    cr.also_tag !== undefined &&
    (!Array.isArray(cr.also_tag) || cr.also_tag.some((/** @type {any} */ u) => !/^[UW][A-Z0-9]{8,}$/.test(u)))
  ) {
    problems.push('call_recaps.also_tag must be an array of Slack user IDs when present');
  }
  if (
    cr.sales_title_words !== undefined &&
    (!Array.isArray(cr.sales_title_words) ||
      cr.sales_title_words.some((/** @type {any} */ w) => typeof w !== 'string' || !w.trim()))
  ) {
    problems.push('call_recaps.sales_title_words must be an array of strings when present');
  }
  for (const field of ['clients', 'dry_run', 'test_channel']) {
    if (cr[field] !== undefined) problems.push(`call_recaps.${field} belongs in silence_alerts, which both use`);
  }
  return problems;
}

/**
 * Everything wrong with an `onboarding` block.
 * @param {any} ob
 * @param {any} data - The whole config: the test channel is set in `silence_alerts`.
 * @returns {string[]}
 */
function onboardingProblems(ob, data) {
  if (!ob || typeof ob !== 'object' || Array.isArray(ob)) return ['onboarding must be an object when present'];
  /** @type {string[]} */
  const problems = [];
  for (const field of ['enabled', 'dry_run', 'create_dashboard']) {
    if (ob[field] !== undefined && typeof ob[field] !== 'boolean') {
      problems.push(`onboarding.${field} must be a boolean when present`);
    }
  }
  if (!/^[CG][A-Z0-9]{8,}$/.test(ob.channel || '')) problems.push('onboarding.channel must be a Slack channel ID');
  if (ob.dry_run !== false && !data.silence_alerts?.test_channel) {
    problems.push('onboarding needs silence_alerts.test_channel while dry_run is on');
  }
  const isUser = (/** @type {any} */ u) => /^[UW][A-Z0-9]{8,}$/.test(u);
  for (const field of ['approvers', 'team']) {
    if (!Array.isArray(ob[field]) || !ob[field].length || !ob[field].every(isUser)) {
      problems.push(`onboarding.${field} must be a non-empty array of Slack user IDs`);
    }
  }
  for (const field of ['welcome_sender', 'dashboard_owner']) {
    if (ob[field] !== undefined && !isUser(ob[field])) {
      problems.push(`onboarding.${field} must be a Slack user ID when present`);
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ob.payments_since || '') || Number.isNaN(Date.parse(ob.payments_since))) {
    problems.push('onboarding.payments_since must be a date like 2026-12-24');
  }
  if (ob.check_minutes !== undefined && !(Number.isInteger(ob.check_minutes) && ob.check_minutes >= 5)) {
    problems.push('onboarding.check_minutes must be a whole number of at least 5 when present');
  }
  return problems;
}

/**
 * Load conventions from disk (cached after first load — single source of truth, loaded at startup).
 * CONVENTIONS_PATH overrides the default file (tests point this at a fixture).
 * @param {{ path?: URL | string, force?: boolean }} [options]
 * @returns {Conventions}
 */
export function loadConventions(options = {}) {
  if (cached && !options.force && !options.path) return cached;
  const raw = readFileSync(options.path || process.env.CONVENTIONS_PATH || DEFAULT_PATH, 'utf8');
  const parsed = validateConventions(JSON.parse(raw));
  if (!options.path) cached = parsed;
  return parsed;
}

/** Reset the cache (config writes and tests). @returns {void} */
export function resetConventionsCache() {
  cached = null;
}

const GUIDELINES_TEMPLATE_PATH = new URL('./engagement-guidelines-template.md', import.meta.url);

/** @type {string | null} */
let guidelinesTemplateCache = null;

/**
 * Load the house engagement-guidelines template — the versioned structure the
 * agent fills when drafting guidelines v1 from a project scope. House terms
 * (revision rounds, care window, boilerplate sections) live HERE, in git, so
 * changing them is a config edit, never a prompt edit. `[TBD: …]` slots mark
 * what a scope must supply; the model may never fill one with a guess.
 * @param {{ path?: URL | string, force?: boolean }} [options]
 * @returns {string}
 */
export function loadGuidelinesTemplate(options = {}) {
  if (guidelinesTemplateCache && !options.force && !options.path) return guidelinesTemplateCache;
  const path = options.path || process.env.GUIDELINES_TEMPLATE_PATH || GUIDELINES_TEMPLATE_PATH;
  const text = readFileSync(path, 'utf8');
  /** @type {string[]} */
  const problems = [];
  if (!text.includes('{Client}')) problems.push('missing the {Client} token');
  const sections = (text.match(/^## \d+\./gm) || []).length;
  if (sections < 10) problems.push(`expected 10 numbered "## N." sections, found ${sections}`);
  if (!text.includes('[TBD:')) problems.push('missing [TBD: …] placeholder slots');
  if (problems.length > 0) {
    throw new Error(`engagement-guidelines-template.md is invalid:\n- ${problems.join('\n- ')}`);
  }
  if (!options.path) guidelinesTemplateCache = text;
  return text;
}

/** Reset the template cache (tests). @returns {void} */
export function resetGuidelinesTemplateCache() {
  guidelinesTemplateCache = null;
}

/**
 * Add a client to conventions.json (the deterministic write behind an
 * approved client registration) and reload the cache so the running bot
 * picks it up without a restart.
 * @param {string} clientKey
 * @param {ClientConfig} entry
 * @param {{ path?: URL | string }} [options]
 * @returns {Conventions}
 */
export function addClientToConventions(clientKey, entry, options = {}) {
  const path = options.path || process.env.CONVENTIONS_PATH || DEFAULT_PATH;
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (data.clients?.[clientKey]) {
    throw new Error(`Client "${clientKey}" already exists in conventions.json.`);
  }
  data.clients[clientKey] = entry;
  const validated = validateConventions(data);
  writeFileSync(path, `${JSON.stringify(validated, null, 2)}\n`);
  resetConventionsCache();
  // Drop memoized lookups too — a newly registered client's overrides must take
  // effect immediately, not after the resolver TTL expires.
  resetResolverCache();
  return loadConventions();
}

/**
 * Config-only channel→client lookup. Ignores unfilled placeholder IDs
 * (`C_TODO_ACME`), which would otherwise "match" nothing while looking like a
 * real mapping. Callers that need live resolution by channel NAME should use
 * `resolveChannelContext` from ./resolver.js instead.
 * @param {Conventions} conventions
 * @param {string} channelId
 * @returns {{ key: string, client: ClientConfig } | null}
 */
export function findClientByChannel(conventions, channelId) {
  if (!channelId) return null;
  for (const [key, client] of Object.entries(conventions.clients)) {
    if (!isPlaceholderId(client.channel_id) && client.channel_id === channelId) return { key, client };
  }
  return null;
}

/**
 * @param {Conventions} conventions
 * @param {string} channelId
 * @returns {boolean}
 */
export function isClientChannel(conventions, channelId) {
  return findClientByChannel(conventions, channelId) !== null;
}

/**
 * Config-only view of "may converse here": any channel that is not a CONFIGURED
 * client channel.
 *
 * NOT THE GUARD. It answers `true` for channels config has never heard of,
 * which is exactly how a client channel with an unfilled `channel_id` came to
 * be treated as a normal internal channel. Listeners must use
 * `canBotPostInChannel` from ./resolver.js, which decides by channel name and
 * fails closed on an unidentifiable channel.
 * @param {Conventions} conventions
 * @param {string} channelId
 * @returns {boolean}
 */
export function isConversationChannel(conventions, channelId) {
  if (!channelId) return false;
  return !isClientChannel(conventions, channelId);
}

/**
 * @param {Conventions} conventions
 * @param {string} slackUserId
 * @returns {boolean}
 */
export function isLead(conventions, slackUserId) {
  return conventions.users[slackUserId]?.role === 'lead';
}

/**
 * @param {Conventions} conventions
 * @param {string} slackUserId
 * @returns {number | null}
 */
export function getClickUpUserId(conventions, slackUserId) {
  return conventions.users[slackUserId]?.clickup_user_id ?? null;
}

/**
 * Resolve a ClickUp numeric priority from a priority name, falling back to the default.
 * @param {Conventions} conventions
 * @param {string | undefined} priorityName
 * @returns {number}
 */
export function resolvePriority(conventions, priorityName) {
  const { priorities, default_priority } = conventions.clickup;
  return priorities[priorityName || default_priority] ?? priorities[default_priority];
}

/**
 * True when a priority name is defined in conventions. An empty/undefined name
 * is valid — callers fall back to default_priority for the omitted case.
 * @param {Conventions} conventions
 * @param {string | undefined} priorityName
 * @returns {boolean}
 */
export function isKnownPriority(conventions, priorityName) {
  if (!priorityName) return true;
  return priorityName in conventions.clickup.priorities;
}

/**
 * All known status names (project + QA pipelines). A task update may target a
 * client list or a QA list, so both sets are valid.
 * @param {Conventions} conventions
 * @returns {string[]}
 */
export function knownStatuses(conventions) {
  return [...conventions.clickup.statuses, ...(conventions.clickup.qa_statuses || [])];
}

/**
 * Resolve a status name to its canonical config casing (case-insensitive),
 * across both pipelines. Returns null when the status is unknown — so callers
 * can reject it before the card instead of failing the write after approval.
 * @param {Conventions} conventions
 * @param {string | undefined} statusName
 * @returns {string | null}
 */
export function resolveStatus(conventions, statusName) {
  if (!statusName) return null;
  return knownStatuses(conventions).find((s) => s.toLowerCase() === statusName.toLowerCase()) ?? null;
}

/**
 * Format a task name per the naming convention.
 * @param {Conventions} conventions
 * @param {string} clientKey
 * @param {string} title
 * @returns {string}
 */
export function formatTaskName(conventions, clientKey, title) {
  const display = conventions.clients[clientKey]?.display_name || clientKey;
  return conventions.clickup.task_name_format.replace('{client}', display).replace('{title}', title);
}

/**
 * Compact conventions summary for the system prompt. Client list/channel IDs
 * stay out (the executor resolves them); team ClickUp IDs are included so the
 * agent can filter ClickUp MCP reads per person.
 * @param {Conventions} conventions
 * @returns {string}
 */
export function conventionsSummary(conventions) {
  const clients = Object.entries(conventions.clients)
    .map(([key, c]) => `${key} (${c.display_name})`)
    .join(', ');
  const team = Object.entries(conventions.users)
    .map(([slackId, u]) => `${u.name} (${u.role}, Slack ${slackId}, ClickUp ${u.clickup_user_id})`)
    .join('; ');
  const lines = [
    `Clients (use these keys): ${clients}`,
    `Priorities: ${Object.keys(conventions.clickup.priorities).join(', ')} (default ${conventions.clickup.default_priority})`,
    `Task naming: ${conventions.clickup.task_name_format}`,
    `Project statuses: ${conventions.clickup.statuses.join(', ')}`,
    `Team: ${team}`,
    `Voice for client updates: ${conventions.agency.voice}`,
  ];
  if (conventions.clickup.qa_statuses) {
    lines.push(`QA list statuses: ${conventions.clickup.qa_statuses.join(', ')}`);
  }
  if (conventions.scaffold_template) {
    lines.push(
      `Standard project scaffold — client folders are duplicated from the demo template, so the engagement list (e.g. "${conventions.scaffold_template.list_name}") and QA list already exist, possibly with starter tasks. Scaffolding ADDS milestone tasks to the existing engagement list; read its current tasks first and only propose missing milestones. Milestone order: ${conventions.scaffold_template.tasks.join(' → ')}. Adapt names/dates to the engagement doc; drop brand tasks for web-only engagements.`,
    );
  }
  if (conventions.clickup.project_stage_field) {
    lines.push(
      `Scaffold task stages (set stage per task; it drives the board grouping): ${Object.keys(conventions.clickup.project_stage_field.options).join(', ')}. Task priorities on scaffolds are set by code from due dates (closest urgent, second high, rest low) — do not set them yourself.`,
    );
  }
  if (conventions.internal_lists?.automation_ideas) {
    lines.push(
      'Automation ideas: anyone on the team can float a process-automation idea — use propose_automation_idea ' +
        'to log it in the internal Automation Ideas list. Not client work; no lead gate.',
    );
  }
  return lines.join('\n');
}
