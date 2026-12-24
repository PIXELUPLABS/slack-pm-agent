import assert from 'node:assert';
import { describe, it } from 'node:test';

import { fromRichText, toRichText } from '../../approvals/draft-richtext.js';

const UPDATE = `*Acme update, Dec 22*

*Done since Friday*
• *Logo:* Final files are in <https://figma.com/design/a_b?node-id=1&amp;t=2|the Figma file> :white_check_mark:
    ◦ <https://acme.com/home|Home> ✅
    ◦ Pricing &amp; plans
• *<https://acme.com|Site>:* live

*See it here:* [add link]

*Next*
• We'll share v2 at 10:30:45 on Dec 29

*Need from you:* Nothing right now`;

/** @param {any[]} elements */
const box = (...elements) => ({ type: 'rich_text', elements });
/** @param {any[]} elements */
const para = (...elements) => ({ type: 'rich_text_section', elements });
/** @param {string} text @param {any} [style] */
const words = (text, style) => ({ type: 'text', text, ...(style && { style }) });

describe('a draft in the Edit form', () => {
  it('comes back word for word when nothing was changed', () => {
    for (const text of [
      UPDATE,
      "Hey team, quick update:\n• The logo is final.\n• Next, we're on the _homepage_.",
      'One\n\n• a\n\n• b\nlast line',
      '• only a bullet',
      '2*3*4 and snake_case_name, https://acme.com/a_b_c, <https://acme.com>',
      '~old~ `code` *_both_*',
    ]) {
      assert.strictEqual(fromRichText(toRichText(text)), text);
    }
  });

  it('shows formatting instead of the marks behind it', () => {
    const { elements } = /** @type {any} */ (toRichText(UPDATE));
    assert.deepStrictEqual(elements[0].elements[0], words('Acme update, Dec 22', { bold: true }));
    const lists = elements.filter((/** @type {any} */ e) => e.type === 'rich_text_list');
    assert.deepStrictEqual(
      lists.slice(0, 3).map((/** @type {any} */ l) => [l.indent, l.elements.length]),
      [
        [0, 1],
        [1, 2],
        [0, 1],
      ],
    );
    assert.deepStrictEqual(lists[0].elements[0].elements.slice(-3), [
      { type: 'link', url: 'https://figma.com/design/a_b?node-id=1&t=2', text: 'the Figma file' },
      words(' '),
      { type: 'emoji', name: 'white_check_mark' },
    ]);
    assert.deepStrictEqual(lists[1].elements[1].elements, [words('Pricing & plans')]);
  });

  it('reads what people do in the box: lists, numbers, and bold over a link or a line break', () => {
    const bold = { bold: true };
    const text = fromRichText(
      box(
        para(words('Done ', bold), { type: 'link', url: 'https://a.co/x', text: 'here', style: bold }, words(' now')),
        { type: 'rich_text_list', style: 'ordered', indent: 0, elements: [para(words('one')), para(words('two'))] },
        para(words('\nfirst\nsecond ', bold), words('end <b>')),
        { type: 'rich_text_quote', elements: [words('they said\nyes')] },
      ),
    );
    assert.strictEqual(
      text,
      '*Done <https://a.co/x|here>* now\n1. one\n2. two\n\n*first*\n*second* end &lt;b&gt;\n> they said\n> yes',
    );
  });

  it('leaves tags visible, so they can be taken out, and never makes a link to anything but a web or mail address', () => {
    assert.strictEqual(
      fromRichText(
        box(
          para({ type: 'user', user_id: 'U1' }, words(' '), { type: 'broadcast', range: 'channel' }, words(' '), {
            type: 'link',
            url: 'javascript:alert(1)',
            text: 'click',
          }),
        ),
      ),
      '<@U1> <!channel> click',
    );
  });

  it('is empty when the box is', () => {
    assert.strictEqual(fromRichText(undefined), '');
    assert.strictEqual(fromRichText(box(para(words('  \n')))), '');
  });
});
