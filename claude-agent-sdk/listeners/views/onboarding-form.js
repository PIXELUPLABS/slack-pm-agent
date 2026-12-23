import { submitForm } from '../../approvals/onboarding.js';
import { loadConventions } from '../../config/index.js';

/**
 * The form behind Edit and "Set up a new client". Nothing happens on submit except that the card is posted or
 * changed: creating anything still takes a tap on Approve.
 */

/** @param {string} text */
const plain = (text) => /** @type {const} */ ({ type: 'plain_text', text });

/**
 * @param {{ id: string, label: string, value: string, hint: string, optional?: boolean, placeholder: string, max?: number }} args
 * @returns {import('@slack/types').InputBlock}
 */
const textInput = ({ id, label, value, hint, optional = false, placeholder, max = 200 }) => ({
  type: 'input',
  block_id: id,
  optional,
  label: plain(label),
  hint: plain(hint),
  element: {
    type: 'plain_text_input',
    action_id: 'value',
    max_length: max,
    placeholder: plain(placeholder),
    ...(value && { initial_value: value.slice(0, max) }),
  },
});

/**
 * @param {{ record: import('../../approvals/onboarding-record.js').Onboarding, channelId?: string, ts?: string }} args
 * @returns {import('@slack/types').ModalView}
 */
export function buildOnboardingForm({ record: r, channelId = '', ts = '' }) {
  return {
    type: 'modal',
    callback_id: 'onboarding_form',
    private_metadata: JSON.stringify({ channelId, ts, rev: r.rev }),
    title: plain(ts ? 'Edit new client' : 'Set up a new client'),
    submit: plain('Save'),
    close: plain('Cancel'),
    blocks: [
      textInput({
        id: 'name',
        label: 'Client name',
        value: r.name,
        hint: 'As they write it. It goes in the welcome message and the onboarding form.',
        placeholder: 'Acme',
        max: 80,
      }),
      textInput({
        id: 'key',
        label: 'Short name',
        value: r.key,
        hint: 'For #acme-internal, #acme-pixelup and the dashboard link. It can’t be changed here once the channels exist.',
        placeholder: 'acme',
        max: 60,
      }),
      textInput({
        id: 'email',
        label: 'Client contact’s email',
        value: r.email,
        hint: 'They get a Slack Connect invite when this is approved. Whoever paid may not be the right person.',
        optional: true,
        placeholder: 'jane@acme.com',
      }),
      textInput({
        id: 'website',
        label: 'Website',
        value: r.website,
        hint: 'Filled into the onboarding form for them.',
        optional: true,
        placeholder: 'acme.com',
      }),
      {
        type: 'input',
        block_id: 'designers',
        optional: true,
        label: plain('Designers'),
        hint: plain('Added to both channels, with the core team.'),
        element: {
          type: 'multi_users_select',
          action_id: 'value',
          max_selected_items: 10,
          placeholder: plain('Pick people'),
          ...(r.designers.length && { initial_users: r.designers }),
        },
      },
      {
        type: 'context',
        elements: [
          { type: 'mrkdwn', text: 'Saving only updates the card. Nothing is created until someone approves it.' },
        ],
      },
    ],
  };
}

/**
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackViewMiddlewareArgs} args
 * @returns {Promise<void>}
 */
export async function handleOnboardingForm({ ack, body, client, logger }) {
  const { values } = body.view.state;
  const { channelId, ts, rev } = JSON.parse(body.view.private_metadata || '{}');
  const text = (/** @type {string} */ id) => values[id]?.value?.value || '';
  /** @param {string} message @returns {import('@slack/types').ModalView} */
  const say = (message) => ({
    type: 'modal',
    title: plain('New client'),
    close: plain('Close'),
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: message } }],
  });
  // Checking the details takes several calls to Slack, and it wants an answer within three seconds.
  const slow = new Promise((resolve) => setTimeout(resolve, 2500, 'slow'));
  const work = submitForm({
    client,
    conventions: loadConventions(),
    userId: body.user.id,
    channelId,
    ts,
    rev,
    typed: {
      name: text('name'),
      key: text('key'),
      email: text('email'),
      website: text('website'),
      designers: values.designers?.value?.selected_users || [],
    },
  }).catch((e) => {
    logger.error(`Onboarding form failed: ${e}`);
    return { problems: { name: 'Something went wrong. Try again in a minute.' } };
  });
  const first = await Promise.race([work, slow]);
  if (first === 'slow') {
    await ack({ response_action: 'update', view: say('Saving…') });
    const result = await work;
    const message =
      'problems' in result
        ? `:warning: Not saved. ${Object.values(result.problems).join(' ')}`
        : ':white_check_mark: Saved. The card has the details.';
    await client.views.update({ view_id: body.view.id, view: say(message) }).catch(() => {});
    return;
  }
  const result = /** @type {Awaited<typeof work>} */ (first);
  if ('problems' in result) await ack({ response_action: 'errors', errors: result.problems });
  else await ack();
}
