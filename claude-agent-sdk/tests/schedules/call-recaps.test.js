import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

import { resetCallRecapMemory, runCallRecaps } from '../../schedules/call-recaps.js';
import {
  CLIENT_CHANNEL,
  conventionsOf,
  DESIGNER,
  fakeSlack,
  INTERNAL,
  ist,
  TEST_CHANNEL,
  tsOf,
} from '../fixtures/fake-slack.js';

const TLDV = 'C0TLDVCHAN';
const SALES = 'C0SALESCHN';
const DAILY = 'C0DAILYUPD';
const OLDER_INTERNAL = 'C0CROSSINT';
const FOUNDER = 'U0FOUNDER1';
const quiet = { info() {}, error() {} };

/** @param {Record<string, any>} [over] - Changes to silence_alerts. */
function conventionsWith(over = {}) {
  const c = conventionsOf(over);
  c.silence_alerts.clients.acme.email_domains = ['acme.com'];
  return {
    ...c,
    clients: { crossword: { display_name: 'Crossword', internal_channel_id: OLDER_INTERNAL } },
    call_recaps: { enabled: true, also_tag: [FOUNDER] },
    meeting_transcripts: {
      channel_id: 'C0OLDNOTES',
      enabled: false,
      standup_channel_id: DAILY,
      internal_email_domains: ['pixelup.in'],
      ignore_title_patterns: ['all hands'],
    },
    tldv_sales_threads: { tldv_channel_id: TLDV, sales_channel_id: SALES },
  };
}

/** Who was invited to a meeting, by its id in tl;dv. @type {Record<string, string[]>} */
const invited = {};
let calls = 0;
const invitees = async (/** @type {string} */ id) => invited[id] || [];

const NOTES =
  '_*Action items*_\n• Send more logo options to the team this week <https://tldv.io/app/meetings/ID?t=274|04:34 >\n• Web direction is approved\n• Launch planned for January';
/**
 * A tl;dv post about a call. Its Slack post never says who was invited.
 * @param {string} when @param {string} title @param {{ emails?: string[], notes?: string }} [over]
 */
const tldv = (when, title, { emails = [], notes = NOTES } = {}) => {
  const id = (++calls).toString(16).padStart(24, '0');
  invited[id] = emails;
  return {
    type: 'message',
    user: 'U0TLDVBOT1',
    bot_id: 'B0TLDV',
    ts: tsOf(ist(when)),
    text: `*${title}*\n\n${notes.replaceAll('ID', id)}\n<https://tldv.io/app/meetings/${id}|View recording>`,
  };
};

/** @param {{ tldv?: any[], sales?: any[] }} posts */
function workspace(posts) {
  const slack = fakeSlack({ [DAILY]: [], [OLDER_INTERNAL]: [], [TLDV]: posts.tldv || [], [SALES]: posts.sales || [] });
  slack.channels.push(
    { id: DAILY, name: 'daily-updates', is_member: true },
    { id: OLDER_INTERNAL, name: 'crossword-internal', is_member: true },
    { id: TLDV, name: 'tldv-channel', is_member: true },
    { id: SALES, name: 'sales', is_member: true },
  );
  slack.users[FOUNDER] = { id: FOUNDER, team_id: 'T0PIXELUP1', profile: { real_name: 'Arjun Sharma' } };
  return slack;
}

/** A model that answers each of the questions. @param {Record<string, any>} [over] @param {() => void} [during] */
const model = (over = {}, during = () => {}) =>
  mock.fn(async function* (/** @type {any} */ { options }) {
    during();
    const asks = options.systemPrompt;
    if (asks.includes('CONCISE internal recap')) {
      const text = '*Crossword* recap';
      yield { type: 'assistant', message: { content: [{ type: 'text', text }] } };
      return;
    }
    const answer = asks.includes('internal notes')
      ? {
          asked: ['Logo options'],
          goals: [],
          retainer: [{ text: 'January launch', future_work: 'Launch video', at: '04:34' }],
          watch: [],
        }
      : { summary: ['Web direction approved.'], pixelup: over.pixelup || ['Share logo options'], next_call: '' };
    yield { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(answer) }] } };
  });

/** @param {ReturnType<typeof workspace>} slack @param {string} when @param {Record<string, any>} [over] */
function sweep(slack, when, over = {}) {
  slack.clock.now = ist(when);
  return runCallRecaps({
    client: slack.client,
    logger: quiet,
    conventions: conventionsWith(),
    now: () => ist(when),
    query: /** @type {any} */ (model()),
    invitees,
    ...over,
  });
}
/** @param {ReturnType<typeof workspace>} slack @returns {any[]} */
const posts = (slack) => slack.client.chat.postMessage.mock.calls.map((/** @type {any} */ c) => c.arguments[0]);
const WITH_CLIENT = ['lead@pixelup.in', 'omar@acme.com'];
const CHECK_IN = tldv('2026-12-19 22:42', 'Acme &lt;&gt; PIXELUPLABS - Check In', { emails: WITH_CLIENT });

