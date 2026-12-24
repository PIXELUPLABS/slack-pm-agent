import { fetchThreadReplies } from '../agent/tools/slack-read.js';
import {
  DAILY_EVENT,
  DAY_MS,
  DRAFT_EVENT,
  dayStart,
  NIGHT_MS,
  RECAP_EVENT,
  SILENCE_EVENT,
  UPDATE_EVENT,
} from '../schedules/draft-pipeline.js';

/**
 * A client draft waiting for approval, as it is kept in Slack: a daily update or a call recap.
 *
 * The first version is a message of its own in the team channel, and every change is a new version in its
 * thread. Each version carries its exact text and where it stands as hidden metadata. That is the only
 * record, so a restart or a redeploy loses nothing: whatever happens next is decided from the thread as Slack
 * shows it at that moment.
 */

/** Sections hold 3,000 characters; a little room is left for Slack's own escaping. */
export const MAX_TEXT_CHARS = 2900;
/** A reminder this soon after the draft would only be noise. */
const MIN_REMINDER_MS = 60 * 60 * 1000;

/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('../config/index.js').SilenceClientConfig} SilenceClientConfig */
/** @typedef {import('../schedules/draft-pipeline.js').SilenceSettings} SilenceSettings */

/**
 * `asking`: no text yet, the designer was asked for a line. `sending`: approved, and being posted right now.
 * @typedef {'asking' | 'waiting' | 'replaced' | 'sending' | 'sent' | 'rejected' | 'expired'} DraftStatus
 *
 * @typedef {Object} DraftFields
 * @property {'daily' | 'recap'} feature
 * @property {string} client - Key in silence_alerts.clients.
 * @property {string} date - The working day it belongs to.
 * @property {number} version
 * @property {DraftStatus} status
 * @property {string} text - Exactly what the client gets.
 * @property {number} remind_at
 * @property {number} expires_at
 * @property {string} seen - The newest reply this version already takes into account.
 * @property {boolean} [open] - On the first message only: false once nothing more will happen.
 * @property {boolean} [by_hand] - The designer sends this one, so it never gets an Approve button: a Tuesday, Friday or silence draft written from their own line.
 * @property {string} [approved_by]
 * @property {string} [sent_ts] - On the first message only: the message the client got.
 *
 * @typedef {{ ts: string, eventType: string, fields: DraftFields, payload: Record<string, any> }} DraftVersion
 *
 * @typedef {Object} DraftThread
 * @property {string} channelId
 * @property {string} rootTs
 * @property {DraftVersion} root
 * @property {DraftVersion} latest
 * @property {DraftVersion[]} versions
 * @property {string} seen - The newest reply any of the bot's posts already dealt with.
 * @property {any[]} messages - The whole thread, oldest first.
 */

// ---- Settings -------------------------------------------------------------------------------------

/**
 * Settings with defaults filled in. Nobody is live unless listed.
 * @param {Conventions} conventions
 */
export function sendSettings(conventions) {
  const cfg = conventions.client_sends || {};
  return {
    liveClients: new Set(cfg.live_clients || []),
    approvers: cfg.approvers || [],
    reminder: cfg.reminder !== false,
    reminderHour: cfg.reminder_hour ?? 24,
    expiresHour: cfg.expires_hour ?? 12,
  };
}

/** @typedef {ReturnType<typeof sendSettings>} SendSettings */

/**
 * Does this client really get what is approved? Only with dry run off and the client on the live list.
 * @param {string} key
 * @param {{ settings: SilenceSettings, sends: SendSettings }} args
 * @returns {boolean}
 */
export function isLive(key, { settings, sends }) {
  return !settings.dryRun && sends.liveClients.has(key) && settings.clients[key]?.active === true;
}

/**
 * Who can approve or change a draft. A recap is the lead designer's alone; in the test channel, where nothing
 * reaches a client, the other approvers can try it too.
 * @param {{ feature: DraftFields['feature'], cfg: SilenceClientConfig, sends: SendSettings, isTest: boolean }} args
 * @returns {string[]}
 */
export function approversFor({ feature, cfg, sends, isTest }) {
  return [...new Set([cfg.lead_designer, ...(feature === 'daily' || isTest ? sends.approvers : [])])];
}

/**
 * When a draft made now is reminded about and when it expires. One made after midnight belongs to the day
 * before, like everything the team does then.
 * @param {number} nowMs
 * @param {{ settings: SilenceSettings, sends: SendSettings }} args
 * @returns {{ remind_at: number, expires_at: number }}
 */
export function deadlines(nowMs, { settings, sends }) {
  const day = dayStart(nowMs - NIGHT_MS, settings.timezone);
  let expires = day + DAY_MS + sends.expiresHour * 3_600_000;
  // Only a very early expiry hour can leave no time at all.
  while (expires <= nowMs + MIN_REMINDER_MS) expires += DAY_MS;
  return { remind_at: Math.max(day + sends.reminderHour * 3_600_000, nowMs + MIN_REMINDER_MS), expires_at: expires };
}

