import { approveDraft, draftToEdit, openDrafts, rejectDraft } from '../../approvals/draft-thread.js';
import { buildDraftForm } from '../views/draft-form.js';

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

/**
 * Edit, on a draft that waits for approval or on the note above one that is sent by hand.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs<import('@slack/bolt').BlockButtonAction>} args
 * @returns {Promise<void>}
 */
export async function handleDraftEdit({ ack, body, client, logger, respond }) {
  await ack();
  /** @param {string} text */
  const tellThem = (text) => respond({ response_type: 'ephemeral', replace_original: false, text });
  try {
    const { channel, message, user } = body;
    if (!channel?.id || !message?.ts) return;
    const at = { channelId: channel.id, rootTs: message.thread_ts || message.ts, messageTs: message.ts };
    const draft = await draftToEdit(await openDrafts({ client, logger }), { ...at, userId: user.id });
    if ('reason' in draft) await tellThem(draft.reason);
    else await client.views.open({ trigger_id: body.trigger_id, view: buildDraftForm({ ...at, ...draft }) });
  } catch (e) {
    logger.error(`Draft form failed to open: ${e}`);
    await tellThem('The form didn’t open. Tap Edit again, or reply in the thread with what to change.');
  }
}

export const handleDraftApprove = handle(approveDraft);
export const handleDraftReject = handle(rejectDraft);
