import { createHash } from 'node:crypto';

import { WebClient } from '@slack/web-api';

import { classifyChannelName } from '../config/resolver.js';
import {
  assertPostTarget,
  createPeople,
  DAY_MS,
  findOwnPosts,
  realMessagesSince,
  SENT_EVENT,
  silenceSettings,
  updateTeamPost,
  whoAmI,
} from '../schedules/draft-pipeline.js';
import { approversFor, draftBlocks, gapsIn, isLive, loadDraft, sendSettings } from './draft-record.js';

/**
 * THE ONLY CODE THAT POSTS IN A CLIENT CHANNEL. Nothing else in this app may. It has two ways in: `sendApprovedDraft`
 * for updates and recaps, and `sendWelcome`, at the end, for the first message a new client gets.
 *
 * `sendApprovedDraft` is called when someone taps Approve on a daily update or a call recap. It trusts nothing
 * it is told except who tapped and on which message: the text, the client and the state of the draft are read
 * again from Slack, and every condition below is checked here, whatever the caller already checked.
 *
 *  - The tapped message is the bot's own draft, the latest version, still waiting, and not expired.
 *  - The person may approve this kind of draft for this client.
 *  - Nothing in the text is left to fill in, and nothing in it pings anyone.
 *  - The channel is the one config lists for that client, and the client is live. A draft in the test channel
 *    is only ever posted in the test channel.
 *  - Nobody wrote in the client channel since this version was posted. Otherwise it is held.
 *  - It was not sent before. The sent message carries the draft's id, which is looked for first; then a
 *    reaction on the draft is the lock, because Slack accepts it only once, whichever process asks.
 *
 * A send whose outcome is unknown is never repeated here: `sweepDrafts` finds out later what became of it.
 */

/** Put on the draft, in the team channel, by the one process that sends it. */
export const LOCK_REACTION = 'outbox_tray';
/** Slack may have posted the message before it answered with one of these. */
export const UNSURE_ERRORS = new Set(['fatal_error', 'internal_error', 'service_unavailable', 'request_timeout']);
const PINGS = /<[@!]|(?:^|\s)@(?:here|channel|everyone)\b/i;

/** Drafts this process is sending right now. @type {Set<string>} */
const inFlight = new Set();

/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('../schedules/draft-pipeline.js').Logger} Logger */
/** @typedef {import('./draft-record.js').DraftThread} DraftThread */

/**
 * `sent`: the client has it. `held`: someone wrote in the client channel first. `refused`: a check said no, and
 * `reason` is for the person who tapped. `failed`: Slack said no, so nothing was sent. `unknown`: Slack did not say.
 * @typedef {{ status: 'sent', ts: string, targetId: string }
 *   | { status: 'held', messages: any[] }
 *   | { status: 'refused' | 'failed' | 'unknown', reason: string }} SendResult
 */

/**
 * What marks the client's message as this draft's. The client's side could read it, so it says nothing.
 * @param {string} channelId
 * @param {string} rootTs
 */
export const draftId = (channelId, rootTs) =>
  createHash('sha256').update(`${channelId}:${rootTs}`).digest('hex').slice(0, 24);

/**
 * Where an approved draft goes: the client's own channel, or for a draft in the test channel, the test channel.
 * Throws unless every check passes.
 * @param {{ client: WebClient, conventions: Conventions, channelId: string, key: string }} args - `channelId`: where the draft is.
 * @returns {Promise<string>}
 */
export async function sendTarget({ client, conventions, channelId, key }) {
  const settings = silenceSettings(conventions);
  const sends = sendSettings(conventions);
  const cfg = settings.clients[key];
  const refuse = (/** @type {string} */ why) => new Error(`Refusing to send ${key}'s draft: ${why}`);
  if (!cfg?.active) throw refuse('it is not an active client');
  if (channelId === settings.testChannel) {
    await assertPostTarget({ client, conventions, settings, channelId });
    return channelId;
  }
  if (channelId !== cfg.internal_channel) throw refuse('the draft is not in its internal channel');
  if (!isLive(key, { settings, sends })) throw refuse('it is not a live client');

  const target = cfg.client_channel;
  const owners = Object.values(settings.clients).filter((c) => c.client_channel === target);
  if (owners.length !== 1 || target === settings.testChannel) throw refuse('its channel is not its alone');
  const info = /** @type {any} */ ((await client.conversations.info({ channel: target })).channel);
  if (classifyChannelName(info?.name).kind !== 'client-external') {
    throw refuse(`#${info?.name || target} is not a client channel`);
  }
  if (!info.is_member || info.is_archived) throw refuse(`the bot can't post in #${info.name}`);
  return target;
}

