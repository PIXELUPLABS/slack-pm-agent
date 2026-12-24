import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { isDraftThread } from '../../approvals/draft-record.js';
import { draftToEdit, openDrafts, saveEdit, sweepDrafts } from '../../approvals/draft-thread.js';
import { answerHandReplies, asMessage, postNote } from '../../approvals/hand-sent.js';
import { postToTeam, SILENCE_EVENT, silenceSettings, UPDATE_EVENT } from '../../schedules/draft-pipeline.js';
import { draftModel } from '../fixtures/draft-model.js';
import {
  BOT,
  CLIENT_CHANNEL,
  CONTACT,
  conventionsOf,
  DESIGNER,
  fakeSlack,
  INTERNAL,
  ist,
  said,
  TEAM,
} from '../fixtures/fake-slack.js';

const FOUNDER = 'U0FOUNDER1';
const COLLEAGUE = 'U0COLLEAG1';
const DRAFT = '*Acme update, Dec 22*\n\n*Next*\n• The homepage on Dec 29\n\n*Need from you:* Nothing right now';
const EDITED = DRAFT.replace('homepage', 'pricing page');
const quiet = { info: mock.fn(), error() {} };

/** A note and its draft, posted Tuesday at 9 PM. @param {{ answers?: any, text?: string, eventType?: string }} [over] */
async function setUp({ answers = {}, text = DRAFT, eventType = UPDATE_EVENT } = {}) {
  const slack = fakeSlack({});
  slack.users[FOUNDER] = { id: FOUNDER, team_id: TEAM, profile: { real_name: 'Arjun Sharma' } };
  slack.users[COLLEAGUE] = { id: COLLEAGUE, team_id: TEAM, profile: { real_name: 'Sam Lee' } };
  const conventions = {
    ...conventionsOf({}, { enabled: true }),
    client_sends: { live_clients: ['acme'], approvers: [FOUNDER] },
  };
  const settings = silenceSettings(conventions);
  const query = draftModel(answers);
  const open = () =>
    openDrafts({ client: slack.client, conventions, logger: quiet, now: () => slack.clock.now, query });
  slack.clock.now = ist('2026-12-22 21:00');
  const post = { client: slack.client, conventions, settings, channelId: INTERNAL, eventType };
  const payload = { client: 'acme', client_channel: CLIENT_CHANNEL, date: '2026-12-22' };
  const kind = eventType === UPDATE_EVENT ? 'ready' : 'alert';
  const note = await postNote({ ...post, text: 'Tuesday update is ready.', payload: { ...payload, kind } });
  slack.clock.now += 2000;
  const draft = await postToTeam({ ...post, ...asMessage(text), payload: { ...payload, kind: 'draft' } });
  const at = (/** @type {string} */ ts) => slack.store[INTERNAL].find((m) => m.ts === ts);
  return {
    slack,
    query,
    open,
    note,
    draft,
    at,
    text: () => at(draft).text,
    answers: (/** @type {string} */ under) =>
      slack.store[INTERNAL].filter((m) => m.thread_ts === under && m.user === BOT).map((m) => m.text),
    reply: async (
      /** @type {string} */ user,
      /** @type {string} */ under,
      /** @type {string} */ when,
      /** @type {string} */ body,
      listening = true,
    ) => {
      slack.clock.now = ist(when);
      slack.store[INTERNAL].push(said(user, when, body, { thread_ts: under }));
      if (listening) await answerHandReplies(await open(), { channelId: INTERNAL, rootTs: under });
    },
    tapEdit: async (user = DESIGNER, ts = note) =>
      draftToEdit(await open(), { channelId: INTERNAL, rootTs: ts, messageTs: ts, userId: user }),
    save: async (/** @type {string} */ body, { user = DESIGNER, rev = '0', was = DRAFT } = {}) =>
      saveEdit(await open(), {
        channelId: INTERNAL,
        rootTs: note,
        messageTs: note,
        userId: user,
        rev,
        was,
        text: body,
      }),
  };
}
const EDIT = { edit: { action: 'edit', text: EDITED, flag: '' } };