beforeEach(() => resetCallRecapMemory());

describe('recapping a call', () => {
  it('posts the notes, tagging the designer and the founder, then the client recap alone', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    assert.deepStrictEqual((await sweep(slack, '2026-12-19 22:53')).failed, []);
    const [notes, recap, ...rest] = posts(slack);
    assert.strictEqual(rest.length, 0);
    assert.deepStrictEqual([notes.channel, recap.channel], [INTERNAL, INTERNAL]);
    assert.ok(
      notes.text.startsWith(
        `<@${DESIGNER}> <@${FOUNDER}> Notes from today's Acme call. The client recap is below. Edit it if needed and send it today.\n\n*What they asked for:*\n• Logo options`,
      ),
      notes.text,
    );
    assert.ok(recap.text.startsWith('Hi team, thanks for today. Quick recap:\n\n*Short summary*'));
    assert.ok(!/January|launch/i.test(recap.text), 'retainer cues stay in the notes');
  });

  it('in a dry run posts only in the test channel, with names as plain text', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    await sweep(slack, '2026-12-19 22:53', { conventions: conventionsWith({ dry_run: true }) });
    assert.ok(posts(slack).length === 2 && posts(slack).every((p) => p.channel === TEST_CHANNEL));
    assert.match(posts(slack)[0].text, /^@Fahad @Arjun Notes from today's Acme call\./);
    assert.ok(posts(slack).every((p) => !/<[@#!]/.test(p.text)));
  });

  it('tags people for real in the test channel once test_tags is on', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    await sweep(slack, '2026-12-19 22:53', { conventions: conventionsWith({ dry_run: true, test_tags: true }) });
    const [notes, recap] = posts(slack);
    assert.ok(posts(slack).every((p) => p.channel === TEST_CHANNEL));
    assert.match(notes.text, /^<@U[A-Z0-9]+> <@U[A-Z0-9]+> Notes from today's Acme call\./);
    assert.ok(!/<[@!]/.test(recap.metadata.event_payload.text), 'the client text never tags anyone');
  });

  it('puts the client recap up for the lead designer’s approval once the client is live', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    const conventions = { ...conventionsWith(), client_sends: { live_clients: ['acme'] } };
    await sweep(slack, '2026-12-19 22:53', { conventions });
    const [notes, recap] = posts(slack);
    assert.match(notes.text, /Reply in its thread with changes, or approve it and I'll send it\./);
    assert.match(recap.text, /^Client recap for <#C0ACMECLNT>\. It still needs \[add date\]/);
    const { status, kind, text } = recap.metadata.event_payload;
    assert.deepStrictEqual([status, kind], ['waiting', 'recap']);
    assert.ok(text.startsWith('Hi team, thanks for today.'));
    resetCallRecapMemory();
    await sweep(slack, '2026-12-19 23:05', { conventions });
    assert.strictEqual(posts(slack).length, 2, 'and is not repeated');
  });

  it('leaves out a call with a client kept out of the test, without calling it unmatched', async () => {
    const slack = workspace({ tldv: [CHECK_IN, tldv('2026-12-19 22:43', 'Acme site review')] });
    const conventions = conventionsWith({ dry_run: true, test_clients: ['someone'] });
    const result = await sweep(slack, '2026-12-19 23:05', { conventions });
    assert.strictEqual(posts(slack).length, 0);
    assert.ok(result.skipped.every((s) => s.reason === 'kept out of this test') && result.skipped.length === 2);
  });

  it('waits 10 minutes, and for the notes themselves', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    await sweep(slack, '2026-12-19 22:50');
    assert.strictEqual(posts(slack).length, 0);
    const bare = workspace({ tldv: [tldv('2026-12-19 22:42', 'Acme check in', { notes: '' })] });
    assert.deepStrictEqual((await sweep(bare, '2026-12-19 23:10')).failed, []);
    assert.strictEqual(posts(bare).length, 0);
  });

  it('never repeats a recap, even after a restart', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    await sweep(slack, '2026-12-19 22:53');
    await sweep(slack, '2026-12-19 22:55');
    resetCallRecapMemory();
    const query = model();
    await sweep(slack, '2026-12-19 22:57', { query });
    assert.strictEqual(posts(slack).length, 2);
    assert.strictEqual(query.mock.callCount(), 0, 'it does not write one to find out');
  });

  it('posts nothing when another copy of the bot got there first', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    const theirs = { client: 'acme', sources: `tldv:${CHECK_IN.ts}`, kind: 'notes', recap: 'no' };
    const metadata = { event_type: 'client_call_recap', event_payload: theirs };
    const query = model({}, () => {
      if (slack.store[INTERNAL].length) return;
      slack.store[INTERNAL].push({ type: 'message', bot_id: 'B1', ts: tsOf(ist('2026-12-19 22:53')), metadata });
    });
    await sweep(slack, '2026-12-19 22:53', { query });
    assert.strictEqual(posts(slack).length, 0);
  });

  it('posts the client recap it still owes when it stopped between the two messages', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    await sweep(slack, '2026-12-19 22:53');
    slack.store[INTERNAL].pop();
    resetCallRecapMemory();
    await sweep(slack, '2026-12-19 22:55');
    assert.match(posts(slack)[2].text, /^Hi team/);
    await sweep(slack, '2026-12-19 22:57');
    assert.strictEqual(posts(slack).length, 3);
  });

  it('asks the designer to write it when no recap is safe to show', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    await sweep(slack, '2026-12-19 22:53', { query: model({ pixelup: ['Collect the payment'] }) });
    assert.strictEqual(posts(slack).length, 1);
    assert.match(posts(slack)[0].text, /couldn't write a safe client recap this time: it mentions payments/);
    assert.ok(!posts(slack)[0].text.includes('Collect the payment'));
  });

  it('refuses to post in a client channel, whatever config says', async () => {
    const conventions = conventionsWith();
    conventions.silence_alerts.clients.acme.internal_channel = CLIENT_CHANNEL;
    const slack = workspace({ tldv: [CHECK_IN] });
    const { failed } = await sweep(slack, '2026-12-19 22:53', { conventions });
    assert.match(failed[0].reason, /client channel/);
    assert.strictEqual(posts(slack).length, 0);
  });

  it('gives up on a call after three tries', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    slack.client.chat.postMessage = mock.fn(async () => {
      throw new Error('internal_error');
    });
    for (const at of ['22:53', '22:55', '23:04', '23:15', '23:26', '23:37']) await sweep(slack, `2026-12-19 ${at}`);
    assert.strictEqual(slack.client.chat.postMessage.mock.callCount(), 3);
  });
});

