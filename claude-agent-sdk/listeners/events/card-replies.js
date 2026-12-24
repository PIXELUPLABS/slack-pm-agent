import { CHANGE_HINT } from '../../approvals/card-builder.js';
import { answerInThread, inTurn, readThread } from '../../approvals/card-replies.js';
import { answerDashboardReplies } from '../../approvals/dashboard-thread.js';
import { canEdit } from '../../approvals/onboarding.js';
import { isCardPlace, loadCard, onboardingSettings } from '../../approvals/onboarding-record.js';
import { answerOnboardingReplies } from '../../approvals/onboarding-thread.js';
import { proposalStore } from '../../approvals/store.js';
import { loadConventions } from '../../config/index.js';
import { canBotPostInChannel } from '../../config/resolver.js';
import { sessionStore } from '../../thread-context/index.js';

/**
 * Replies in the thread of a card that waits for approval, for the cards that code changes itself: new clients and
 * dashboards. The agent changes the cards it made (`message.js`), and client drafts have their own listener.
 *
 * A new client's card can be in a direct message. Everything else there is a conversation with the agent.
 */

/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('../../config/index.js').Conventions} Conventions */

const EXPIRED = 'This card has expired, so I can’t change it any more.';

/**
 * Whether `handleCardReply` answers in this thread, so nothing else should.
 * @param {{ client: WebClient, conventions: Conventions, channelId: string, threadTs: string, botUserId?: string }} args
 */
export async function answersCardReplies({ client, conventions, channelId, threadTs, botUserId }) {
  if (proposalStore.waitingIn(channelId, threadTs).some((p) => p.type === 'dashboard_sync')) return true;
  const settings = onboardingSettings(conventions);
  if (!settings.enabled || !botUserId || !(await isCardPlace({ client, settings, channelId }))) return false;
  const card = await loadCard({ client, channelId, ts: threadTs, botUserId });
  return Boolean(card && canEdit(card.record));
}

/**
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackEventMiddlewareArgs<'message'>} args
 * @returns {Promise<void>}
 */
export async function handleCardReply({ client, context, event, logger }) {
  const e = /** @type {any} */ (event);
  if (!e.thread_ts || e.thread_ts === e.ts || !e.user) return;
  if (e.bot_id || e.user === context.botUserId) return;
  if (e.subtype && !['file_share', 'thread_broadcast'].includes(e.subtype)) return;
  const conventions = loadConventions();
  const at = { client, conventions, channelId: e.channel, rootTs: e.thread_ts, logger };
  try {
    if (e.channel_type !== 'im' && (await answerDashboardReplies(at))) return;
    if ((await answerOnboardingReplies(at)) || e.channel_type === 'im') return;
    // Only a card starts its thread with a message of the bot's, so most replies end here without asking Slack.
    if (e.parent_user_id === context.botUserId) await sayIfExpired({ ...at, seen: e.ts });
  } catch (err) {
    logger.error(`Card reply failed: ${err}`);
  }
}

/**
 * Cards are kept in memory, so a restart or a day ends them while their buttons are still there. Say so, once.
 * @param {{ client: WebClient, conventions: Conventions, channelId: string, rootTs: string, seen: string }} args
 */
async function sayIfExpired({ client, conventions, channelId, rootTs, seen }) {
  if (sessionStore.getSession(channelId, rootTs) || proposalStore.waitingIn(channelId, rootTs).length) return;
  await inTurn(`${channelId}:${rootTs}`, async () => {
    const messages = await readThread({ client, channelId, rootTs });
    const root = messages.find((m) => m.ts === rootTs);
    // A card that was approved, rejected or changed no longer asks for replies.
    if (!JSON.stringify(root?.blocks || []).includes(CHANGE_HINT)) return;
    if (messages.some((m) => m.text?.startsWith(EXPIRED))) return;
    if (!(await canBotPostInChannel({ client, conventions, channelId })).allowed) return;
    const next = JSON.stringify(root.blocks).includes('ashboard')
      ? 'Make the change on the dashboard itself.'
      : 'Tag me with what you need and I’ll make a new one.';
    await answerInThread({ client, channelId, rootTs, text: `${EXPIRED} ${next}`, seen });
  });
}