/** Everything in a text the designer still has to fill in, like "[add date]". @param {string} text */
export { gapsIn } from '../agent/draft-rules.js';

// ---- Reading a thread back ------------------------------------------------------------------------

/**
 * The draft fields of one of the bot's own posts, or null for anything else.
 * @param {any} m
 * @param {string} botUserId
 * @returns {DraftVersion | null}
 */
function versionOf(m, botUserId) {
  const eventType = m?.metadata?.event_type;
  const payload = m?.metadata?.event_payload;
  if (m?.user !== botUserId || ![DAILY_EVENT, RECAP_EVENT, DRAFT_EVENT].includes(eventType)) return null;
  if (!payload?.status || !payload.client || !['daily', 'recap'].includes(payload.feature)) return null;
  const fields = {
    ...payload,
    version: Number(payload.version) || 0,
    text: String(payload.text || ''),
    remind_at: Number(payload.remind_at) || 0,
    expires_at: Number(payload.expires_at) || 0,
    seen: String(payload.seen || ''),
  };
  return { ts: m.ts, eventType, payload, fields: /** @type {DraftFields} */ (fields) };
}

/**
 * A draft and its whole thread, read from Slack now. Null when this thread is not a draft's.
 * @param {{ client: WebClient, channelId: string, rootTs: string, botUserId: string }} args
 * @returns {Promise<DraftThread | null>}
 */
export async function loadDraft({ client, channelId, rootTs, botUserId }) {
  const reader = /** @type {any} */ ({
    conversations: {
      replies: (/** @type {any} */ args) => client.conversations.replies({ ...args, include_all_metadata: true }),
    },
  });
  const messages = await fetchThreadReplies(reader, channelId, rootTs);
  const root = versionOf(
    messages.find((m) => m.ts === rootTs),
    botUserId,
  );
  if (!root) return null;
  const versions = messages
    .map((m) => versionOf(m, botUserId))
    .filter((v) => v !== null)
    .sort((a, b) => a.fields.version - b.fields.version || Number(a.ts) - Number(b.ts));
  const seen = messages
    .filter((m) => m.user === botUserId)
    .map((m) => String(m.metadata?.event_payload?.seen || ''))
    .reduce((a, b) => (Number(b) > Number(a || 0) ? b : a), '');
  return { channelId, rootTs, root, latest: versions[versions.length - 1], versions, seen, messages };
}

/**
 * A draft the designer sends by hand, or the note above it (`approvals/hand-sent.js`).
 * @param {any} m
 * @returns {boolean}
 */
export function isHandSent(m) {
  const { event_type: type, event_payload: payload } = m?.metadata || {};
  return [UPDATE_EVENT, SILENCE_EVENT].includes(type) && (payload?.kind === 'draft' || payload?.has_draft === true);
}

/**
 * Is this thread a draft's? One cheap read, for listeners that must stay out of it.
 * @param {{ client: WebClient, channelId: string, rootTs: string }} args
 * @returns {Promise<boolean>}
 */
export async function isDraftThread({ client, channelId, rootTs }) {
  const res = await client.conversations.replies({
    channel: channelId,
    ts: rootTs,
    limit: 1,
    include_all_metadata: true,
  });
  const root = /** @type {any} */ (res.messages || []).find((/** @type {any} */ m) => m.ts === rootTs);
  return versionOf(root, root?.user) !== null || isHandSent(root);
}

// ---- What it looks like ---------------------------------------------------------------------------

/**
 * One version as a message: a line on top, the client's text on its own, and the buttons while it waits.
 * @param {{ intro: string, text?: string, notes?: string[], buttons?: { approve: boolean } | null }} args
 * @returns {any[]}
 */
export function draftBlocks({ intro, text = '', notes = [], buttons = null }) {
  const section = (/** @type {string} */ s) => ({ type: 'section', expand: true, text: { type: 'mrkdwn', text: s } });
  return [
    section(intro),
    ...(text ? [{ type: 'divider' }, section(text), { type: 'divider' }] : []),
    ...(notes.length ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: notes.join('\n') }] }] : []),
    ...(buttons
      ? [
          {
            type: 'actions',
            elements: [
              ...(buttons.approve
                ? [
                    {
                      type: 'button',
                      action_id: 'draft_approve',
                      style: 'primary',
                      text: { type: 'plain_text', text: 'Approve and send' },
                    },
                  ]
                : []),
              { type: 'button', action_id: 'draft_edit', text: { type: 'plain_text', text: 'Edit' } },
              { type: 'button', action_id: 'draft_reject', text: { type: 'plain_text', text: 'Reject' } },
            ],
          },
        ]
      : []),
  ];
}