describe('which client a call was with', () => {
  it('goes by who was invited, when the title names nobody', async () => {
    const slack = workspace({ tldv: [tldv('2026-12-19 12:54', '12/19/2026-Meeting', { emails: WITH_CLIENT })] });
    const { recaps, unmatched } = await sweep(slack, '2026-12-19 13:10');
    assert.deepStrictEqual([recaps.map((r) => r.key), unmatched], [['acme'], []]);
  });

  it('does not take a call for internal when only the organizer is listed', async () => {
    const emails = ['lead@pixelup.in'];
    const slack = workspace({
      tldv: [
        tldv('2026-12-19 12:00', 'Acme quick call', { emails }),
        tldv('2026-12-19 12:54', '12/19/2026-Meeting', { emails }),
      ],
    });
    const { recaps, unmatched } = await sweep(slack, '2026-12-19 13:10');
    assert.deepStrictEqual([recaps.map((r) => r.key), unmatched.length], [['acme'], 1]);
  });

  it('goes by the title when tl;dv is not connected or does not answer', async () => {
    for (const ask of [
      async () => [],
      async () => {
        throw new Error('tl;dv said 500');
      },
    ]) {
      resetCallRecapMemory();
      const slack = workspace({ tldv: [CHECK_IN] });
      const { recaps } = await sweep(slack, '2026-12-19 22:53', { invitees: ask });
      assert.deepStrictEqual(
        recaps.map((r) => r.key),
        ['acme'],
      );
    }
  });

  it('writes from the tl;dv notes, and links a cue to its moment for the team only', async () => {
    const query = model();
    const slack = workspace({ tldv: [CHECK_IN] });
    await sweep(slack, '2026-12-19 22:53', { query });
    const { prompt } = query.mock.calls[0].arguments[0];
    assert.ok(prompt.includes('Web direction is approved') && prompt.includes('[04:34]'), prompt);
    assert.match(
      posts(slack)[0].text,
      /January launch \(<https:\/\/tldv\.io\/app\/meetings\/[a-f0-9]{24}\?t=274\|04:34>\)/,
    );
    assert.ok(!posts(slack)[1].text.includes('tldv'));
  });

  it('keeps two calls with one client apart', async () => {
    const slack = workspace({
      tldv: [tldv('2026-12-19 11:00', 'Acme brand workshop'), tldv('2026-12-19 11:40', 'Acme site review')],
    });
    assert.strictEqual((await sweep(slack, '2026-12-19 12:00')).recaps.length, 2);
  });
});

