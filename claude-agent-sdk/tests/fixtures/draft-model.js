import { mock } from 'node:test';

/**
 * The writer's answer: these lines as items of ours.
 * @param {{ done?: string[], next?: string[], working_on?: string }} lines
 */
export const written = ({ done = [], next = [], working_on = '' }) => ({
  items: [
    ...done.map((text) => ({ work: 'x', who: 'pixelup', state: 'done', text })),
    ...next.map((text) => ({ work: 'x', who: 'pixelup', state: 'next', text })),
  ],
  working_on,
});

/**
 * A model that answers each question the draft features ask. An answer can be a value or a function of the prompt.
 * @param {{ write?: any, review?: any, edit?: any, news?: any, updates?: any }} [answers]
 */
export function draftModel(answers = {}) {
  const defaults = {
    write: written({ done: ['The logo is final.'], next: ["Next, we're on the homepage."] }),
    review: { fixes: [] },
    edit: { action: 'none' },
    news: { text: '' },
    updates: (/** @type {string} */ prompt) => ({
      updates: [...prompt.matchAll(/Message (\d+):\n(UPDATE)?/g)].filter((m) => m[2]).map((m) => Number(m[1])),
    }),
  };
  return /** @type {any} */ (
    mock.fn(async function* (/** @type {any} */ { prompt, options }) {
      const asks = options.systemPrompt;
      const kind = asks.includes('at the end of a day')
        ? 'write'
        : asks.includes('the last check')
          ? 'review'
          : asks.includes('replied in its')
            ? 'edit'
            : asks.includes('waiting to be sent')
              ? 'news'
              : asks.includes('Say which of them are')
                ? 'updates'
                : '';
      if (!kind) throw new Error(`unexpected question: ${asks.slice(0, 80)}`);
      const given = /** @type {any} */ ({ ...defaults, ...answers })[kind];
      const answer = typeof given === 'function' ? given(prompt) : given;
      yield { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(answer) }] } };
    })
  );
}
