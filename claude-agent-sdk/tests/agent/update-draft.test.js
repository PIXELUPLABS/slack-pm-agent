import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { buildUpdatePrompt, findProgressUpdates, layOutUpdate, writeUpdate } from '../../agent/update-draft.js';
import { isLastCheck } from '../fixtures/draft-model.js';

const TUESDAY = { title: '*Acme update | Tue, Dec 22*', since: 'Friday' };
const FRIDAY = { title: '*Acme update | Fri, Dec 25*', since: 'Monday', week: true };
const SHARED = 'https://figma.com/design/shared';
const PROOF = 'Fahad (PIXELUP), standup, Dec 21: ticked';
/** An item of ours. @param {string} state @param {string} work @param {string} text @param {Record<string, any>} [over] */
const ours = (state, work, text, over = {}) => ({ work, proof: PROOF, who: 'pixelup', state, text, ...over });
/** Something the client owes. @param {string} text @param {Record<string, any>} [over] */
const theirs = (text, over = {}) => ({ work: 'x', proof: PROOF, who: 'client', state: 'next', text, ...over });
const LOGO = ours('done', 'Logo', 'Final files exported.', { links: [{ words: 'final files', url: SHARED }] });
const NEXT = ours('next', 'Pricing page', 'Pricing page on Friday.', { date_from: 'client' });
const PAGES = ours('in_progress', 'Website pages', '', {
  parts_are: 'in the new style',
  parts: [
    { name: 'Homepage', state: 'done', text: 'rebuilt from the hero down.', link: SHARED },
    { name: 'Pricing', state: 'in_review', text: '' },
    { name: 'Blog', state: 'in progress', text: 'first draft' },
    { name: 'Contact', state: 'next' },
  ],
});
const GOOD = {
  lead: 'The site is now at 2 of 4 pages in the new style',
  lead_proof: 'the page list below',
  items: [
    LOGO,
    PAGES,
    ours('done', 'Hero', 'It now has six proof points.', { asked: 'Clear offer' }),
    ours('in_review', 'Icons', 'Two sets are ready.', { ask: 'Which icon set to use' }),
    ours('in_progress', 'Ultra.cc', 'First draft underway.'),
    NEXT,
    theirs('Copy for the pricing page'),
    theirs('Access to Webflow'),
  ],
};
const DATES = { today: '2026-12-22', known: new Set(['2026-12-25']) };
/** @param {any} answer @param {Record<string, any>} [over] */
const layOut = (answer, over = {}) =>
  layOutUpdate(answer, {
    headings: TUESDAY,
    allowedLinks: new Set([SHARED]),
    otherNames: ['Cypen', 'Final'],
    dates: DATES,
    ...over,
  });
/** The update made of these items. @param {...any} items */
const layOutItems = (...items) => layOut({ items });
/** What the last check of a finished draft answers. @type {{ value: any }} */
const review = { value: { fixes: [] } };
/** @param {unknown[]} answers - One per call; the last one repeats. The last check is answered apart. */
const modelAnswers = (...answers) => {
  let call = 0;
  return mock.fn(async function* (/** @type {any} */ { options }) {
    const answer = isLastCheck(options) ? review.value : answers[Math.min(call++, answers.length - 1)];
    yield { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(answer) }] } };
  });
};

