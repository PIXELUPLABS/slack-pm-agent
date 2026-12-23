import assert from 'node:assert';
import { describe, it } from 'node:test';

import { findCallClient } from '../../schedules/call-matching.js';

/** @param {string} name @param {string[]} [aliases] @param {string[]} [email_domains] @returns {any} */
const client = (name, aliases = [], email_domains = []) => ({ name, aliases, email_domains });
const CLIENTS = {
  replay: client('Replay', ['Sunset'], ['replay.ai', 'sunsethq.com']),
  reo: client('Reo', ['Reo.dev'], ['reo.dev']),
  final: client('Final', [], ['final.ai']),
  fuse: client('Fuse', ['Fuse AI'], ['tryfuse.ai']),
  ultra: client('Ultra', [], ['usbx.me']),
};
/** @param {string} title @param {string[]} [emails] */
const find = (title, emails) => findCallClient(CLIENTS, { title, emails });

describe('findCallClient', () => {
  it('goes by who was on the call first, whatever the title says', () => {
    assert.strictEqual(find('Landing Page Feedback', ['lead@pixelup.in', 'mira@reo.dev']), 'reo');
    assert.strictEqual(find('Final PIXELUPLABS - Check In', ['omar@final.ai']), 'final');
    assert.strictEqual(find('Ultra ideas', ['Someone@ReplaY.ai']), 'replay');
  });

  it('goes by the title when there are no attendees', () => {
    assert.strictEqual(find('Quick Sync: Sunset Feedback Update'), 'replay');
    assert.strictEqual(find('Replay (Sunset) <> PIXELUP : Weekly Review'), 'replay');
    assert.strictEqual(find('Ultra.sh <> PIXELUPLABS - Check In'), 'ultra');
    assert.strictEqual(find('Fuse PIXELUPLABS'), 'fuse');
  });

  it('does not take the word "final" for the client', () => {
    for (const title of ['Final <> PIXELUPLABS - Check In', 'PIXELUP x Final', 'Final: logo review', 'Final']) {
      assert.strictEqual(find(title), 'final', title);
    }
    for (const title of ['Final logo review', 'Homepage final check', 'PIXELUP final review']) {
      assert.strictEqual(find(title), null, title);
    }
  });

  it('never guesses: no name, part of a word, or two clients at once', () => {
    assert.strictEqual(find('12/19/2026-Meeting'), null);
    assert.strictEqual(find('Stereo mix review'), null);
    assert.strictEqual(find('Ultra and Fuse sync'), null);
    assert.strictEqual(find('Joint call', ['a@reo.dev', 'b@usbx.me']), null);
    assert.strictEqual(find('Reo joint call', ['a@reo.dev', 'b@usbx.me']), 'reo');
  });

  it('does not match a lookalike domain', () => {
    assert.strictEqual(find('Sync', ['a@notreo.dev', 'b@reo.dev.example.com']), null);
  });
});
