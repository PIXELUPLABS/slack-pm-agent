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

const FIREFLIES = 'C0FIREFLIE';
const TLDV = 'C0TLDVCHAN';
const SALES = 'C0SALESCHN';
const FOUNDER = 'U0FOUNDER1';
const quiet = { info() {}, error() {} };

/** @param {Record<string, any>} [over] - Changes to silence_alerts. */
function conventionsWith(over = {}) {
  const c = conventionsOf(over);
  c.silence_alerts.clients.acme.email_domains = ['acme.com'];
  return {
    ...c,
    clients: { crossword: { display_name: 'Crossword' } },
    call_recaps: { enabled: true, also_tag: [FOUNDER] },
    meeting_transcripts: {
      channel_id: FIREFLIES,
      internal_email_domains: ['pixelup.in'],
      ignore_title_patterns: ['all hands'],
    },
    tldv_sales_threads: { tldv_channel_id: TLDV, sales_channel_id: SALES },
  };
}

/** A Fireflies post and, unless told otherwise, its notes in the thread. */
const fireflies = (
  /** @type {string} */ when,
  /** @type {string} */ title,
  /** @type {string[]} */ emails,
  notes = 'Notes: the web direction is approved. Action Items: more logo options.',
) => {
  const ts = tsOf(ist(when));
  const list = emails.map((e) => `<mailto:${e}|${e}>`).join(', ');
  const header = `Title: ${title} Date: Sat, Dec 19th - 10:30 PM IST (11 mins) Participants: ${list} Web Direction: Minimal.`;
  const post = { type: 'message', user: 'U0FIREFLY1', bot_id: 'B0FIRE' };
  return [{ ...post, ts, text: header }, ...(notes ? [{ ...post, ts: `${ts}1`, thread_ts: ts, text: notes }] : [])];
};
/** @param {string} when @param {string} title @param {string} [notes] */
const tldv = (when, title, notes) => ({
  type: 'message',
  user: 'U0TLDVBOT1',
  bot_id: 'B0TLDV',
  ts: tsOf(ist(when)),
  text: `*${title}*\n\n${notes ?? '_*Action items*_\n• Send more logo options to the team this week <https://tldv.io/app/meetings/x?t=274|04:34 >\n• Launch planned for January'}`,
});

/** @param {{ fireflies?: any[], tldv?: any[], sales?: any[] }} posts */
function workspace(posts) {
  const slack = fakeSlack({ [FIREFLIES]: posts.fireflies || [], [TLDV]: posts.tldv || [], [SALES]: posts.sales || [] });
  slack.channels.push(
    { id: FIREFLIES, name: 'meeting-transcripts', is_member: true },
    { id: TLDV, name: 'tldv-channel', is_member: true },
    { id: SALES, name: 'sales', is_member: true },
  );
  slack.users[FOUNDER] = { id: FOUNDER, team_id: 'T0PIXELUP1', profile: { real_name: 'Arjun Sharma' } };
  return slack;
}

/** A model that answers each of the three questions. @param {Record<string, any>} [over] @param {() => void} [during] */
const model = (over = {}, during = () => {}) =>
  mock.fn(async function* (/** @type {any} */ { options }) {
    during();
    const asks = options.systemPrompt;
    const answer = asks.includes('internal notes')
      ? {
          asked: ['Logo options'],
          goals: [],
          retainer: [{ text: 'January launch', future_work: 'Launch video', at: '04:34' }],
          watch: [],
        }
      : asks.includes('second notes')
        ? { new: over.new || [] }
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
    ...over,
  });
}
/** @param {ReturnType<typeof workspace>} slack @returns {any[]} */
const posts = (slack) => slack.client.chat.postMessage.mock.calls.map((/** @type {any} */ c) => c.arguments[0]);
const CHECK_IN = fireflies('2026-12-19 22:42', 'Acme PIXELUPLABS - Check In', ['lead@pixelup.in', 'omar@acme.com']);

beforeEach(() => resetCallRecapMemory());

