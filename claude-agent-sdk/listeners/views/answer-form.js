/** Slack wants an answer to a form within three seconds. */
const ANSWER_WITHIN_MS = 2500;
/** One block of text in a form. */
const MAX_BLOCK_CHARS = 2900;

/** @param {string} text */
const plain = (text) => /** @type {const} */ ({ type: 'plain_text', text });

/**
 * Close a form once its work is done, or show what is wrong next to the field it is about. Work that takes longer than
 * Slack waits goes on behind a "Saving…", and the form then says how it ended.
 * @param {{ ack: import('@slack/bolt').AckFn<any>, client: import('@slack/web-api').WebClient, logger: { error: (message: string) => void }, viewId: string, title: string, work: Promise<Record<string, string> | null>, fallback: string, saved: string, keep?: string }} args - `work`: problems by field, or null when it was saved. `fallback`: the field an unexpected error is shown at. `keep`: what they wrote, given back when it can't be saved.
 * @returns {Promise<void>}
 */
export async function answerForm({ ack, client, logger, viewId, title, work, fallback, saved, keep = '' }) {
  /** @param {string} message @param {string} [theirs] @returns {import('@slack/types').ModalView} */
  const say = (message, theirs = '') => ({
    type: 'modal',
    title: plain(title),
    close: plain('Close'),
    blocks: [message, ...(theirs.match(new RegExp(`[^]{1,${MAX_BLOCK_CHARS}}`, 'g')) || [])].map((text) => ({
      type: 'section',
      text: { type: 'mrkdwn', text },
    })),
  });
  const settled = work.catch((e) => {
    logger.error(`${title} form failed: ${e}`);
    return { [fallback]: 'Something went wrong. Try again in a minute.' };
  });
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const slow = new Promise((resolve) => {
    timer = setTimeout(resolve, ANSWER_WITHIN_MS, 'slow');
  });
  const first = await Promise.race([settled, slow]);
  clearTimeout(timer);
  if (first !== 'slow') {
    if (first) await ack({ response_action: 'errors', errors: /** @type {Record<string, string>} */ (first) });
    else await ack();
    return;
  }
  await ack({ response_action: 'update', view: say('Saving…') });
  const problems = await settled;
  const view = problems
    ? say(`:warning: Not saved. ${Object.values(problems).join(' ')}`, keep)
    : say(`:white_check_mark: ${saved}`);
  await client.views.update({ view_id: viewId, view }).catch((e) => logger.error(`${title} form: ${e}`));
}
