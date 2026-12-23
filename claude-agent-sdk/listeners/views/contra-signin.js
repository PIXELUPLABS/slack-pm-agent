import { finishSignIn, readReturnAddress } from '../../integrations/contra-signin.js';
import { announceConnection } from '../../schedules/contra-watch.js';

/**
 * Signing in to Contra from Slack. With a web address of its own the bot gives out one link, and the rest happens in
 * the browser. Without one, Contra sends the browser to a page that doesn't load, and its address is pasted here.
 */

/** @param {string} text */
const plain = (text) => /** @type {const} */ ({ type: 'plain_text', text });
/** @param {string} text @returns {import('@slack/types').SectionBlock} */
const section = (text) => ({ type: 'section', text: { type: 'mrkdwn', text } });

/** @param {string} text @returns {import('@slack/types').ModalView} */
export const buildMessageModal = (text) => ({
  type: 'modal',
  title: plain('Connect Contra'),
  close: plain('Close'),
  blocks: [section(text)],
});

/** @param {string} warning */
const warn = (warning) => (warning ? [section(`:warning: ${warning}`)] : []);

/**
 * A link to send to whoever owns the Contra account.
 * @param {{ link: string, warning: string }} args
 * @returns {import('@slack/types').ModalView}
 */
export const buildLinkModal = ({ link, warning }) => ({
  type: 'modal',
  title: plain('Connect Contra'),
  close: plain('Done'),
  blocks: [
    section('Send this link to the person whose Contra account gets the client payments. They sign in, and that’s it.'),
    section(`\`\`\`${link}\`\`\``),
    section('It works for 48 hours, until someone has signed in with it. Only send it to them.'),
    ...warn(warning),
  ],
});

/**
 * @param {{ url: string, warning: string }} args
 * @returns {import('@slack/types').ModalView}
 */
export const buildPasteModal = ({ url, warning }) => ({
  type: 'modal',
  callback_id: 'contra_finish',
  title: plain('Connect Contra'),
  submit: plain('Connect'),
  close: plain('Cancel'),
  blocks: [
    section('*1.* Sign in with the Contra account that gets the client payments.'),
    {
      type: 'actions',
      elements: [{ type: 'button', action_id: 'contra_open', url, style: 'primary', text: plain('Sign in to Contra') }],
    },
    section(
      '*2.* You then land on a page that *doesn’t load*. That’s expected. Copy its whole address from the address bar.',
    ),
    {
      type: 'input',
      block_id: 'address',
      label: plain('3. Paste the address here'),
      hint: plain('It starts with http://127.0.0.1:8976/callback'),
      element: {
        type: 'plain_text_input',
        action_id: 'value',
        placeholder: plain('http://127.0.0.1:8976/callback?code=…'),
      },
    },
    ...warn(warning),
  ],
});

/**
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackViewMiddlewareArgs} args
 * @returns {Promise<void>}
 */
export async function handleContraFinish({ ack, body, client, logger }) {
  const returned = readReturnAddress(body.view.state.values.address?.value?.value || '');
  if (!returned.code && !returned.error) {
    const errors = { address: 'That isn’t the right address. It has “code=” in it.' };
    await ack({ response_action: 'errors', errors });
    return;
  }
  await ack({ response_action: 'update', view: buildMessageModal('Connecting…') });
  let text = ':white_check_mark: Contra is connected. I’ll post what I can see in a moment.';
  let connected = false;
  try {
    await finishSignIn(returned);
    connected = true;
  } catch (e) {
    logger.error(`Contra sign-in failed: ${/** @type {Error} */ (e).message}`);
    text = `:warning: That didn’t work: ${/** @type {Error} */ (e).message} Close this and start again.`;
  }
  await client.views.update({ view_id: body.view.id, view: buildMessageModal(text) }).catch(() => {});
  if (connected) await announceConnection({ client, logger });
}