describe('the update format', () => {
  it('has the same headings in the same order every time, with the icons at the line ends', () => {
    const { text, problems, sources } = layOut(GOOD);
    assert.deepStrictEqual(problems, []);
    assert.strictEqual(
      text,
      [
        '*Acme update | Tue, Dec 22*',
        '',
        'The site is now at 2 of 4 pages in the new style.',
        '',
        '*Website pages: 2 of 4 in the new style*',
        '• <https://figma.com/design/shared|Homepage>: rebuilt from the hero down :white_check_mark:',
        '• Pricing: ready for you to review',
        '• Blog: first draft :hourglass_flowing_sand:',
        '• Contact :soon:',
        '',
        '*You asked, we did*',
        '• *Clear offer:* It now has six proof points :white_check_mark:',
        '',
        '*Done since Friday*',
        '• *Logo:* <https://figma.com/design/shared|Final files> exported :white_check_mark:',
        '',
        '*Ready for you to review*',
        '• *Icons:* Two sets are ready',
        '',
        '*In progress*',
        '• Ultra.cc: First draft underway :hourglass_flowing_sand:',
        '',
        '*Coming next*',
        '• Pricing page on Friday',
        '',
        '*Need from you*',
        '• Which icon set to use',
        '• Copy for the pricing page',
        '• Access to Webflow',
      ].join('\n'),
    );
    assert.ok(sources.includes(`Logo: Final files exported. ← ${PROOF}`), sources.join('\n'));
    assert.ok(sources[0].endsWith('← the page list below'));
  });

  it("looks back over the week on Friday, and says what's first next week without asking for a date", () => {
    const items = [LOGO, ours('next', 'Blog', 'Blog gets the new style')];
    const { text } = layOut({ items }, { headings: FRIDAY });
    assert.match(text, /^\*Done this week\*$/m);
    assert.match(text, /^\*First next week\*\n• Blog gets the new style$/m);
    const missed = layOut({ items }, { headings: { ...FRIDAY, since: 'Tue Dec 15' } });
    assert.match(missed.text, /^\*Done since Tue Dec 15\*$/m);
  });

  it('deals with a client who waits before anything else', () => {
    const { text } = layOut({
      ...GOOD,
      reply: "We're on the images, with you by [add date]",
      reply_proof: 'their question',
    });
    assert.ok(
      text.startsWith(`${TUESDAY.title}\n\nWe're on the images, with you by [add date]\n\nThe site is now`),
      text,
    );
  });

  it('leaves out empty sections, and says when nothing is needed', () => {
    const { text } = layOut({ items: [LOGO, NEXT], win: 'You loved it' });
    assert.ok(!/win|loved|review|In progress|You asked/.test(text), text);
    assert.ok(text.endsWith('*Need from you:* Nothing right now'), text);
  });

  it('marks gaps for the designer instead of filling them', () => {
    const { text, problems } = layOutItems(
      LOGO,
      ours('next', 'Pricing page', 'Pricing page'),
      ours('next', 'Blog', 'Blog'),
    );
    assert.deepStrictEqual(problems, []);
    assert.match(text, /^\*Coming next\*\n• Pricing page \[add date\]\n• Blog$/m);
    assert.match(layOutItems(LOGO).text, /^• \[add what's next, and when\]$/m);
  });

  it('wants a lead about our own work first, and lets theirs pass the second time', () => {
    const answer = { ...GOOD, lead_proof: 'Kim (client), client channel, Dec 21: likes the new structure' };
    assert.match(layOut(answer).problems.join(), /lead with what we did/);
    assert.deepStrictEqual(layOut(answer, { again: true }).problems, []);
  });

  it('is empty when all there is comes from the client', () => {
    const lead = 'We used the reference you shared to ground the next phase';
    const theirWord = { items: [NEXT], lead, lead_proof: 'Kim (client), client channel, Dec 21: shared a reference' };
    assert.strictEqual(layOut(theirWord).empty, true);
    assert.strictEqual(layOut({ ...theirWord, lead_proof: PROOF }).empty, false, 'a decision of ours is enough');
  });

  it('is empty when the sources show no work, a plan alone included', () => {
    for (const items of [[], [NEXT, theirs('The copy')]]) {
      const { text, problems, empty } = layOutItems(...items);
      assert.deepStrictEqual([text, problems, empty], ['', [], true]);
    }
  });

  it('drops a heading the model repeats', () => {
    const { text } = layOutItems(LOGO, ours('next', 'Pricing page', 'Next up: pricing page on Friday'));
    assert.match(text, /^\*Coming next\*\n• Pricing page on Friday$/m);
  });

  it('counts the parts itself, and refuses a part without a state', () => {
    const claimed = { ...PAGES, parts_are: '', text: '9 of 9 pages done' };
    assert.match(layOutItems(claimed).text, /^\*Website pages: 2 of 4 ready\*$/m);
    const started = ours('in_progress', 'Pages', '', {
      parts: [
        { name: 'Blog', state: 'next' },
        { name: 'Contact', state: 'next' },
      ],
    });
    assert.match(layOutItems(started).text, /^\*Pages\*\n• Blog :soon:$/m);
    const lost = ours('in_progress', 'Pages', '', { parts: [{ name: 'Blog', state: 'nearly' }] });
    assert.match(layOutItems(lost).problems.join(), /"Blog" under "Pages" has no state/);
  });

  it('does not tell as done what an earlier update already told', () => {
    const old = { ...LOGO, work: 'Hero', text: 'Hero drawn.', proof: 'Daksh, client channel, Dec 17: shared it' };
    const { text } = layOut({ items: [LOGO, old, NEXT] }, { newsFrom: '2026-12-18' });
    assert.ok(text.includes('*Logo:*') && !text.includes('Hero'), text);
  });

  it('wants a lead that is not one of the items, and lets it pass the second time', () => {
    const answer = { ...GOOD, lead: 'The final logo files are exported', items: [LOGO, NEXT] };
    assert.match(layOut(answer).problems.join(), /the lead says what an item already says/);
    assert.deepStrictEqual(layOut(answer, { again: true }).problems, []);
  });

  it('rejects a claim without a source', () => {
    assert.match(layOutItems({ ...LOGO, proof: '' }).problems.join(), /nothing shows where "Logo" comes from/);
    assert.match(layOut({ ...GOOD, lead_proof: '' }).problems.join(), /nothing shows where "The site is now/);
  });

  it('rejects too many items, items without the piece of work, and long updates', () => {
    assert.match(layOutItems(...Array(13).fill(LOGO)).problems.join(), /more than 12 pieces/);
    const pages = ours('done', 'Pages', '', { parts: Array(16).fill({ name: 'Page', state: 'done' }) });
    assert.match(layOutItems(pages).problems.join(), /more than 15 lines under "Pages"/);
    assert.match(layOutItems(ours('done', '', 'Exported it all')).problems.join(), /which piece of work/);
    const long = ours('next', 'x', `${'word '.repeat(450)} Friday`);
    assert.match(layOutItems(LOGO, long).problems.join(), /longer than 450 words/);
  });

  it('rejects hours, prices, other clients, hype and talk about "the client", wherever they are', () => {
    assert.match(layOutItems(LOGO, theirs('Approval of 12 hours')).problems.join(), /hours/);
    assert.match(layOutItems(ours('in_review', 'Invoice', 'The $500 one')).problems.join(), /money/);
    const nested = ours('in_progress', 'Pages', '', {
      parts: [{ name: 'Blog', state: 'done', text: 'Same layout as Cypen' }],
    });
    assert.match(layOutItems(nested).problems.join(), /another client/);
    assert.match(layOutItems(ours('done', 'Logo', 'The client approved it')).problems.join(), /should say "you"/);
    assert.match(layOut({ ...GOOD, lead: 'The project is on track' }).problems.join(), /on track/);
  });

  it('replaces links the client has not been sent, and strips pings', () => {
    const internal = 'https://figma.com/design/internal';
    const { text } = layOutItems(
      ours('done', 'Logo', `Done: ${internal}`, { links: [{ words: 'Done', url: internal }] }),
      ours('done', 'Homepage', 'Built.', { links: [{ words: 'Figma file', url: `<${SHARED}|Figma>` }] }),
      ours('done', 'Blog', 'Built.', { links: ['the staging site'] }),
      ours('done', 'Pages', '', { parts: [{ name: 'About', state: 'done', link: internal }] }),
      theirs('<!here> <@U0CONTACT1> feedback'),
    );
    assert.ok(!text.includes('internal'), text);
    assert.match(
      text,
      /^• \*Homepage:\* Built \(<https:\/\/figma\.com\/design\/shared\|Figma file>\) :white_check_mark:$/m,
    );
    assert.match(text, /^• \*Blog:\* Built \[add link\] :white_check_mark:$/m);
    assert.ok(!/<[@!]/.test(text));
  });

  it('asks once for a link when the work it shows has none', () => {
    const { text } = layOutItems(ours('done', 'Logo', 'Drawn.'), ours('in_review', 'Hero', 'Two options.'), NEXT);
    assert.match(text, /^• \*Hero:\* Two options\n\n\*See it here:\* \[add link\]\n\n\*Coming next\*$/m);
    assert.ok(!layOutItems(LOGO, ours('done', 'Hero', 'Drawn.'), NEXT).text.includes('[add link]'), 'one is enough');
    assert.ok(
      !layOutItems(ours('in_progress', 'Logo', 'Started.'), NEXT).text.includes('[add link]'),
      'nothing to see yet',
    );
  });

  it('keeps only the icons code adds, and no exclamation marks', () => {
    const { text } = layOutItems(ours('done', 'Logo', ':tada: Final files are ready!! 🎉'), theirs('Your feedback!'));
    assert.match(text, /^• \*Logo:\* Final files are ready :white_check_mark:$/m);
    assert.ok(text.endsWith('• Your feedback'));
  });

  it('gives a date from an internal channel as [confirm date]', () => {
    const { text } = layOutItems(
      LOGO,
      NEXT,
      ours('next', 'Website', 'Share the website before Dec 24', { date_from: 'client' }),
      ours('next', 'Blog', 'Share the blog on Friday', { date_from: 'internal' }),
    );
    assert.match(text, /^• Pricing page on Friday$/m, 'the client has this date');
    assert.match(
      text,
      /^• Share the website before \[confirm date\]$/m,
      'they were never given it, whatever the model says',
    );
    assert.match(text, /^• Share the blog on \[confirm date\]$/m, 'theirs for something else');
  });

  const sources = {
    clientName: 'Acme',
    today: 'tuesday 2026-12-22',
    lastUpdates: ['The first update', 'The second update'],
    clientChannel: '',
    internalChannel: '',
    dailyUpdates: '',
    calls: '',
    dashboard: '',
  };

  it('asks once more when a draft breaks a rule, then gives up and says why', async () => {
    const args = { sources, headings: TUESDAY, voice: 'Direct.', otherNames: [], dates: DATES };
    const bad = { ...GOOD, items: [LOGO, theirs('Pay the invoice')] };
    const fixed = modelAnswers(bad, GOOD);
    const written = await writeUpdate({ ...args, query: /** @type {any} */ (fixed) });
    assert.match(written.text, /^\*Acme update/);
    assert.ok(written.sources.length > 5);
    assert.match(fixed.mock.calls[1].arguments[0].prompt, /rejected because it mentions money/);
    const never = await writeUpdate({ ...args, query: /** @type {any} */ (modelAnswers(bad)) });
    assert.deepStrictEqual([never.text, never.problems, never.empty], ['', ['it mentions money'], false]);
  });

  it('has every line checked against its source once more, and only ever gets shorter', async () => {
    const answer = {
      lead: 'The homepage is finished and your copy is in',
      lead_proof: 'Fahad (PIXELUP), standup, Dec 21: copy is in',
      items: [
        ours('done', 'Hero', 'It has six proof points and sits side by side.', { asked: 'Clear offer' }),
        ours('done', 'Footer', 'We fixed what our own review found.'),
        ours('in_progress', 'Website pages', '', { parts: [{ name: 'Blog', state: 'done', text: 'like the rest' }] }),
        ours('next', 'Blog', 'Start the blog'),
        ours('next', 'Careers', 'Careers after our own review'),
      ],
    };
    const args = { sources, headings: TUESDAY, voice: 'Direct.', otherNames: [], dates: DATES };
    const query = /** @type {any} */ (modelAnswers(answer));
    review.value = {
      fixes: [
        { line: 1, text: 'Your copy is in' },
        { line: 2, text: 'It has six proof points.' },
        { line: 3, text: '' },
        { line: 4, text: '' },
        { line: 5, text: 'Start the blog, and much more besides' },
        { line: 6, text: '' },
      ],
    };
    try {
      const { text, sources: from, problems } = await writeUpdate({ ...args, query });
      assert.deepStrictEqual(problems, []);
      const asked = query.mock.calls.at(-1).arguments[0].prompt;
      assert.match(
        asked,
        /1\. The homepage is finished and your copy is in\n {3}source: Fahad \(PIXELUP\), standup, Dec 21/,
      );
      assert.match(text, /\n\nYour copy is in\.\n/);
      assert.match(text, /^• \*Clear offer:\* It has six proof points( \[add link\])? :white_check_mark:$/m);
      assert.match(text, /^• Blog :white_check_mark:$/m, 'a part keeps its name');
      for (const gone of ['Footer', 'side by side', 'much more', 'Careers', 'finished'])
        assert.ok(!`${text}${from.join()}`.includes(gone), gone);
      assert.match(text, /\[add what's next, and when\]/, 'nothing left to say is a gap for the designer');

      review.value = {};
      const unchecked = await writeUpdate({ ...args, query: /** @type {any} */ (modelAnswers(answer)) });
      assert.deepStrictEqual([unchecked.text, unchecked.empty], ['', false]);
      assert.match(unchecked.problems.join(), /last check did not answer/);
    } finally {
      review.value = { fixes: [] };
    }
  });

  it('tells the momentum on Tuesday and the distance on Friday, next to the last two updates', async () => {
    const asked = async (/** @type {any} */ headings) => {
      const query = modelAnswers(GOOD);
      const args = { sources, headings, voice: 'Direct.', otherNames: [], dates: DATES };
      await writeUpdate({ ...args, query: /** @type {any} */ (query) });
      return query.mock.calls[0].arguments[0].options.systemPrompt;
    };
    assert.match(await asked(TUESDAY), /momentum: the lead says what moved since Friday/);
    assert.match(await asked(FRIDAY), /distance: the lead says where the project was on Monday/);
    const prompt = buildUpdatePrompt(sources, TUESDAY);
    assert.ok(prompt.includes('The first update') && prompt.includes('The second update'));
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
