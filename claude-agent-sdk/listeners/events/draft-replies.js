import { handleReplies, holdsDrafts, openDrafts } from '../../approvals/draft-thread.js';
import { answerHandReplies } from '../../approvals/hand-sent.js';
import { loadConventions } from '../../config/index.js';

/**
 * Replies in the thread of a client draft: one that waits for approval (a daily update or a call recap), or one the
 * designer sends by hand (a Tuesday or Friday update, a silence draft). Everything else is ignored. A reply that is
 * missed here, because the bot was down, is picked up by the sweep.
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
    const reply = { channelId: e.channel, rootTs: e.thread_ts, event: e };
    await handleReplies(drafts, reply);
    // Both kinds start with a message of the bot's, so most replies end here without asking Slack again.
    if (e.parent_user_id === drafts.botUserId) await answerHandReplies(drafts, reply);
  } catch (err) {
    logger.error(`Draft reply failed: ${err}`);
  }
}
