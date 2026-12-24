import { fromRichText, toRichText } from '../../approvals/draft-richtext.js';
import { openDrafts, saveEdit } from '../../approvals/draft-thread.js';
import { answerForm } from './answer-form.js';

/**
 * The form behind Edit on a client draft. Saving never sends anything: a draft that waits for approval becomes a new
 * version with its own buttons, and one the designer sends by hand changes where it stands.
 */

/** @param {string} text */
const plain = (text) => /** @type {const} */ ({ type: 'plain_text', text });

/**
 * @param {{ channelId: string, rootTs: string, messageTs: string, text: string, rev: string, sends: boolean }} args
 * @returns {import('@slack/types').ModalView}
 */
export function buildDraftForm({ channelId, rootTs, messageTs, text, rev, sends }) {
  return {
    type: 'modal',
    callback_id: 'draft_form',
    private_metadata: JSON.stringify({ channelId, rootTs, messageTs, rev }),
    title: plain('Edit draft'),
    submit: plain('Save'),
    close: plain('Cancel'),
    blocks: [
      {
        type: 'input',
        block_id: 'text',
        label: plain('What the client gets'),
        element: /** @type {import('@slack/types').RichTextInput} */ (
          /** @type {unknown} */ ({
            type: 'rich_text_input',
            action_id: 'value',
            initial_value: toRichText(text),
            min_lines: 12,
            max_lines: 40,
          })
        ),
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: sends
              ? 'Saving posts this as a new version. The client gets nothing until someone taps *Approve and send*.'
              : 'Saving changes the draft in the channel. I don’t send this one, so copy it and send it yourself.',
          },
        ],
      },
    ],
  };
}

/** The draft as the form showed it, to tell whether anything was changed. @param {any} view */
const startedWith = (view) =>
  fromRichText(view.blocks?.find((/** @type {any} */ b) => b.block_id === 'text')?.element?.initial_value);

/**
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackViewMiddlewareArgs} args
 * @returns {Promise<void>}
 */
export async function handleDraftForm({ ack, body, client, logger }) {
  const { view, user } = body;
  const { channelId, rootTs, messageTs, rev } = JSON.parse(view.private_metadata || '{}');
  const text = fromRichText(view.state.values.text?.value?.rich_text_value);
  const save = async () => {
    const drafts = await openDrafts({ client, logger });
    const edit = { channelId, rootTs, messageTs, userId: user.id, rev, was: startedWith(view), text };
    const problem = await saveEdit(drafts, edit);
    return problem ? { text: problem } : null;
  };
  await answerForm({
    ack,
    client,
    logger,
    viewId: view.id,
    title: 'Edit draft',
    work: save(),
    fallback: 'text',
    saved: 'Saved. The draft is in the channel.',
    keep: text,
  });
}