describe('a client on pause', () => {
  it('gets no recap, also when it is on the older list, and is not called unmatched', async () => {
    const slack = workspace({ tldv: [CHECK_IN] });
    const conventions = /** @type {any} */ (conventionsWith());
    conventions.silence_alerts.clients.acme.active = false;
    conventions.clients.acme = { display_name: 'Acme', internal_channel_id: OLDER_INTERNAL };
    const { recaps, short, unmatched, skipped } = await sweep(slack, '2026-12-19 22:53', { conventions });
    assert.deepStrictEqual([recaps, short, unmatched, posts(slack)], [[], [], [], []]);
    assert.deepStrictEqual(
      skipped.map((s) => s.reason),
      ['a client on pause'],
    );
  });
});

describe('a client only on the older list', () => {
  const call = tldv('2026-12-19 10:40', 'Crossword &lt;&gt; PIXELUPLABS - Check In');

  it('gets one short recap for the team, in its internal channel', async () => {
    const slack = workspace({ tldv: [call] });
    assert.deepStrictEqual((await sweep(slack, '2026-12-19 11:00')).failed, []);
    resetCallRecapMemory();
    await sweep(slack, '2026-12-19 11:10');
    assert.deepStrictEqual(
      posts(slack).map((p) => [p.channel, p.text]),
      [[OLDER_INTERNAL, '*Crossword* recap']],
    );
  });

  it('gets it in the test channel during a dry run', async () => {
    const slack = workspace({ tldv: [call] });
    await sweep(slack, '2026-12-19 11:00', { conventions: conventionsWith({ dry_run: true }) });
    assert.deepStrictEqual(
      posts(slack).map((p) => p.channel),
      [TEST_CHANNEL],
    );
  });
});

describe('calls that get no recap', () => {
  it('skips standups, internal calls and sales calls', async () => {
    const slack = workspace({
      tldv: [
        tldv('2026-12-19 09:50', 'Daily Standup | Pixel Up'),
        tldv('2026-12-19 09:55', 'Acme Daily Standup', { emails: WITH_CLIENT }),
        tldv('2026-12-19 10:00', 'Design sync', { emails: ['lead@pixelup.in', 'second@pixelup.in'] }),
        tldv('2026-12-19 10:20', 'All Hands'),
        tldv('2026-12-19 10:30', '45 Min Discovery Call between Daksh and Dennis'),
      ],
    });
    const { skipped, unmatched, recaps } = await sweep(slack, '2026-12-19 11:00');
    assert.deepStrictEqual([skipped.length, unmatched.length, recaps.length], [5, 0, 0]);
    assert.strictEqual(posts(slack).length, 0);
  });

  it('skips a call booked in #sales, even when the title does not say so', async () => {
    const booking = [
      ':calendar: A call was booked',
      '*Your name*\nRohit Mehra',
      '*Business Name*\nTridentix',
      '*Time*\nSat, 19 Dec, 2026, 10:00 am IST',
    ].join('\n');
    const slack = workspace({
      tldv: [tldv('2026-12-19 10:35', 'Rohit Mehra x Daksh')],
      sales: [{ type: 'message', bot_id: 'B0LEADS', ts: tsOf(ist('2026-12-17 12:00')), text: booking }],
    });
    const { skipped, unmatched } = await sweep(slack, '2026-12-19 11:00');
    assert.deepStrictEqual([skipped.map((s) => s.reason), unmatched], [['a sales call booked in #sales'], []]);
  });

  it('says so once, under the tl;dv post, when the title names nobody', async () => {
    const slack = workspace({ tldv: [tldv('2026-12-19 12:54', '12/19/2026-Meeting')] });
    await sweep(slack, '2026-12-19 13:10');
    resetCallRecapMemory();
    await sweep(slack, '2026-12-19 13:20');
    const [reply, ...rest] = posts(slack);
    assert.strictEqual(rest.length, 0);
    assert.deepStrictEqual([reply.channel, reply.thread_ts], [TLDV, tsOf(ist('2026-12-19 12:54'))]);
    assert.match(reply.text, /couldn't match this call \("12\/19\/2026-Meeting"\)/);
  });

  it('keeps that reply in the test channel during a dry run', async () => {
    const slack = workspace({ tldv: [tldv('2026-12-19 12:54', '12/19/2026-Meeting')] });
    const conventions = conventionsWith({ dry_run: true });
    await sweep(slack, '2026-12-19 13:10', { conventions });
    resetCallRecapMemory();
    await sweep(slack, '2026-12-19 13:20', { conventions });
    assert.deepStrictEqual(
      posts(slack).map((p) => p.channel),
      [TEST_CHANNEL],
    );
  });
});
