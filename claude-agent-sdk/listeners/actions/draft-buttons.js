import { approveDraft, openDrafts, rejectDraft } from '../../approvals/draft-thread.js';

/**
 * Approve and Reject on a daily update or a call recap. Who may tap, and whether the draft can still be sent, is
 * decided in `approvals/`, from what Slack says at that moment. Separate from the proposal buttons.
 * @param {typeof approveDraft} act
 * @returns {(args: import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs<import('@slack/bolt').BlockButtonAction>) => Promise<void>}
 */
const handle =
  (act) =>
  async ({ ack, body, client, logger, respond }) => {
    await ack();
    /** @param {string} text */
    const tellThem = (text) => respond({ response_type: 'ephemeral', replace_original: false, text });
    try {
      const { channel, message, user } = body;
      if (!channel?.id || !message?.ts) return;
      const drafts = await openDrafts({ client, logger });
      const rootTs = message.thread_ts || message.ts;
      const answer = await act(drafts, { channelId: channel.id, rootTs, messageTs: message.ts, userId: user.id });
      if (answer) await tellThem(answer);
    } catch (e) {
      logger.error(`Draft button failed: ${e}`);
      await tellThem('Something went wrong. Look at the draft before you try again.');
    }
  };

export const handleDraftApprove = handle(approveDraft);
export const handleDraftReject = handle(rejectDraft);