/**
 * The message a draft became, or null when it was never sent.
 * @param {{ client: WebClient, targetId: string, channelId: string, rootTs: string }} args
 * @returns {Promise<string | null>} Its ts.
 */
export async function findSent({ client, targetId, channelId, rootTs }) {
  const id = draftId(channelId, rootTs);
  const found = await findOwnPosts({
    client,
    channelId: targetId,
    oldestTs: rootTs,
    eventType: SENT_EVENT,
    match: (payload) => payload.draft === id,
  });
  return found[0]?.ts || null;
}

/**
 * Slack's client retries a request that got no answer, which could post a message twice. This one never does.
 * @param {WebClient} client
 * @returns {WebClient}
 */
export function withoutRetries(client) {
  return client.token
    ? new WebClient(client.token, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 30_000 })
    : client;
}

/** Why a draft that is not waiting cannot be sent. */
const NOT_WAITING = {
  asking: "There's no draft here yet. Reply with one line first.",
  replaced: "There's a newer version below. Use the buttons on that one.",
  sending: 'This is already being sent.',
  sent: 'This was already sent.',
  rejected: 'This was rejected, so I won’t send it.',
  expired: 'This draft expired, so I won’t send it.',
};

/**
 * Send one approved draft to its client. See the top of this file.
 * @param {{ client: WebClient, conventions: Conventions, channelId: string, rootTs: string, messageTs: string, userId: string, logger?: Logger, now?: () => number, sender?: WebClient }} args - `channelId`, `messageTs`, `rootTs`: the message that was tapped, and its thread. `userId`: who tapped.
 * @returns {Promise<SendResult>}
 */
export async function sendApprovedDraft({
  client,
  conventions,
  channelId,
  rootTs,
  messageTs,
  userId,
  logger = console,
  now = Date.now,
  sender = withoutRetries(client),
}) {
  /** @param {string} reason @returns {SendResult} */
  const refused = (reason) => ({ status: 'refused', reason });
  const settings = silenceSettings(conventions);
  const sends = sendSettings(conventions);
  const { teamId, botUserId } = await whoAmI(client);
  const load = () => loadDraft({ client, channelId, rootTs, botUserId });

  /** @param {DraftThread | null} draft @returns {string} Why it cannot be sent, or ''. */
  const objection = (draft) => {
    const tapped = draft?.versions.find((v) => v.ts === messageTs);
    if (!draft || !tapped) return "I can't find that draft any more.";
    const { fields } = tapped;
    const cfg = settings.clients[fields.client];
    if (!cfg) return "This client isn't on my list any more.";
    const isTest = channelId === settings.testChannel;
    const allowed = approversFor({ feature: fields.feature, cfg, sends, isTest });
    if (!allowed.includes(userId)) {
      const others = allowed.slice(1).map((id) => conventions.users?.[id]?.name?.split(' ')[0] || 'another approver');
      return `Only ${['the lead designer', ...others].join(', ').replace(/, ([^,]*)$/, ' or $1')} can approve this.`;
    }
    if (draft.versions.some((v) => v.fields.by_hand)) {
      return "I don't send this one. Copy the text and send it to the client yourself.";
    }
    if (tapped !== draft.latest) return NOT_WAITING.replaced;
    if (fields.status !== 'waiting') return NOT_WAITING[fields.status] || 'This draft is closed.';
    if (now() >= fields.expires_at) return NOT_WAITING.expired;
    const gaps = gapsIn(fields.text);
    if (gaps.length) return `It still needs ${gaps.join(' and ')}. Reply in the thread with what goes there.`;
    if (!fields.text.trim() || PINGS.test(fields.text)) return "This text can't be sent. Reply with a change first.";
    return '';
  };

  let draft = await load();
  let why = objection(draft);
  if (why || !draft) return refused(why);
  const { client: key, text } = draft.latest.fields;
  const cfg = settings.clients[key];
  /** @type {string} */
  let targetId;
  try {
    targetId = await sendTarget({ client, conventions, channelId, key });
  } catch (e) {
    return refused(/** @type {Error} */ (e).message);
  }

  const id = draftId(channelId, rootTs);
  if (inFlight.has(id)) return refused(NOT_WAITING.sending);
  inFlight.add(id);
  try {
    if (await findSent({ client, targetId, channelId, rootTs })) return refused(NOT_WAITING.sent);

    const newer = await realMessagesSince({
      client,
      channelId: cfg.client_channel,
      sinceMs: Number(messageTs) * 1000,
      people: createPeople({ client, conventions, teamId, botUserId }),
    });
    if (newer.length) return { status: 'held', messages: newer };

    try {
      await client.reactions.add({ channel: channelId, timestamp: messageTs, name: LOCK_REACTION });
    } catch (e) {
      if (/** @type {any} */ (e).data?.error === 'already_reacted') return refused(NOT_WAITING.sending);
      throw e;
    }
    // The lock is ours. Whoever had it before may have finished, or the draft may have changed, since the first look.
    draft = await load();
    why = objection(draft);
    if (why || !draft || draft.latest.fields.text !== text) return refused(why || NOT_WAITING.replaced);
    if (await findSent({ client, targetId, channelId, rootTs })) return refused(NOT_WAITING.sent);

    const approvedAt = new Date(now()).toISOString();
    await updateTeamPost({
      client,
      conventions,
      settings,
      channelId,
      ts: messageTs,
      text: 'Sending…',
      blocks: draftBlocks({ intro: 'Sending…', text }),
      eventType: draft.latest.eventType,
      payload: { ...draft.latest.payload, status: 'sending', approved_by: userId, approved_at: approvedAt },
    });

    try {
      const res = await sender.chat.postMessage({
        channel: targetId,
        text,
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
        metadata: { event_type: SENT_EVENT, event_payload: { draft: id } },
      });
      logger.info(
        `Client send: ${JSON.stringify({ client: key, channel: targetId, ts: res.ts, approved_by: userId, at: approvedAt, text })}`,
      );
      return { status: 'sent', ts: /** @type {string} */ (res.ts), targetId };
    } catch (e) {
      const error = /** @type {any} */ (e);
      const said = error.data?.error || (error.code === 'slack_webapi_rate_limited_error' ? 'ratelimited' : '');
      logger.error(`Client send for ${key} failed (approved by ${userId} at ${approvedAt}): ${error.message}`);
      return said && !UNSURE_ERRORS.has(said)
        ? { status: 'failed', reason: said }
        : { status: 'unknown', reason: error.message };
    }
  } finally {
    inFlight.delete(id);
  }
}

