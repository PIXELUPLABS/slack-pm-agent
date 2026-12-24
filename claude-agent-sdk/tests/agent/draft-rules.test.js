import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  cleanDraftText,
  findClientName,
  forbiddenIn,
  ICONS,
  label,
  linesAboutClient,
  linksIn,
  offTone,
  privateIn,
  withIcon,
} from '../../agent/draft-rules.js';

const OTHERS = ['Reo', 'Reo.dev', 'Final', 'Fuse', 'Replay', 'Cypen', 'Abundant'];

/** @param {string} text @param {string[]} [links] */
const clean = (text, links = []) =>
  cleanDraftText(text, {
    allowedLinks: linksIn(links.join('\n')),
    nameOf: (id) => (id === 'U0DAKSH001' ? 'Daksh' : ''),
    labels: true,
  });

describe('cleaning a draft', () => {
  it('keeps a link the client channel already has, however it is written', () => {
    const links = ['<https://ultra.example/v1?a=1&amp;b=2|link>'];
    assert.match(clean('See https://ultra.example/v1?a=1&b=2.', links), /v1\?a=1&amp;b=2\.$/);
    assert.strictEqual(
      clean('See <https://ultra.example/v1?a=1&b=2|the site>', links),
      'See <https://ultra.example/v1?a=1&amp;b=2|the site>',
    );
  });

  it('replaces every other link with [add link]', () => {
    for (const url of [
      'https://figma.com/design/internal',
      '<https://figma.com/design/internal|the file>',
      'figma.com/design/internal',
      'https://ultra.example/v1/internal',
    ]) {
      const text = clean(`See ${url}`, ['https://ultra.example/v1']);
      assert.ok(!/figma\.com|internal/.test(text), text);
      assert.ok(text.includes('[add link]'), text);
    }
  });

  it('removes pings and code blocks, and uses Slack bold and bullets', () => {
    const text = clean('```\n<!channel> Update from <@U0DAKSH001>:\n**Done:**\n- Logo @here\n<!subteam^S1>```');
    assert.ok(!/<[@!]|@here|```|\*\*/.test(text), text);
    assert.match(text, /from Daksh/);
    assert.match(text, /^\*Done:\*\n• Logo$/m);
  });

  it('takes out exclamation marks and the emoji of the model: code adds the icons', () => {
    assert.strictEqual(clean('The logo is done! :rocket: 🚀 :white_check_mark:'), 'The logo is done.');
    assert.match(clean('See https://ultra.example/a!b now', ['https://ultra.example/a!b']), /a!b now$/);
  });
});

describe('what a client must not read', () => {
  it('rejects money, hours and other clients', () => {
    assert.deepStrictEqual(forbiddenIn('That is $500 more.', OTHERS), ['it mentions money']);
    assert.deepStrictEqual(forbiddenIn('That is 5 lakh INR.', OTHERS), ['it mentions money']);
    assert.deepStrictEqual(forbiddenIn('We spent 12 hours on it.', OTHERS), ['it mentions hours']);
    assert.deepStrictEqual(forbiddenIn('We were busy with Cypen.', OTHERS), ['it mentions another client']);
    assert.deepStrictEqual(forbiddenIn('We were busy with Replay.', OTHERS), ['it mentions another client']);
  });

  it('knows the Pricing page from a price, also in a list of pages', () => {
    for (const text of [
      'The pricing page is built',
      'The copy for Company and Pricing',
      'Pricing, Blog and Contact are next',
    ]) {
      assert.deepStrictEqual(privateIn(text), [], text);
    }
    for (const text of ['Our pricing changed', 'We agreed on the scope and pricing', 'Pricing is higher now']) {
      assert.deepStrictEqual(privateIn(text), ['it mentions payments, prices or contracts'], text);
    }
  });

  it('does not mistake everyday words for clients', () => {
    assert.deepStrictEqual(forbiddenIn('The final copy is in and you can replay the animation.', OTHERS), []);
    assert.deepStrictEqual(forbiddenIn('*Done:*\n• Final logo files', OTHERS), []);
  });
});

describe('the tone of an update', () => {
  it('catches apologies, filler, hype and claims nothing can prove', () => {
    for (const text of [
      'Just checking in on the copy.',
      'Sorry for the delay on the logo.',
      'Unfortunately, the build broke.',
      'The site is on track.',
      'An exciting new homepage.',
    ]) {
      assert.strictEqual(offTone(text).length, 1, text);
    }
    assert.deepStrictEqual(offTone('An exciting week'), ['it sounds like hype ("exciting")']);
    assert.deepStrictEqual(offTone('The homepage moved from wireframe to design.'), []);
  });

  it('puts the icon at the end of the line, and leaves a name that is an address plain', () => {
    assert.strictEqual(withIcon('The logo is final.', ':soon:'), 'The logo is final :soon:');
    assert.strictEqual(withIcon('The logo is with you.', ICONS.inReview), 'The logo is with you', 'none for a review');
    assert.strictEqual(label('Logo'), '*Logo:*');
    assert.strictEqual(label('Ultra.cc'), 'Ultra.cc:');
  });
});

describe('linesAboutClient', () => {
  // The shapes the team really uses in #daily-updates.
  const headers = [
    '*Items | PVX: `P0 | ETA:3PM`*',
    '• Refine the Halftone Generator tool',
    '*Items | Replay: `P2`*',
    '• Make variations of the logo',
    '_Items | *Final*:_ *`P1 | ETA: TBD`*',
    '• New logo explorations',
    '*Comprehensive update in thread* :thread:',
  ].join('\n');
  const nested = [
    'Items:',
    '• *Replay `P0 | ETA: EOD`*',
    '    ◦ Share the case study',
    '• Growth *`P1`*',
    '    ◦ Do the final changes in ultra brand book',
    '    ◦ Publish industry pages',
  ].join('\n');
  const blocks = [
    'Comprehensive update',
    '```Ultra.SH',
    'Where we are',
    '- Inner pages done',
    '',
    'Next plan',
    '- Create the Ultra.cc website```',
    '```Fuse',
    'Where we are',
    '- Client wants hero changes',
    'Next plan',
    '- Send an update```',
    'Back tomorrow',
  ].join('\n');

  it('keeps the section under "Items | Client"', () => {
    assert.strictEqual(
      linesAboutClient(headers, ['Replay'], ['PvX', 'Final']),
      '*Items | Replay: `P2`*\n• Make variations of the logo',
    );
    assert.strictEqual(
      linesAboutClient(headers, ['Final'], ['PvX', 'Replay']),
      '_Items | *Final*:_ *`P1 | ETA: TBD`*\n• New logo explorations',
    );
  });

  it('keeps nested bullets, and single lines naming the client elsewhere', () => {
    assert.strictEqual(
      linesAboutClient(nested, ['Replay'], ['Ultra', 'Final']),
      '• *Replay `P0 | ETA: EOD`*\n    ◦ Share the case study',
    );
    assert.strictEqual(
      linesAboutClient(nested, ['Ultra'], ['Replay', 'Final']),
      '    ◦ Do the final changes in ultra brand book',
    );
    assert.strictEqual(linesAboutClient(nested, ['Final'], ['Replay', 'Ultra']), '', '"final changes" is not Final');
  });

  it('keeps a whole code block, and nothing from the next one', () => {
    assert.strictEqual(
      linesAboutClient(blocks, ['Ultra'], ['Fuse']),
      'Ultra.SH\nWhere we are\n- Inner pages done\nNext plan\n- Create the Ultra.cc website',
    );
    assert.strictEqual(
      linesAboutClient(blocks, ['Fuse'], ['Ultra']),
      'Fuse\nWhere we are\n- Client wants hero changes\nNext plan\n- Send an update',
    );
  });

  it('never passes on a line about another client', () => {
    const text = '• Ultra\n    ◦ Reuse the Cypen hero\n    ◦ Share the logo\n• Cypen\n    ◦ Make it look like Ultra';
    assert.strictEqual(linesAboutClient(text, ['Ultra'], ['Cypen']), '• Ultra\n    ◦ Share the logo');
  });
});

describe('findClientName', () => {
  it('matches names as whole words, in any case', () => {
    assert.strictEqual(findClientName('PVX logo', ['PvX']), 'PvX');
    assert.strictEqual(findClientName('SunsetHQ redirects', ['Sunset HQ']), 'Sunset HQ');
    assert.strictEqual(findClientName('a stereo mix', ['Reo']), null);
  });
});
