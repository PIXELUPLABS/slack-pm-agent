import { mock } from 'node:test';

/** Where the client can see the logo. A test that wants it in a draft puts it in the client channel first. */
export const LOGO_LINK = 'https://figma.com/design/logo';

const PROOF = 'Fahad (PIXELUP), internal channel: said so';

/**
 * The writer's answer: these lines as items of ours. What is done about the logo links to it.
 * @param {{ done?: string[], doing?: string[], next?: string[], need?: string[], lead?: string, reply?: string }} lines
 */
export const written = ({ done = [], doing = [], next = [], need = [], lead = '', reply = '' }) => ({
  items: [
    ...done.map((text) => ({
      work: 'x',
      proof: PROOF,
      who: 'pixelup',
      state: 'done',
      text,
      links: /logo/i.test(text) ? [{ words: 'logo', url: LOGO_LINK }] : [],
    })),
    ...doing.map((text) => ({ work: 'x', proof: PROOF, who: 'pixelup', state: 'in_progress', text })),
    ...next.map((text) => ({ work: 'x', proof: PROOF, who: 'pixelup', state: 'next', text })),
    ...need.map((text) => ({ work: 'x', proof: PROOF, who: 'client', state: 'next', text })),
  ],
  lead,
  lead_proof: lead && PROOF,
  reply,
  reply_proof: reply && PROOF,
});

/** Whether this turn is the last check of a finished draft. @param {{ systemPrompt?: any }} options */
export const isLastCheck = (options) => String(options.systemPrompt).includes('You are the last check');

/**
 * A model that answers each question the draft features ask. An answer can be a value or a function of the prompt.
 * @param {{ write?: any, review?: any, edit?: any, news?: any, updates?: any }} [answers]
 */
export function draftModel(answers = {}) {
  const defaults = {
    write: written({ done: ['Logo: the final version is ready.'], next: ['the homepage gets its new look'] }),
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
      const kind = asks.includes('You write the short update')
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
