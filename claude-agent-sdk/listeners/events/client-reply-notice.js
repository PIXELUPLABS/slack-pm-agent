import { escapeMrkdwn } from '../../approvals/card-builder.js';
import { isLive, sendSettings } from '../../approvals/draft-record.js';
import { openDrafts } from '../../approvals/draft-thread.js';
import { loadConventions } from '../../config/index.js';
import {
  addressees,
  DRAFT_EVENT,
  findOwnPosts,
  plainNames,
  postToTeam,
  silenceSettings,
} from '../../schedules/draft-pipeline.js';

/**
 * A client replied to one of the bot's messages, or tagged it. The bot never answers a client: it posts a link in
 * the internal channel and tags the designer, who does.
 */

/** Several messages in a row are one thing to look at. */
const QUIET_MS = 10 * 60 * 1000;

/** Slack may deliver an event twice at once. @type {Set<string>} */
const handling = new Set();

/**
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackEventMiddlewareArgs<'message'>} args
 * @returns {Promise<void>}
 */
export async function handleClientReplyNotice({ client, context, event, logger }) {
  const e = /** @type {any} */ (event);
  if (!e.user || e.bot_id || (e.subtype && !['file_share', 'thread_broadcast'].includes(e.subtype))) return;
  const conventions = loadConventions();
  const settings = silenceSettings(conventions);
  const [key, cfg] = Object.entries(settings.clients).find(([, c]) => c.client_channel === e.channel && c.active) || [];
  if (!key || !cfg || !context.botUserId) return;
  const isReply = Boolean(e.thread_ts) && e.thread_ts !== e.ts && e.parent_user_id === context.botUserId;
  if (!isReply && !String(e.text || '').includes(`<@${context.botUserId}`)) return;

  const about = `${e.channel}:${e.thread_ts || e.ts}`;
  if (handling.has(about)) return;
  handling.add(about);
  try {
    const drafts = await openDrafts({ client, conventions, logger });
    // Teammates talk in these threads too.
    if ((await drafts.people.sideOf(e)) !== 'client') return;
    const live = isLive(key, { settings, sends: sendSettings(conventions) });
    const channelId = live ? cfg.internal_channel : settings.testChannel;
    const told = await findOwnPosts({
      client,
      channelId,
      oldestTs: (Number(e.ts) - QUIET_MS / 1000).toFixed(6),
      eventType: DRAFT_EVENT,
      match: (payload) => payload.kind === 'client_reply' && payload.about === about,
    });
    if (told.length) return;
    const channelName = (await drafts.channels()).get(cfg.client_channel)?.name || '';
    const { who, where } = await addressees({
      cfg,
      channelName,
      plain: plainNames(settings, channelId),
      people: drafts.people,
    });
    const { permalink } = await client.chat.getPermalink({ channel: e.channel, message_ts: e.ts });
    const name = escapeMrkdwn((await drafts.people.get(e.user)).name || 'Someone');
    await postToTeam({
      client,
      conventions,
      settings,
      channelId,
      text: `${who} ${name} ${isReply ? 'replied to my message' : 'tagged me'} in ${where}: <${permalink}|see it>. I don't answer clients, so please reply there.`,
      eventType: DRAFT_EVENT,
      payload: { kind: 'client_reply', client: key, about },
    });
  } catch (err) {
    logger.error(`Client reply notice failed: ${err}`);
  } finally {
    handling.delete(about);
  }
}