describe('recapping a call', () => {
  it('posts the notes, tagging the designer and the founder, then the client recap alone', async () => {
    const slack = workspace({ fireflies: CHECK_IN });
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
    const slack = workspace({ fireflies: CHECK_IN });
    await sweep(slack, '2026-12-19 22:53', { conventions: conventionsWith({ dry_run: true }) });
    assert.ok(posts(slack).length === 2 && posts(slack).every((p) => p.channel === TEST_CHANNEL));
    assert.match(posts(slack)[0].text, /^@Fahad @Arjun Notes from today's Acme call\./);
    assert.ok(posts(slack).every((p) => !/<[@#!]/.test(p.text)));
  });

  it('tags people for real in the test channel once test_tags is on', async () => {
    const slack = workspace({ fireflies: CHECK_IN });
    await sweep(slack, '2026-12-19 22:53', { conventions: conventionsWith({ dry_run: true, test_tags: true }) });
    const [notes, recap] = posts(slack);
    assert.ok(posts(slack).every((p) => p.channel === TEST_CHANNEL));
    assert.match(notes.text, /^<@U[A-Z0-9]+> <@U[A-Z0-9]+> Notes from today's Acme call\./);
    assert.ok(!/<[@!]/.test(recap.metadata.event_payload.text), 'the client text never tags anyone');
  });

  it('puts the client recap up for the lead designer’s approval once the client is live', async () => {
    const slack = workspace({ fireflies: CHECK_IN });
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
    const slack = workspace({ fireflies: CHECK_IN, tldv: [tldv('2026-12-19 22:43', 'Acme PIXELUPLABS - Check In')] });
    const conventions = conventionsWith({ dry_run: true, test_clients: ['someone'] });
    const result = await sweep(slack, '2026-12-19 23:05', { conventions });
    assert.strictEqual(posts(slack).length, 0);
    assert.ok(result.skipped.every((s) => s.reason === 'kept out of this test') && result.skipped.length === 2);
  });

  it('waits 10 minutes, and for the notes themselves', async () => {
    const slack = workspace({ fireflies: CHECK_IN });
    await sweep(slack, '2026-12-19 22:50');
    assert.strictEqual(posts(slack).length, 0);
    const bare = workspace({ fireflies: fireflies('2026-12-19 22:42', 'Acme check in', ['omar@acme.com'], '') });
    assert.deepStrictEqual((await sweep(bare, '2026-12-19 23:10')).failed, []);
    assert.strictEqual(posts(bare).length, 0);
  });

  it('never repeats a recap, even after a restart', async () => {
    const slack = workspace({ fireflies: CHECK_IN });
    await sweep(slack, '2026-12-19 22:53');
    await sweep(slack, '2026-12-19 22:55');
    resetCallRecapMemory();
    const query = model();
    await sweep(slack, '2026-12-19 22:57', { query });
    assert.strictEqual(posts(slack).length, 2);
    assert.strictEqual(query.mock.callCount(), 0, 'it does not write one to find out');
  });

  it('posts nothing when another copy of the bot got there first', async () => {
    const slack = workspace({ fireflies: CHECK_IN });
    const theirs = { client: 'acme', sources: `fireflies:${CHECK_IN[0].ts}`, kind: 'notes', recap: 'no' };
    const metadata = { event_type: 'client_call_recap', event_payload: theirs };
    const query = model({}, () => {
      if (slack.store[INTERNAL].length) return;
      slack.store[INTERNAL].push({ type: 'message', bot_id: 'B1', ts: tsOf(ist('2026-12-19 22:53')), metadata });
    });
    await sweep(slack, '2026-12-19 22:53', { query });
    assert.strictEqual(posts(slack).length, 0);
  });

  it('posts the client recap it still owes when it stopped between the two messages', async () => {
    const slack = workspace({ fireflies: CHECK_IN });
    await sweep(slack, '2026-12-19 22:53');
    slack.store[INTERNAL].pop();
    resetCallRecapMemory();
    await sweep(slack, '2026-12-19 22:55');
    assert.match(posts(slack)[2].text, /^Hi team/);
    await sweep(slack, '2026-12-19 22:57');
    assert.strictEqual(posts(slack).length, 3);
  });

  it('asks the designer to write it when no recap is safe to show', async () => {
    const slack = workspace({ fireflies: CHECK_IN });
    await sweep(slack, '2026-12-19 22:53', { query: model({ pixelup: ['Collect the payment'] }) });
    assert.strictEqual(posts(slack).length, 1);
    assert.match(posts(slack)[0].text, /couldn't write a safe client recap this time: it mentions payments/);
    assert.ok(!posts(slack)[0].text.includes('Collect the payment'));
  });

  it('refuses to post in a client channel, whatever config says', async () => {
    const conventions = conventionsWith();
    conventions.silence_alerts.clients.acme.internal_channel = CLIENT_CHANNEL;
    const slack = workspace({ fireflies: CHECK_IN });
    const { failed } = await sweep(slack, '2026-12-19 22:53', { conventions });
    assert.match(failed[0].reason, /client channel/);
    assert.strictEqual(posts(slack).length, 0);
  });

  it('gives up on a call after three tries', async () => {
    const slack = workspace({ fireflies: CHECK_IN });
    slack.client.chat.postMessage = mock.fn(async () => {
      throw new Error('internal_error');
    });
    for (const at of ['22:53', '22:55', '23:04', '23:15', '23:26', '23:37']) await sweep(slack, `2026-12-19 ${at}`);
    assert.strictEqual(slack.client.chat.postMessage.mock.callCount(), 3);
  });
});

describe('a call both tools recorded', () => {
  const both = { fireflies: CHECK_IN, tldv: [tldv('2026-12-19 22:41', 'Acme &lt;&gt; PIXELUPLABS - Check In')] };

  it('gets one recap, written from both sets of notes', async () => {
    const query = model();
    const slack = workspace(both);
    const { recaps } = await sweep(slack, '2026-12-19 22:53', { query });
    assert.deepStrictEqual(recaps[0].tools, ['tl;dv', 'Fireflies']);
    assert.strictEqual(posts(slack).length, 2);
    const { prompt } = query.mock.calls[0].arguments[0];
    assert.ok(prompt.includes('web direction is approved') && prompt.includes('[04:34]'), prompt);
    assert.match(posts(slack)[0].text, /January launch \(<https:\/\/tldv\.io\/app\/meetings\/x\?t=274\|04:34>\)/);
    assert.ok(!posts(slack)[1].text.includes('tldv'));
  });

  it('adds only what is new, once and in the thread, when the second set comes later', async () => {
    const slack = workspace({ tldv: both.tldv });
    await sweep(slack, '2026-12-19 22:53');
    slack.store[FIREFLIES].push(
      ...fireflies('2026-12-20 09:00', 'Acme PIXELUPLABS - Check In', ['lead@pixelup.in', 'omar@acme.com']),
    );
    const query = model({ new: ['Copy is due Monday'] });
    await sweep(slack, '2026-12-20 09:12', { query });
    const late = posts(slack)[2];
    assert.strictEqual(late.thread_ts, slack.store[INTERNAL][0].ts);
    assert.match(late.text, /^The Fireflies notes for this call came in later\..*\n• Copy is due Monday$/);
    resetCallRecapMemory();
    await sweep(slack, '2026-12-20 09:20', { query });
    assert.strictEqual(posts(slack).length, 3);
  });

  it('says nothing when the second set has nothing new', async () => {
    const slack = workspace({ tldv: both.tldv });
    await sweep(slack, '2026-12-19 22:53');
    slack.store[FIREFLIES].push(...CHECK_IN);
    const query = model();
    await sweep(slack, '2026-12-19 22:56', { query });
    await sweep(slack, '2026-12-19 22:58', { query });
    assert.strictEqual(posts(slack).length, 2);
    assert.strictEqual(query.mock.callCount(), 1, 'asked once, not on every sweep');
  });

  it('takes the client from the Fireflies post with the same title', async () => {
    const slack = workspace({
      fireflies: fireflies('2026-12-19 14:36', 'Landing Page Feedback', ['omar@acme.com']),
      tldv: [tldv('2026-12-19 14:35', 'Landing Page Feedback')],
    });
    const { recaps, unmatched } = await sweep(slack, '2026-12-19 14:50');
    assert.deepStrictEqual([recaps.length, recaps[0].tools.length, unmatched.length], [1, 2, 0]);
  });

  it('keeps two calls with one client apart', async () => {
    const slack = workspace({
      tldv: [tldv('2026-12-19 11:00', 'Acme brand workshop'), tldv('2026-12-19 11:40', 'Acme site review')],
    });
    assert.strictEqual((await sweep(slack, '2026-12-19 12:00')).recaps.length, 2);
  });
});

describe('calls that get no recap', () => {
  it('skips standups, internal calls, sales calls and clients on the older list', async () => {
    const slack = workspace({
      fireflies: [
        ...fireflies('2026-12-19 10:00', 'Design sync', ['lead@pixelup.in']),
        ...fireflies('2026-12-19 10:05', 'Intro', ['lead@somewhere.com']),
      ],
      tldv: [
        tldv('2026-12-19 10:10', 'Daily Standup | Pixel Up'),
        tldv('2026-12-19 10:20', 'All Hands'),
        tldv('2026-12-19 10:30', '45 Min Discovery Call between Daksh and Dennis'),
        tldv('2026-12-19 10:40', 'Crossword &lt;&gt; PIXELUPLABS - Check In'),
      ],
    });
    const { skipped, unmatched, recaps } = await sweep(slack, '2026-12-19 11:00');
    assert.deepStrictEqual([skipped.length, unmatched.length, recaps.length], [6, 0, 0]);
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
