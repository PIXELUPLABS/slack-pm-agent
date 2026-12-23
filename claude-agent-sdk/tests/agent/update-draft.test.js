import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { findProgressUpdates, layOutUpdate, writeUpdate } from '../../agent/update-draft.js';

const HEADINGS = { clientName: 'Acme', date: 'Tue Dec 22', doneSince: 'Friday' };
const SHARED = 'https://figma.com/design/shared';
/** An item of ours. @param {string} state @param {string} work @param {string} text @param {Record<string, any>} [over] */
const ours = (state, work, text, over = {}) => ({ work, who: 'pixelup', state, text, ...over });
/** Something the client owes. @param {string} text @param {Record<string, any>} [over] */
const theirs = (text, over = {}) => ({ work: 'x', who: 'client', state: 'next', text, ...over });
const LOGO = ours('done', 'Logo', 'Final files exported.', {
  links: [{ words: 'final files', url: SHARED }],
  points: [],
});
const NEXT = ours('next', 'Pricing page', 'Pricing page on Friday.', { date_from: 'client' });
const GOOD = {
  items: [
    LOGO,
    ours('done', 'Feature pages', '', {
      points: [{ text: 'Account Intel', link: SHARED }, { text: 'Buyer Prediction' }],
    }),
    ours('in_review', 'Hero', 'Two options are ready.', { ask: 'Which hero option to use' }),
    ours('in_progress', 'Pricing page', 'First draft underway.'),
    NEXT,
    theirs('Copy for the pricing page'),
    theirs('Access to Webflow'),
  ],
  top_priority: 'Homepage design',
};
const DATES = { today: '2026-12-22', known: new Set(['2026-12-25']) };
/** @param {any} answer @param {Record<string, any>} [over] */
const layOut = (answer, over = {}) =>
  layOutUpdate(answer, {
    headings: HEADINGS,
    allowedLinks: new Set([SHARED]),
    otherNames: ['Cypen', 'Final'],
    dates: DATES,
    ...over,
  });
/** The update made of these items. @param {...any} items */
const layOutItems = (...items) => layOut({ items, top_priority: 'Homepage design' });
/** @param {unknown[]} answers - One per call; the last one repeats. */
const modelAnswers = (...answers) => {
  let call = 0;
  return mock.fn(async function* (/** @type {any} */ _args) {
    const answer = answers[Math.min(call++, answers.length - 1)];
    yield { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(answer) }] } };
  });
};