describe('a draft the designer sends by hand', () => {
  it('is a note with an Edit button, and the draft alone as plain text', async () => {
    const s = await setUp();
    const note = s.at(s.note);
    assert.deepStrictEqual(
      note.blocks.flatMap((/** @type {any} */ b) => b.elements?.map((/** @type {any} */ e) => e.action_id) || []),
      ['draft_edit', undefined],
    );
    assert.strictEqual(s.at(s.draft).blocks, undefined);
    assert.strictEqual(s.text(), DRAFT);
    for (const rootTs of [s.note, s.draft]) {
      assert.strictEqual(await isDraftThread({ client: s.slack.client, channelId: INTERNAL, rootTs }), true);
    }
  });

  it('changes where it stands when someone saves the form, and nothing reaches the client', async () => {
    for (const eventType of [UPDATE_EVENT, SILENCE_EVENT]) {
      const s = await setUp({ eventType });
      assert.deepStrictEqual(await s.tapEdit(), { text: DRAFT, rev: '0', sends: false });
      assert.strictEqual(await s.save(EDITED), '');
      assert.strictEqual(s.text(), EDITED);
      assert.strictEqual(s.at(s.draft).metadata.event_type, eventType);
      assert.strictEqual(s.at(s.draft).metadata.event_payload.date, '2026-12-22');
      assert.strictEqual(s.slack.store[INTERNAL].length, 2, 'no extra message');
      assert.strictEqual(s.slack.store[CLIENT_CHANNEL].length, 0);
      assert.deepStrictEqual(await s.tapEdit(FOUNDER), { text: EDITED, rev: '1', sends: false });
    }
  });

  it('is only for the lead designer and the approvers', async () => {
    const s = await setUp({ answers: EDIT });
    for (const user of [COLLEAGUE, CONTACT]) {
      assert.deepStrictEqual(await s.tapEdit(user), { reason: "You can't change this one." });
      assert.match(await s.save(EDITED, { user }), /can't change this one/);
      await s.reply(user, s.draft, '2026-12-22 21:10', 'make it the pricing page');
    }
    assert.strictEqual(s.text(), DRAFT);
    assert.strictEqual(s.query.mock.callCount(), 0);
  });

  it('never overwrites a change made while the form was open, and takes out tags', async () => {
    const s = await setUp();
    assert.strictEqual(await s.save(EDITED), '');
    assert.match(await s.save('Something else'), /changed while you were editing/);
    assert.strictEqual(s.text(), EDITED);
    assert.strictEqual(await s.save(`Hi <@${DESIGNER}> <!channel>, done`, { rev: '1' }), '');
    assert.strictEqual(s.text(), 'Hi Fahad , done');
    assert.match(await s.save('  ', { rev: '2' }), /nothing in it/);
    assert.match(await s.save('x'.repeat(10_001), { rev: '2' }), /at most 10000/);
  });

  it('changes when someone replies, under the note or under the draft', async () => {
    for (const where of /** @type {const} */ (['note', 'draft'])) {
      const s = await setUp({ answers: EDIT });
      await s.reply(FOUNDER, s[where], '2026-12-22 21:10', 'pricing page, not homepage');
      assert.strictEqual(s.text(), EDITED);
      assert.deepStrictEqual(s.answers(s[where]), ['Changed. The draft in the channel is up to date.']);
      // The same reply is never read twice.
      await answerHandReplies(await s.open(), { channelId: INTERNAL, rootTs: s[where] });
      assert.strictEqual(s.query.mock.callCount(), 1);
    }
  });

  it('takes "use this:" word for word, and goes back on "undo"', async () => {
    const s = await setUp();
    await s.reply(DESIGNER, s.draft, '2026-12-22 21:10', 'use this: All done, see [add link]');
    assert.strictEqual(s.text(), 'All done, see [add link]');
    assert.match(s.answers(s.draft)[0], /It still needs \[add link\]/);
    await s.reply(DESIGNER, s.draft, '2026-12-22 21:12', 'undo that please');
    assert.strictEqual(s.text(), DRAFT);
    assert.strictEqual(s.query.mock.callCount(), 0);
  });

  it('keeps taking changes when the text is long, and goes back when it can', async () => {
    const line = (/** @type {number} */ i) =>
      `• *Page ${i}:* ready, see <https://example.com/${i * 7919}|the “final” file>`;
    const long = Array.from({ length: 70 }, (_, i) => line(i)).join('\n');
    const s = await setUp();
    assert.strictEqual(await s.save(long), '');
    assert.strictEqual(await s.save(EDITED, { rev: '1', was: long }), '');
    await s.reply(DESIGNER, s.draft, '2026-12-22 21:12', 'undo');
    assert.deepStrictEqual(await s.tapEdit(), { text: long, rev: '3', sends: false });

    // Too much to remember: no way back, but it still knows which draft this is.
    const noise = Array.from({ length: 1400 }, (_, i) =>
      Math.sin(i + 1)
        .toString(36)
        .slice(3, 9),
    ).join('');
    assert.strictEqual(await s.save(noise, { rev: '3', was: long }), '');
    assert.strictEqual(await s.save(EDITED, { rev: '4', was: noise }), '');
    await s.reply(DESIGNER, s.draft, '2026-12-22 21:14', 'undo');
    assert.match(String(s.answers(s.draft).at(-1)), /no earlier version/);
    assert.strictEqual(s.text(), EDITED);
  });

  it('says that it does not send these, and says nothing to a reply that asks for nothing', async () => {
    const s = await setUp({ answers: { edit: { action: 'approve' } } });
    await s.reply(DESIGNER, s.draft, '2026-12-22 21:10', 'looks good, send it');
    assert.match(s.answers(s.draft)[0], /I don't send this one/);
    assert.strictEqual(s.slack.store[CLIENT_CHANNEL].length, 0);

    for (const where of /** @type {const} */ (['note', 'draft'])) {
      const other = await setUp();
      await other.reply(DESIGNER, other[where], '2026-12-22 21:10', 'thanks');
      await answerHandReplies(await other.open(), { channelId: INTERNAL, rootTs: other[where] });
      assert.deepStrictEqual(other.answers(other[where]), []);
      assert.strictEqual(other.query.mock.callCount(), 1);
      assert.strictEqual(other.text(), DRAFT);
      assert.ok(other.at(other.note).blocks, 'the note keeps its button');
    }
  });

  it('picks up replies missed while the bot was down, and reads a quiet thread once', async () => {
    const s = await setUp({ answers: EDIT });
    await s.reply(DESIGNER, s.note, '2026-12-22 21:10', 'pricing page', false);
    assert.strictEqual((await sweepDrafts(await s.open())).failed, 0);
    assert.strictEqual(s.text(), EDITED);
    await sweepDrafts(await s.open());
    const reads = s.slack.client.conversations.replies.mock.callCount();
    await sweepDrafts(await s.open());
    assert.strictEqual(s.slack.client.conversations.replies.mock.callCount(), reads);
    assert.strictEqual(s.query.mock.callCount(), 1);
  });

  it('keeps an update that is too long for a plain message in one message that can be changed', async () => {
    const long = `*Acme update*\n${Array.from({ length: 90 }, (_, i) => `• Page ${i} is ready for you to look at, with every change you asked for`).join('\n')}`;
    assert.ok(long.length > 4000);
    const s = await setUp({ text: long });
    assert.ok(s.at(s.draft).blocks.every((/** @type {any} */ b) => b.text.text.length <= 3000));
    assert.deepStrictEqual(await s.tapEdit(), { text: long, rev: '0', sends: false });
    assert.strictEqual(await s.save(EDITED, { was: long }), '');
    assert.strictEqual(s.text(), EDITED);
    assert.strictEqual(s.at(s.draft).blocks, undefined);
  });
});
