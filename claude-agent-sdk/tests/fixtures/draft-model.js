import { mock } from 'node:test';

/** Where the client can see the logo. A test that wants it in a draft puts it in the client channel first. */
export const LOGO_LINK = 'https://figma.com/design/logo';

const PROOF = 'Fahad (PIXELUP), internal channel: said so';

/**
 * The writer's answer: what we are working on, and these lines as items. An `ask` is work with the client; one about
 * the logo links to it.
 * @param {{ now?: string, reply?: string, allWell?: boolean, done?: string[], next?: string[], need?: string[], ask?: string[] }} lines
 */
export const written = ({ now = '', reply = '', allWell = true, done = [], next = [], need = [], ask = [] }) => ({
  items: [
    ...done.map((text) => ({ work: 'x', proof: PROOF, who: 'pixelup', state: 'done', text })),
    ...ask.map((text) => ({
      work: 'x',
      proof: PROOF,
      who: 'pixelup',
      state: 'in_review',
      text: 'x: with you',
      ask: text,
      links: /logo/i.test(text) ? [{ words: 'logo', url: LOGO_LINK }] : [],
    })),
    ...next.map((text) => ({ work: 'x', proof: PROOF, who: 'pixelup', state: 'next', text })),
    ...need.map((text) => ({ work: 'x', proof: PROOF, who: 'client', state: 'next', text })),
  ],
  now,
  now_proof: now && PROOF,
  all_well: allWell,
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
    write: written({ now: "We're on the homepage at the moment", ask: ['your feedback on the logo'] }),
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
