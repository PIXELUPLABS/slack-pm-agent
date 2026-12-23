import assert from 'node:assert';
import { describe, it } from 'node:test';

import { gapsIn, inputNeeded } from '../../agent/draft-rules.js';
import { sortItems } from '../../agent/work-items.js';

/** @param {string} who @param {string} state @param {string} text @param {string} [work] */
const item = (who, state, text, work = 'Homepage') => ({ who, state, text, work });
/** Each heading with the texts under it. @param {...any} items */
function sorted(...items) {
  const { problems, ...groups } = sortItems(items);
  const filled = Object.entries(groups).filter(([, group]) => group.length);
  return { problems, ...Object.fromEntries(filled.map(([name, group]) => [name, group.map((i) => i.text)])) };
}

describe('where an item goes', () => {
  it('keeps our work and theirs apart, whatever state it is in', () => {
    assert.deepStrictEqual(
      sorted(
        item('pixelup', 'done', 'Logo exported'),
        item('pixelup', 'in progress', 'Homepage in build'),
        item('pixelup', 'next', 'Pricing page'),
        item('client', 'in_progress', 'Landing page copy'),
        item('client', 'next', 'Webflow access'),
      ),
      {
        problems: [],
        done: ['Logo exported'],
        inProgress: ['Homepage in build'],
        next: ['Pricing page'],
        need: ['Landing page copy', 'Webflow access'],
      },
    );
  });

  it('never calls what the client finished our work', () => {
    assert.deepStrictEqual(sorted(item('client', 'done', 'Copy is written')), { problems: [] });
  });

  it('shows what waits for their answer as in review, even when it is marked as theirs', () => {
    assert.deepStrictEqual(sorted(item('client', 'in_review', 'Logo options shared')), {
      problems: [],
      inReview: ['Logo options shared'],
    });
  });

  it('takes work out of review once they answered, whatever our notes still say', () => {
    const pages = item('pixelup', 'in_review', 'Six pages shared');
    assert.deepStrictEqual(sorted({ ...pages, heard: 'only the image swap is missing' }), { problems: [] });
    assert.deepStrictEqual(sorted({ ...pages, heard: 'None' }).inReview, ['Six pages shared']);
  });

  it('leaves out closed requests', () => {
    assert.deepStrictEqual(sorted(item('pixelup', 'closed', 'Security page images')), { problems: [] });
    assert.deepStrictEqual(sorted(item('client', 'closed', 'Security page images')), { problems: [] });
  });

  it('never counts a meeting or a new time for one as done', () => {
    assert.deepStrictEqual(
      sorted(
        item('pixelup', 'talk', 'Call moved to Wednesday'),
        item('pixelup', 'done', 'Moved to Wednesday', 'Meeting'),
        item('pixelup', 'done', 'We rescheduled to Wednesday', 'Weekly plan'),
        item('pixelup', 'done', 'This week’s call is moved', 'Schedule'),
      ),
      { problems: [] },
    );
    assert.deepStrictEqual(sorted(item('pixelup', 'done', 'Calling cards are drawn', 'Call cards')).done, [
      'Calling cards are drawn',
    ]);
  });

  it('refuses our own work told as if the client did it', () => {
    const { problems, inProgress } = sorted(item('pixelup', 'in_progress', "You're drafting the About page"));
    assert.match(problems.join(), /says the client does it, but it is marked as our work/);
    assert.strictEqual(inProgress, undefined);
    assert.deepStrictEqual(sorted(item('client', 'next', "You'll send the copy")).need, ["You'll send the copy"]);
  });

  it('refuses an item that does not say who does it or where it stands', () => {
    assert.match(sorted(item('', 'next', 'x')).problems.join(), /"Homepage" does not say who does it/);
    assert.match(sorted(item('pixelup', 'soon', 'x')).problems.join(), /"Homepage" has no state/);
  });
});

describe('what the designer has to fill in', () => {
  it('lists every gap once, dates to confirm included', () => {
    const text = "Logo [add link]. Blog [add link], by [confirm date]. [add what's next, and when]";
    assert.deepStrictEqual(gapsIn(text), ['[add link]', '[confirm date]', "[add what's next, and when]"]);
    assert.strictEqual(
      inputNeeded(text),
      "It needs your input first: fill in [add link], [confirm date] and [add what's next, and when]. [confirm date] is a date I only found in our internal channels.",
    );
    assert.strictEqual(inputNeeded('All set [draft]'), '');
  });
});
