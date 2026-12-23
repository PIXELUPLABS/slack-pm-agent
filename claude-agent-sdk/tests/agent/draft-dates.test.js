import assert from 'node:assert';
import { describe, it } from 'node:test';

import { confirmDates, datesIn } from '../../agent/draft-dates.js';

const TUESDAY = '2026-12-22';
/** @param {string} text @param {string} [from] */
const keys = (text, from = TUESDAY) => datesIn(text, from).flatMap((d) => d.keys);

describe('dates in a text', () => {
  it('reads the same day however it is written', () => {
    for (const said of ['Dec 25', '25th of December', 'Fri, Dec 25', '2026-12-25', 'on Friday', 'by the 25th']) {
      assert.deepStrictEqual(keys(`We share it ${said}`), ['2026-12-25'], said);
    }
    assert.deepStrictEqual(keys('before Christmas'), ['2026-12-25']);
    assert.deepStrictEqual(keys('tomorrow'), ['2026-12-23']);
    assert.deepStrictEqual(keys('Wednesday', '2026-12-21'), ['2026-12-23']);
    assert.deepStrictEqual(keys('Jan 4'), ['2027-01-04']);
  });

  it('knows weeks and months', () => {
    assert.deepStrictEqual(keys('next week'), ['week:2026-12-28']);
    assert.deepStrictEqual(keys('by the end of the week'), ['week:2026-12-21']);
    assert.deepStrictEqual(keys('in January'), ['month:0']);
  });

  it('leaves words, times and links alone', () => {
    assert.deepStrictEqual(keys('We sat down, the sun logo, may change, 10:30 PM, version 2'), []);
    assert.deepStrictEqual(keys('https://figma.com/design/friday-dec-25'), []);
  });
});

describe('dates the client was given', () => {
  const known = new Set(['2026-12-23', 'week:2026-12-28']);
  /** @param {string} text @param {boolean} [told] */
  const confirm = (text, told) => confirmDates(text, { known, today: TUESDAY, told });

  it('keeps those, and marks every other one', () => {
    assert.strictEqual(confirm("We'll share it on Wednesday"), "We'll share it on Wednesday");
    assert.strictEqual(confirm("We'll share it next week"), "We'll share it next week");
    assert.strictEqual(confirm("We'll share it before the 25th"), "We'll share it before the [confirm date]");
    assert.strictEqual(confirm("Ready before Friday's call"), 'Ready before [confirm date] call');
    assert.strictEqual(confirm('Ready Thursday or Friday'), 'Ready [confirm date]');
  });

  it('marks a date that was given for something else', () => {
    assert.strictEqual(confirm("We'll share it on Wednesday", false), "We'll share it on [confirm date]");
  });

  it('leaves the day something happened', () => {
    assert.strictEqual(confirm('We shared the files on Friday'), 'We shared the files on Friday');
    assert.strictEqual(confirm('Dec 18: files sent'), 'Dec 18: files sent');
  });
});
