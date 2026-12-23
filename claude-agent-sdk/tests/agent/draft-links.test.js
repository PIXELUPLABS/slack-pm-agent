import assert from 'node:assert';
import { describe, it } from 'node:test';

import { askForLink, hasLink, linkWords, withLinks, withoutAddresses } from '../../agent/draft-links.js';

const A = 'https://figma.com/design/a?node-id=1-2&t=x';
const B = 'https://claude.ai/artifact/b';
const SHOWN = 'https://figma.com/design/a?node-id=1-2&amp;t=x';
const allowed = new Set([A, B]);

describe('links on the words they belong to', () => {
  it('puts each link on its words, as the text spells them', () => {
    const links = [
      { words: 'texture generator', url: A },
      { words: 'Halftone Generator.', url: `<${B}|x>` },
    ];
    assert.strictEqual(
      withLinks('We shared the Texture Generator and Halftone Generator.', links, allowed),
      `We shared the <${SHOWN}|Texture Generator> and <${B}|Halftone Generator>.`,
    );
  });

  it('finds a name that shares its noun with the next one', () => {
    const links = [
      { words: 'Halftone generators', url: B },
      { words: 'Texture generators', url: A },
    ];
    assert.strictEqual(
      withLinks('We shared the Texture and Halftone generators.', links, allowed),
      `We shared the <${SHOWN}|Texture> and <${B}|Halftone generators>.`,
    );
  });

  it('puts the link after the line when its words are not in it, are too long, or look like an address', () => {
    assert.strictEqual(
      withLinks('The logo is final.', [{ words: 'brand file', url: B }], allowed),
      `The logo is final (<${B}|brand file>).`,
    );
    for (const words of ['', undefined, 'figma.com/design', 'logo'.repeat(20), 'og']) {
      assert.strictEqual(
        withLinks('The logo is final.', [{ words, url: B }], allowed),
        `The logo is final (<${B}|link>).`,
      );
    }
  });

  it('never puts a link inside another link or a gap', () => {
    const line = `The <${B}|logo page> is final [add logo date]`;
    assert.strictEqual(withLinks(line, [{ words: 'logo', url: A }], allowed), `${line} (<${SHOWN}|link>)`);
  });

  it('asks for a link the client was not sent, once, and never shows it', () => {
    const links = [{ words: 'logo', url: 'https://figma.com/design/internal' }, 'the staging site'];
    assert.strictEqual(withLinks('The logo is final.', links, allowed), 'The logo is final [add link].');
    assert.strictEqual(askForLink('Done [add link]'), 'Done [add link]');
  });

  it('reads an empty answer as no link', () => {
    for (const links of [undefined, [], '', 'None', [{ words: 'logo', url: '' }], [null]]) {
      assert.strictEqual(withLinks('The logo is final.', links, allowed), 'The logo is final.');
    }
  });

  it('leaves out a link without a place, in a whole text', () => {
    const text = 'Hi team\n• The logo is final';
    assert.strictEqual(linkWords(text, [{ words: 'icons', url: B }], allowed), text);
    assert.strictEqual(linkWords(text, [{ words: 'logo', url: B }], allowed), `Hi team\n• The <${B}|logo> is final`);
  });

  it('knows whether a text has a link, and how it reads without the address', () => {
    assert.ok(hasLink(`see <${B}|this>`) && hasLink('see [add link]') && !hasLink('see [add date]'));
    assert.strictEqual(withoutAddresses(`The <${B}|logo> is final`), 'The logo is final');
  });
});