describe('the update format', () => {
  it('has the same headings in the same order every time', () => {
    const { text, problems } = layOut(GOOD);
    assert.deepStrictEqual(problems, []);
    assert.strictEqual(
      text,
      [
        '*Acme update, Tue Dec 22*',
        '',
        '*Done since Friday*',
        '• *Logo:* <https://figma.com/design/shared|Final files> exported.',
        '• *Feature pages:*',
        '    ◦ <https://figma.com/design/shared|Account Intel>',
        '    ◦ Buyer Prediction',
        '',
        '*In review*',
        '• *Hero:* Two options are ready.',
        '',
        '*In progress*',
        '• *Pricing page:* First draft underway.',
        '',
        '*Next*',
        '• Pricing page on Friday.',
        '',
        '*Top priority:* Homepage design',
        '',
        '*Need from you*',
        '• Which hero option to use',
        '• Copy for the pricing page',
        '• Access to Webflow',
      ].join('\n'),
    );
  });

  it('leaves out empty sections, has no win line, and says when nothing is needed', () => {
    const { text } = layOut({ items: [LOGO, NEXT], top_priority: 'x', win: 'You loved it' });
    assert.ok(!/win|loved|In review|In progress/.test(text), text);
    assert.ok(text.endsWith('*Need from you:* Nothing right now'), text);
  });

  it('marks gaps for the designer instead of filling them', () => {
    const { text, problems } = layOut({
      items: [ours('next', 'Pricing page', 'Pricing page'), ours('next', 'Blog', 'Blog')],
      top_priority: '',
    });
    assert.deepStrictEqual(problems, []);
    assert.match(text, /^\*Done since Friday\*\n• \[add what was finished\]$/m);
    assert.match(text, /^\*Next\*\n• Pricing page \[add date\]\n• Blog$/m);
    assert.match(text, /^\*Top priority:\* \[add top priority\]$/m);
    assert.match(layOutItems(LOGO).text, /^• \[add what's next, and when\]$/m);
  });

  it('asks for what was finished only when nothing was', () => {
    const { text } = layOutItems(LOGO, ours('done', 'Homepage', '[add what was finished]'), NEXT);
    assert.ok(!text.includes('[add what was finished]'), text);
    assert.match(layOutItems(NEXT).text, /\[add what was finished\]/);
  });

  it('drops a heading the model repeats', () => {
    const { text } = layOutItems(LOGO, ours('next', 'Pricing page', 'Next up: pricing page on Friday'));
    assert.match(text, /^\*Next\*\n• pricing page on Friday$/m);
  });

  it('rejects too many items, items without the piece of work, and long updates', () => {
    assert.match(layOutItems(...Array(13).fill(LOGO)).problems.join(), /more than 12 pieces/);
    const pages = ours('done', 'Pages', '', { points: Array(16).fill('Page') });
    assert.match(layOutItems(pages).problems.join(), /more than 15 lines under "Pages"/);
    assert.match(layOutItems(ours('done', '', 'Exported it all')).problems.join(), /which piece of work/);
    const long = ours('next', 'x', `${'word '.repeat(450)} Friday`);
    assert.match(layOutItems(long).problems.join(), /longer than 450 words/);
  });

  it('rejects hours, prices, other clients and talk about "the client", wherever they are', () => {
    assert.match(layOutItems(theirs('Approval of 12 hours')).problems.join(), /hours/);
    assert.match(layOutItems(ours('in_review', 'Invoice', 'The $500 one')).problems.join(), /money/);
    const nested = ours('in_progress', 'Pages', '', { points: ['Same layout as Cypen'] });
    assert.match(layOutItems(nested).problems.join(), /another client/);
    assert.match(layOutItems(ours('done', 'Logo', 'The client approved it')).problems.join(), /should say "you"/);
  });

  it('replaces links the client has not been sent, and strips pings', () => {
    const internal = 'https://figma.com/design/internal';
    const { text } = layOutItems(
      ours('done', 'Logo', `Done: ${internal}`, { links: [{ words: 'Done', url: internal }] }),
      ours('done', 'Homepage', 'Built.', { links: [{ words: 'Figma file', url: `<${SHARED}|Figma>` }] }),
      ours('done', 'Blog', 'Built.', { links: ['the staging site'] }),
      theirs('<!here> <@U0CONTACT1> feedback'),
    );
    assert.ok(!text.includes('internal'), text);
    assert.match(text, /^• \*Homepage:\* Built \(<https:\/\/figma\.com\/design\/shared\|Figma file>\)\.$/m);
    assert.match(text, /^• \*Blog:\* Built \[add link\]\.$/m);
    assert.ok(!/<[@!]/.test(text));
  });

  it('asks once for a link when the work it shows has none', () => {
    const { text } = layOutItems(ours('done', 'Logo', 'Drawn.'), ours('in_review', 'Hero', 'Two options.'), NEXT);
    assert.match(text, /^• \*Hero:\* Two options\.\n\n\*See it here:\* \[add link\]\n\n\*Next\*$/m);
    assert.ok(!layOutItems(LOGO, ours('done', 'Hero', 'Drawn.'), NEXT).text.includes('[add link]'), 'one is enough');
    assert.ok(
      !layOutItems(ours('in_progress', 'Logo', 'Started.'), NEXT).text.includes('[add link]'),
      'nothing to see yet',
    );
  });

  it('keeps the tone neutral: no exclamation marks and no emoji', () => {
    const { text } = layOutItems(ours('done', 'Logo', ':tada: Final files are ready!! 🎉'), theirs('Your feedback!'));
    assert.match(text, /^• \*Logo:\* Final files are ready\.$/m);
    assert.ok(text.endsWith('• Your feedback.'));
  });

  it('gives a date from an internal channel as [confirm date]', () => {
    const { text } = layOutItems(
      LOGO,
      NEXT,
      ours('next', 'Website', 'Share the website before Dec 24', { date_from: 'client' }),
      ours('next', 'Blog', 'Share the blog on Friday', { date_from: 'internal' }),
    );
    assert.match(text, /^• Pricing page on Friday\.$/m, 'the client has this date');
    assert.match(
      text,
      /^• Share the website before \[confirm date\]$/m,
      'they were never given it, whatever the model says',
    );
    assert.match(text, /^• Share the blog on \[confirm date\]$/m, 'theirs for something else');
  });

  it('asks once more when a draft breaks a rule, then gives up and says why', async () => {
    const sources = {
      today: 'tuesday 2026-12-22',
      lastUpdate: '',
      clientChannel: '',
      internalChannel: '',
      dailyUpdates: '',
      calls: '',
      dashboard: '',
    };
    const args = { sources, headings: HEADINGS, voice: 'Direct.', otherNames: [], dates: DATES };
    const bad = { ...GOOD, items: [LOGO, theirs('Pay the invoice')] };
    const fixed = modelAnswers(bad, GOOD);
    assert.match((await writeUpdate({ ...args, query: /** @type {any} */ (fixed) })).text, /^\*Acme update/);
    assert.match(fixed.mock.calls[1].arguments[0].prompt, /rejected because it mentions money/);
    const never = await writeUpdate({ ...args, query: /** @type {any} */ (modelAnswers(bad)) });
    assert.deepStrictEqual(never, { text: '', problems: ['it mentions money'] });
  });
});

describe('finding progress updates', () => {
  const messages = [
    { ts: '3.0', text: 'Thanks!' },
    { ts: '1.0', text: 'Logo is done, homepage next.' },
    { ts: '2.0', text: '' },
  ];

  it('returns the messages the model picked, oldest first', async () => {
    const query = /** @type {any} */ (modelAnswers({ updates: [1] }));
    assert.deepStrictEqual(await findProgressUpdates({ messages, query }), [messages[1]]);
  });

  it('asks again when the answer cannot be read', async () => {
    let call = 0;
    const query = /** @type {any} */ (
      async function* () {
        const text = call++ ? '{"updates":[1]}' : '{"updates":[1 and 2]}';
        yield { type: 'assistant', message: { content: [{ type: 'text', text }] } };
      }
    );
    assert.deepStrictEqual(await findProgressUpdates({ messages, query }), [messages[1]]);
  });

  it('does not ask when there is nothing to read, and fails on an answer it cannot use', async () => {
    const query = /** @type {any} */ (modelAnswers({ nope: true }));
    assert.deepStrictEqual(await findProgressUpdates({ messages: [], query }), []);
    assert.strictEqual(query.mock.callCount(), 0);
    await assert.rejects(findProgressUpdates({ messages, query }), /which messages are updates/);
  });
});