/**
 * Post a new client's welcome message in the channel that was made for them. Only `approveOnboarding` calls this, for
 * a card an approver just approved, with the text that was on it.
 *
 * It is posted once: the message carries the card's id, which is looked for first, and again when Slack doesn't say
 * whether it was posted.
 * @param {{ client: WebClient, sender: WebClient, card: { channelId: string, ts: string }, targetId: string, name: string, text: string, logger?: Logger }} args - `name`: what the client's channel must be called.
 * @returns {Promise<SendResult>}
 */
export async function sendWelcome({ client, sender, card, targetId, name, text, logger = console }) {
  /** @param {string} reason @returns {SendResult} */
  const refused = (reason) => ({ status: 'refused', reason });
  const info = /** @type {any} */ ((await client.conversations.info({ channel: targetId })).channel);
  if (info?.name !== name || classifyChannelName(info.name).kind !== 'client-external') {
    return refused(`#${info?.name || targetId} isn’t the client’s channel, so I posted nothing`);
  }
  if (!text.trim() || PINGS.test(text) || gapsIn(text).length) return refused('the text can’t be sent as it is');

  const find = () => findSent({ client, targetId, channelId: card.channelId, rootTs: card.ts });
  const before = await find();
  if (before) return { status: 'sent', ts: before, targetId };
  try {
    const res = await sender.chat.postMessage({
      channel: targetId,
      text,
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
      metadata: { event_type: SENT_EVENT, event_payload: { draft: draftId(card.channelId, card.ts) } },
    });
    logger.info(`Welcome sent: ${JSON.stringify({ channel: targetId, ts: res.ts, text })}`);
    return { status: 'sent', ts: /** @type {string} */ (res.ts), targetId };
  } catch (e) {
    const error = /** @type {any} */ (e);
    const said = error.data?.error || (error.code === 'slack_webapi_rate_limited_error' ? 'ratelimited' : '');
    if (said && !UNSURE_ERRORS.has(said)) return { status: 'failed', reason: said };
    const after = await find().catch(() => null);
    return after ? { status: 'sent', ts: after, targetId } : { status: 'unknown', reason: error.message };
  }
}

/** How long after its first version a draft can still matter. */
export const DRAFT_LIFE_MS = 4 * DAY_MS;
