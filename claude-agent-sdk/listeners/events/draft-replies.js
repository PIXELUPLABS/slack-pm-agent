import { handleReplies, holdsDrafts, openDrafts } from '../../approvals/draft-thread.js';
import { loadConventions } from '../../config/index.js';

/**
 * Replies in the thread of a draft that waits for approval (a daily update or a call recap). Everything else is
 * ignored. A reply that is missed here, because the bot was down, is picked up by the sweep.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackEventMiddlewareArgs<'message'>} args
 * @returns {Promise<void>}
 */
export async function handleDraftReply({ client, event, logger }) {
  const e = /** @type {any} */ (event);
  if (!e.thread_ts || e.thread_ts === e.ts || !e.user) return;
  if (e.subtype && !['file_share', 'thread_broadcast'].includes(e.subtype)) return;
  if (!holdsDrafts(loadConventions(), e.channel)) return;
  try {
    const drafts = await openDrafts({ client, logger });
    if (e.user === drafts.botUserId) return;
    await handleReplies(drafts, { channelId: e.channel, rootTs: e.thread_ts, event: e });
  } catch (err) {
    logger.error(`Draft reply failed: ${err}`);
  }
}
