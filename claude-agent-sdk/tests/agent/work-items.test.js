import assert from 'node:assert';
import { describe, it } from 'node:test';

import { gapsIn, inputNeeded } from '../../agent/draft-rules.js';
import { isOldNews, onlyTheirWord, saysTheSame, sortItems } from '../../agent/work-items.js';

/** @param {string} who @param {string} state @param {string} text @param {string} [work] */
const item = (who, state, text, work = 'Homepage') => ({ who, state, text, work, proof: 'the standup, Dec 21' });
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

  it('refuses an item nothing shows the source of', () => {
    const { problems, done } = sorted({ ...item('pixelup', 'done', 'Logo exported'), proof: ' ' });
    assert.match(problems.join(), /nothing shows where "Homepage" comes from/);
    assert.strictEqual(done, undefined);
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

describe('what is news', () => {
  /** @param {string} proof @param {Record<string, any>} [over] */
  const old = (proof, over = {}) => isOldNews(proof, { newsFrom: '2026-12-16', today: '2026-12-21', ...over });

  it('is not what an earlier update told, or what happened before the last one', () => {
    assert.strictEqual(old('Last update, Dec 15: logo iterations shared'), true);
    assert.strictEqual(old('Daksh (PIXELUP), client channel, Dec 18 update: shared the logo'), true);
    assert.strictEqual(old('Tuesday update, client channel: shared the logo'), true);
    assert.strictEqual(old('Monesh (PIXELUP), standup, Dec15: ticked'), true);
    assert.strictEqual(old('Monesh (PIXELUP), standup, Wed 2026-12-09 and Fri 2026-12-11: ticked'), true);
    assert.strictEqual(old('Monesh (PIXELUP), standup, Dec 15 and Thu Dec 17: ticked'), false);
    assert.strictEqual(old('Monesh (PIXELUP), standup: ticked'), false, 'no day, so nothing shows it is old');
  });

  it('on the day of the last update, leaves out only what we told them there', () => {
    assert.strictEqual(old('Daksh (PIXELUP), client channel, Dec 16: shared the logo'), true);
    assert.strictEqual(old('Monesh (PIXELUP), standup, Dec 16: ticked'), false);
    assert.strictEqual(old('Daksh (PIXELUP), client channel, Dec 16: shared it', { today: '2026-12-16' }), false);
  });

  it('counts again when the update looks back over the week', () => {
    assert.strictEqual(old('Last update, Dec 17: logo iterations shared', { retold: true }), false);
    assert.strictEqual(old('Last update, Dec 15: logo iterations shared', { retold: true }), true);
  });

  it('tells their word from ours', () => {
    assert.strictEqual(onlyTheirWord('Kim (client), client channel, Dec 15: shared a reference'), true);
    assert.strictEqual(onlyTheirWord('Kim (client) and Daksh (PIXELUP), client channel, Dec 15: agreed'), false);
  });

  it('sees the same thing said twice, and not two things about one page', () => {
    assert.strictEqual(saysTheSame('The smooth scrolling is gone', 'We removed smooth scrolling, it is gone'), true);
    assert.strictEqual(saysTheSame('Homepage: the hero has your copy', 'Homepage: the footer is rebuilt'), false);
  });
});
