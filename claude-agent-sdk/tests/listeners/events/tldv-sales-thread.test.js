import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';

// Hermetic: use the test fixture, never the real checked-in conventions.
process.env.CONVENTIONS_PATH = fileURLToPath(new URL('../../fixtures/conventions.json', import.meta.url));

import { resetConventionsCache } from '../../../config/index.js';
import { resetResolverCache } from '../../../config/resolver.js';
import {
  buildForward,
  copyableBlocks,
  handleTldvSalesThread,
  matchBooking,
  parseBooking,
  parseCallTime,
  resetProcessed,
  scrubBroadcasts,
  tldvMeetingId,
  tldvTitle,
} from '../../../listeners/events/tldv-sales-thread.js';

// From the fixture.
const TLDV_CHANNEL = 'C0TLDVNOTES';
const SALES_CHANNEL = 'C0SALES0001';

// REAL Slack wire format of a PIXELUP Leads booking (Aurora Zelia, Dec 2026).
const AURORA_BOOKING_TS = '1796748363.485379';
const AURORA_BOOKING_TEXT = [
  ':calendar: A call was booked',
  '*Call:* Fri, 11 Dec, 2026, 5:45 pm IST',
  '*Your name*',
  'Aurora Zelia',
  '*Email address*',
  '<mailto:aurora@bimengine.ai|aurora@bimengine.ai>',
  '*Business Name*',
  '<http://Bimengine.ai|Bimengine.ai>',
  '*Business website*',
  '<http://bimengine.ai|bimengine.ai>',
  '*Why did you book this call?*',
  'Branding and deck.',
  '*How much capital have you raised?*',
  '$1M-$3M',
].join('\n');

const LYQX_BOOKING_TEXT = [
  ':calendar: A call was booked',
  '*Call:* Tue, 22 Dec, 2026, 4:00 pm IST',
  '*Your name*',
  'Yurii Lysyshak',
  '*Email address*',
  'ceo@lyqx.agency',
  '*Business Name*',
  'LYQX',
  '*Business website*',
  '<https://www.lyqx.agency/>',
].join('\n');

// The tl;dv post for Aurora's call, 53 minutes after it started.
const AURORA_TLDV_TS = '1796994482.242679';
const MEETING_ID = '6b1be9ab758bd60013043d03';
const AURORA_TLDV_TEXT = [
  '*45 Min Discovery Call between Daksh and Aurora Zelia*',
  '',
  '_*Action Items*_',
  `• Aurora to look into the website loading performance issues after the call <https://tldv.io/app/meetings/${MEETING_ID}?t=264|04:24 >`,
  `• Daksh to email Aurora the pricing <https://tldv.io/app/meetings/${MEETING_ID}?t=2942|49:02 >`,
].join('\n');

const CYPEN_TLDV_TEXT = [
  '*Cypen &lt;&gt; PIXELUPLABS - Check In*',
  '',
  '_*Action items*_',
  '• Jacob to add stealth-mode text <https://tldv.io/app/meetings/6b23ee09f9c38b001332bd0c?t=8|00:08 >',
].join('\n');

/** @param {string} ts @param {string} text @returns {any} */
const msg = (ts, text) => ({ ts, text, bot_id: 'B0LEADS' });

describe('tldv-sales-thread: reading the booking', () => {
  it('parses the booked call time in IST', () => {
    assert.strictEqual(parseCallTime('*Call:* Fri, 11 Dec, 2026, 5:45 pm IST'), Date.UTC(2026, 11, 11, 12, 15));
    assert.strictEqual(parseCallTime('Call: Thu, 17 Dec, 2026, 10:00 am IST'), Date.UTC(2026, 11, 17, 4, 30));
  });

  it('handles 12 am / 12 pm, other zones, and a missing zone', () => {
    assert.strictEqual(parseCallTime('Call: Mon, 4 Jan, 2027, 12:00 am IST'), Date.UTC(2027, 0, 3, 18, 30));
    assert.strictEqual(parseCallTime('Call: Mon, 4 Jan, 2027, 12:30 pm UTC'), Date.UTC(2027, 0, 4, 12, 30));
    assert.strictEqual(parseCallTime('Call: Mon, 4 Jan, 2027, 9:00 am PST'), Date.UTC(2027, 0, 4, 17, 0));
    assert.strictEqual(parseCallTime('Call: 4 Jan 2027, 3:00 pm'), Date.UTC(2027, 0, 4, 9, 30));
    // A missing zone must not swallow the next form label as a zone.
    assert.strictEqual(parseCallTime('*Call:* Mon, 4 Jan, 2027, 3:00 pm\n*Your name*\nX'), Date.UTC(2027, 0, 4, 9, 30));
  });

  it('gives null rather than a wrong time for an unknown zone or no time', () => {
    assert.strictEqual(parseCallTime('Call: Mon, 4 Jan, 2027, 9:00 am XYZT'), null);
    assert.strictEqual(parseCallTime('A call was booked'), null);
  });

  it('reads the form fields out of the real booking text', () => {
    const b = parseBooking(msg(AURORA_BOOKING_TS, AURORA_BOOKING_TEXT));
    assert.ok(b);
    assert.strictEqual(b.name, 'Aurora Zelia');
    assert.strictEqual(b.email, 'aurora@bimengine.ai');
    assert.strictEqual(b.business, 'Bimengine.ai');
    assert.strictEqual(b.website, 'bimengine.ai');
    assert.strictEqual(b.callTime, Date.UTC(2026, 11, 11, 12, 15));
  });

  it('reads the older bulleted booking format', () => {
    const b = parseBooking(
      msg(
        '1793462444.000000',
        ':calendar: A call was booked\nCall: Tue, 3 Nov, 2026, 2:30 pm IST\n\n• Your name - Abdelhakime\n• Business Name - Acme',
      ),
    );
    assert.strictEqual(b?.name, 'Abdelhakime');
    assert.strictEqual(b?.business, 'Acme');
    assert.strictEqual(b?.callTime, Date.UTC(2026, 10, 3, 9, 0));
  });

  it('reads a booking delivered as blocks', () => {
    const b = parseBooking({
      ts: '1.0',
      text: 'A call was booked',
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: ':calendar: A call was booked' } },
        { type: 'section', text: { type: 'mrkdwn', text: '*Call:* Tue, 22 Dec, 2026, 4:00 pm IST' } },
        { type: 'section', text: { type: 'mrkdwn', text: '*Your name*\nYurii Lysyshak' } },
      ],
    });
    assert.strictEqual(b?.name, 'Yurii Lysyshak');
    assert.strictEqual(b?.callTime, Date.UTC(2026, 11, 22, 10, 30));
  });

  it('ignores anything that is not a booking', () => {
    assert.strictEqual(parseBooking(msg('1.0', '<@U1> was this guy qualified?')), null);
    assert.strictEqual(parseBooking(msg('1.0', "Hey, here's the daily Lead Radar rundown")), null);
  });
});

describe('tldv-sales-thread: reading the tl;dv post', () => {
  it('finds the meeting ID and the title', () => {
    const post = msg(AURORA_TLDV_TS, AURORA_TLDV_TEXT);
    assert.strictEqual(tldvMeetingId(post), MEETING_ID);
    assert.strictEqual(tldvTitle(post), '45 Min Discovery Call between Daksh and Aurora Zelia');
    assert.strictEqual(tldvTitle(msg('1.0', CYPEN_TLDV_TEXT)), 'Cypen <> PIXELUPLABS - Check In');
  });

  it('finds the meeting ID inside blocks too', () => {
    const post = {
      ts: '1.0',
      text: 'New meeting notes',
      blocks: [
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              text: { type: 'plain_text', text: 'View' },
              url: `https://tldv.io/app/meetings/${MEETING_ID}`,
            },
          ],
        },
      ],
    };
    assert.strictEqual(tldvMeetingId(post), MEETING_ID);
  });

  it('has no meeting ID when the post carries no tl;dv meeting link', () => {
    assert.strictEqual(tldvMeetingId(msg('1.0', 'Recording is processing…')), null);
  });
});

describe('tldv-sales-thread: matching', () => {
  const aurora = /** @type {any} */ (parseBooking(msg(AURORA_BOOKING_TS, AURORA_BOOKING_TEXT)));
  const lyqx = /** @type {any} */ (parseBooking(msg('1797434135.191079', LYQX_BOOKING_TEXT)));
  const postedAt = Number(AURORA_TLDV_TS) * 1000;
  const title = '45 Min Discovery Call between Daksh and Aurora Zelia';

  it('matches the real Aurora call to her booking', () => {
    const match = matchBooking({ title, postedAt, bookings: [lyqx, aurora] });
    assert.strictEqual(match?.booking.ts, AURORA_BOOKING_TS);
    assert.match(match?.reason || '', /name "Aurora Zelia"/);
  });

  it('does not match a client check-in to any booking', () => {
    assert.strictEqual(
      matchBooking({ title: 'Cypen <> PIXELUPLABS - Check In', postedAt, bookings: [aurora, lyqx] }),
      null,
    );
  });

  it('does not match a later call with the same lead (outside the window)', () => {
    const weekLater = postedAt + 7 * 24 * 60 * 60 * 1000;
    assert.strictEqual(matchBooking({ title, postedAt: weekLater, bookings: [aurora] }), null);
  });

  it('does not match notes posted well before the booked call', () => {
    const dayBefore = Date.UTC(2026, 11, 22, 10, 30) - 24 * 60 * 60 * 1000;
    assert.strictEqual(
      matchBooking({ title: 'Intro call with Yurii Lysyshak', postedAt: dayBefore, bookings: [lyqx] }),
      null,
    );
  });

  it('matches on the business name when the person is not named', () => {
    const afterLyqx = Date.UTC(2026, 11, 22, 11, 20);
    const match = matchBooking({
      title: 'LYQX <> PIXELUP | Partnership',
      postedAt: afterLyqx,
      bookings: [aurora, lyqx],
    });
    assert.strictEqual(match?.booking.ts, lyqx.ts);
  });

  it('matches on the website when the title uses the domain', () => {
    const match = matchBooking({ title: 'BimEngine x PIXELUP | Intro', postedAt, bookings: [aurora] });
    assert.strictEqual(match?.booking.ts, AURORA_BOOKING_TS);
  });

  it('matches a first name only within a tight window, and never a team first name', () => {
    const shortly = Date.UTC(2026, 11, 11, 13, 10);
    assert.strictEqual(
      matchBooking({ title: 'Intro Chat between Daksh and Aurora', postedAt: shortly, bookings: [aurora] })?.booking.ts,
      AURORA_BOOKING_TS,
    );
    const tenHoursLater = Date.UTC(2026, 11, 11, 22, 15);
    assert.strictEqual(
      matchBooking({ title: 'Intro Chat between Daksh and Aurora', postedAt: tenHoursLater, bookings: [aurora] }),
      null,
    );
    const daksh = { ...aurora, ts: '9.0', name: 'Daksh Something' };
    assert.strictEqual(
      matchBooking({
        title: 'Weekly with Daksh',
        postedAt: shortly,
        bookings: [daksh],
        teamFirstNames: new Set(['daksh']),
      }),
      null,
    );
  });

  it('prefers a full-name match over a first-name match', () => {
    const other = { ...aurora, ts: '9.0', name: 'Aurora Other', business: '', website: '' };
    const match = matchBooking({ title, postedAt, bookings: [other, aurora] });
    assert.strictEqual(match?.booking.ts, AURORA_BOOKING_TS);
  });

  it('picks the closest call when the same lead booked twice', () => {
    const rebooked = { ...aurora, ts: '1796900000.000000', callTime: aurora.callTime - 20 * 60 * 60 * 1000 };
    const match = matchBooking({ title, postedAt, bookings: [rebooked, aurora] });
    assert.strictEqual(match?.booking.ts, AURORA_BOOKING_TS);
  });

  it('accepts a booking with an unreadable time only while it is fresh', () => {
    const untimed = { ...aurora, callTime: null };
    assert.strictEqual(matchBooking({ title, postedAt, bookings: [untimed] })?.booking.ts, AURORA_BOOKING_TS);
    const monthLater = postedAt + 30 * 24 * 60 * 60 * 1000;
    assert.strictEqual(matchBooking({ title, postedAt: monthLater, bookings: [untimed] }), null);
  });
});

describe('tldv-sales-thread: copying the post', () => {
  it('turns buttons into links and drops block IDs and unknown blocks', () => {
    const blocks = copyableBlocks([
      { type: 'header', block_id: 'h1', text: { type: 'plain_text', text: 'Call' } },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: 'Notes' },
        accessory: {
          type: 'button',
          action_id: 'x',
          text: { type: 'plain_text', text: 'Open' },
          url: 'https://tldv.io/a',
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'y',
            text: { type: 'plain_text', text: 'View all notes' },
            url: 'https://tldv.io/b',
          },
          { type: 'button', action_id: 'z', text: { type: 'plain_text', text: 'No URL' } },
        ],
      },
      { type: 'input', label: { type: 'plain_text', text: 'x' } },
    ]);
    assert.deepStrictEqual(blocks, [
      { type: 'header', text: { type: 'plain_text', text: 'Call' } },
      { type: 'section', text: { type: 'mrkdwn', text: 'Notes' } },
      { type: 'section', text: { type: 'mrkdwn', text: '<https://tldv.io/a|Open>' } },
      { type: 'section', text: { type: 'mrkdwn', text: '<https://tldv.io/b|View all notes>' } },
    ]);
  });

  it('removes channel-wide pings', () => {
    assert.strictEqual(scrubBroadcasts('hi <!channel> and <!here|here>'), 'hi  and ');
    assert.deepStrictEqual(
      scrubBroadcasts([
        {
          type: 'rich_text_section',
          elements: [
            { type: 'broadcast', range: 'here' },
            { type: 'text', text: 'a' },
          ],
        },
      ]),
      [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'a' }] }],
    );
  });

  it('posts text when the tl;dv post has no blocks', () => {
    const forward = buildForward({ message: msg(AURORA_TLDV_TS, AURORA_TLDV_TEXT), tldvChannelId: TLDV_CHANNEL });
    assert.strictEqual(forward.blocks, undefined);
    assert.match(forward.text, /Call notes from tl;dv/);
    assert.match(forward.text, /Aurora to look into the website loading/);
  });

  it('keeps the tl;dv blocks under a header when it has them', () => {
    const forward = buildForward({
      message: {
        ts: '1.0',
        text: 'fallback',
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '*Title*' } }],
      },
      tldvChannelId: TLDV_CHANNEL,
      permalink: 'https://slack.com/archives/x/p1',
    });
    assert.strictEqual(forward.blocks?.length, 2);
    assert.match(JSON.stringify(forward.blocks?.[0]), /tl;dv post/);
  });
});

/**
 * @param {{ history?: any[], replies?: any[], channelName?: string, postMessage?: any }} [opts]
 */
function makeClient(opts = {}) {
  return {
    conversations: {
      history: mock.fn(async () => ({ messages: opts.history ?? [], has_more: false })),
      replies: mock.fn(async () => ({ messages: opts.replies ?? [] })),
      info: mock.fn(async ({ channel }) => ({ channel: { id: channel, name: opts.channelName ?? 'sales' } })),
    },
    chat: {
      postMessage: opts.postMessage ?? mock.fn(async () => ({ ok: true })),
      update: mock.fn(async () => ({ ok: true })),
      getPermalink: mock.fn(async () => ({ permalink: 'https://pixelup.slack.com/archives/C0TLDVNOTES/p1' })),
    },
  };
}

const logger = { info: mock.fn(), error: mock.fn(), warn: mock.fn(), debug: mock.fn() };

/** @param {object} [overrides] */
function makeEvent(overrides = {}) {
  return {
    channel: TLDV_CHANNEL,
    ts: AURORA_TLDV_TS,
    bot_id: 'B0TLDV',
    user: 'U0TLDV',
    text: AURORA_TLDV_TEXT,
    ...overrides,
  };
}

const BOOKINGS = [
  { ts: AURORA_BOOKING_TS, text: AURORA_BOOKING_TEXT, bot_id: 'B0LEADS' },
  { ts: '1797434135.191079', text: LYQX_BOOKING_TEXT, bot_id: 'B0LEADS' },
  { ts: '1797491159.904169', text: '<@U0760QB4EGZ> was this guy qualified?', user: 'U09RKSU0QSX' },
];

describe('handleTldvSalesThread', () => {
  beforeEach(() => {
    resetConventionsCache();
    resetResolverCache();
    resetProcessed();
  });

  it('copies the notes into the booking thread, tagged for dedupe', async () => {
    const client = makeClient({ history: BOOKINGS });
    await handleTldvSalesThread({
      client: /** @type {any} */ (client),
      event: makeEvent(),
      logger: /** @type {any} */ (logger),
    });

    assert.strictEqual(client.chat.postMessage.mock.callCount(), 1);
    const args = client.chat.postMessage.mock.calls[0].arguments[0];
    assert.strictEqual(args.channel, SALES_CHANNEL);
    assert.strictEqual(args.thread_ts, AURORA_BOOKING_TS);
    assert.match(args.text, /Aurora to look into the website loading/);
    assert.deepStrictEqual(args.metadata, {
      event_type: 'tldv_notes_forwarded',
      event_payload: { tldv_ts: AURORA_TLDV_TS, meeting_id: MEETING_ID },
    });
    // The #sales read is bounded to the lookback window.
    const history = client.conversations.history.mock.calls[0].arguments[0];
    assert.strictEqual(history.channel, SALES_CHANNEL);
    assert.strictEqual(Number(history.oldest), Math.floor(Number(AURORA_TLDV_TS) - 45 * 24 * 60 * 60));
  });

  it('posts once even when Slack delivers the event twice', async () => {
    const client = makeClient({ history: BOOKINGS });
    const args = { client: /** @type {any} */ (client), event: makeEvent(), logger: /** @type {any} */ (logger) };
    await Promise.all([handleTldvSalesThread(args), handleTldvSalesThread(args)]);
    await handleTldvSalesThread(args);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 1);
  });

  it('does not post again when the thread already has these notes (after a restart)', async () => {
    const client = makeClient({
      history: BOOKINGS,
      replies: [
        { ts: AURORA_BOOKING_TS },
        { ts: '1.1', metadata: { event_type: 'tldv_notes_forwarded', event_payload: { tldv_ts: AURORA_TLDV_TS } } },
      ],
    });
    await handleTldvSalesThread({
      client: /** @type {any} */ (client),
      event: makeEvent(),
      logger: /** @type {any} */ (logger),
    });
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
  });

  it('handles tl;dv editing its post into the final notes', async () => {
    const client = makeClient({ history: BOOKINGS });
    const event = {
      channel: TLDV_CHANNEL,
      subtype: 'message_changed',
      message: { ts: AURORA_TLDV_TS, bot_id: 'B0TLDV', text: AURORA_TLDV_TEXT },
    };
    await handleTldvSalesThread({ client: /** @type {any} */ (client), event, logger: /** @type {any} */ (logger) });
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 1);
  });

  it('updates the copy in the thread when tl;dv edits its post', async () => {
    const client = makeClient({
      history: BOOKINGS,
      replies: [
        { ts: AURORA_BOOKING_TS },
        { ts: '1.1', metadata: { event_type: 'tldv_notes_forwarded', event_payload: { tldv_ts: AURORA_TLDV_TS } } },
      ],
    });
    const event = {
      channel: TLDV_CHANNEL,
      subtype: 'message_changed',
      previous_message: {
        ts: AURORA_TLDV_TS,
        bot_id: 'B0TLDV',
        text: '*45 Min Discovery Call between Daksh and Aurora Zelia*',
      },
      message: { ts: AURORA_TLDV_TS, bot_id: 'B0TLDV', text: AURORA_TLDV_TEXT },
    };
    await handleTldvSalesThread({ client: /** @type {any} */ (client), event, logger: /** @type {any} */ (logger) });
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
    assert.strictEqual(client.chat.update.mock.callCount(), 1);
    const args = client.chat.update.mock.calls[0].arguments[0];
    assert.strictEqual(args.channel, SALES_CHANNEL);
    assert.strictEqual(args.ts, '1.1');
    assert.match(args.text, /Aurora to look into the website loading/);
  });

  it('ignores a link preview being attached to the tl;dv post', async () => {
    const client = makeClient({ history: BOOKINGS });
    const original = { ts: AURORA_TLDV_TS, bot_id: 'B0TLDV', text: AURORA_TLDV_TEXT };
    const event = {
      channel: TLDV_CHANNEL,
      subtype: 'message_changed',
      previous_message: original,
      message: { ...original, attachments: [{ from_url: 'https://tldv.io/app/meetings/x', title: 'tl;dv' }] },
    };
    await handleTldvSalesThread({ client: /** @type {any} */ (client), event, logger: /** @type {any} */ (logger) });
    assert.strictEqual(client.conversations.history.mock.callCount(), 0);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
    assert.strictEqual(client.chat.update.mock.callCount(), 0);
  });

  it('applies an edit that arrives while the first post is still being handled', async () => {
    /** @type {any[]} */
    const thread = [{ ts: AURORA_BOOKING_TS }];
    const client = makeClient({ history: BOOKINGS });
    client.conversations.replies = mock.fn(async () => ({ messages: thread }));
    client.chat.postMessage = mock.fn(async (/** @type {any} */ args) => {
      thread.push({ ts: '1.1', metadata: args.metadata });
      return { ok: true };
    });
    const titleOnly = '*45 Min Discovery Call between Daksh and Aurora Zelia*\n\nView all notes';
    const first = handleTldvSalesThread({
      client: /** @type {any} */ (client),
      event: makeEvent({ text: titleOnly }),
      logger: /** @type {any} */ (logger),
    });
    await handleTldvSalesThread({
      client: /** @type {any} */ (client),
      event: {
        channel: TLDV_CHANNEL,
        subtype: 'message_changed',
        previous_message: { ts: AURORA_TLDV_TS, bot_id: 'B0TLDV', text: titleOnly },
        message: { ts: AURORA_TLDV_TS, bot_id: 'B0TLDV', text: AURORA_TLDV_TEXT },
      },
      logger: /** @type {any} */ (logger),
    });
    await first;
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 1);
    assert.strictEqual(client.chat.update.mock.callCount(), 1);
    assert.match(client.chat.update.mock.calls[0].arguments[0].text, /Aurora to look into the website loading/);
  });

  it('copies a title-only post (no notes, just the recording button) too', async () => {
    const client = makeClient({ history: BOOKINGS });
    const event = makeEvent({
      text: '*45 Min Discovery Call between Daksh and Aurora Zelia*',
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: '*45 Min Discovery Call between Daksh and Aurora Zelia*' } },
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              action_id: 'view',
              text: { type: 'plain_text', text: 'View all notes and recording' },
              url: `https://tldv.io/app/meetings/${MEETING_ID}`,
            },
          ],
        },
      ],
    });
    await handleTldvSalesThread({ client: /** @type {any} */ (client), event, logger: /** @type {any} */ (logger) });
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 1);
    const blocks = JSON.stringify(client.chat.postMessage.mock.calls[0].arguments[0].blocks);
    assert.match(blocks, /View all notes and recording/);
    assert.doesNotMatch(blocks, /"type":"button"/);
  });

  it('ignores other channels, people, thread replies, deletes, and posts with no text', async () => {
    const client = makeClient({ history: BOOKINGS });
    const run = (/** @type {any} */ event) =>
      handleTldvSalesThread({ client: /** @type {any} */ (client), event, logger: /** @type {any} */ (logger) });
    await run(makeEvent({ channel: 'C0SOMEWHERE' }));
    await run(makeEvent({ bot_id: undefined }));
    await run(makeEvent({ thread_ts: '1796994000.000000' }));
    await run(makeEvent({ text: '' }));
    await run(makeEvent({ subtype: 'message_deleted' }));
    await run(makeEvent({ subtype: 'channel_join', text: '<@U1> has joined the channel' }));
    assert.strictEqual(client.conversations.history.mock.callCount(), 0);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
  });

  it('posts nothing when no booking matches (a client check-in)', async () => {
    const client = makeClient({ history: BOOKINGS });
    await handleTldvSalesThread({
      client: /** @type {any} */ (client),
      event: makeEvent({ text: CYPEN_TLDV_TEXT }),
      logger: /** @type {any} */ (logger),
    });
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
  });

  it('never posts if the sales channel turns out to be client-facing', async () => {
    const client = makeClient({ history: BOOKINGS, channelName: 'acme-pixelup' });
    await handleTldvSalesThread({
      client: /** @type {any} */ (client),
      event: makeEvent(),
      logger: /** @type {any} */ (logger),
    });
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
  });

  it('falls back to text when Slack rejects the copied blocks', async () => {
    let calls = 0;
    const postMessage = mock.fn(async (/** @type {any} */ args) => {
      calls++;
      if (calls === 1 && args.blocks) throw new Error('invalid_blocks');
      return { ok: true };
    });
    const client = makeClient({ history: BOOKINGS, postMessage });
    const event = makeEvent({
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: '*45 Min Discovery Call between Daksh and Aurora Zelia*' } },
        {
          type: 'section',
          text: { type: 'mrkdwn', text: `• Action <https://tldv.io/app/meetings/${MEETING_ID}?t=1|00:01>` },
        },
      ],
    });
    await handleTldvSalesThread({ client: /** @type {any} */ (client), event, logger: /** @type {any} */ (logger) });
    assert.strictEqual(postMessage.mock.callCount(), 2);
    const second = postMessage.mock.calls[1].arguments[0];
    assert.strictEqual(second.blocks, undefined);
    assert.strictEqual(second.thread_ts, AURORA_BOOKING_TS);
  });

  it('never throws when Slack fails', async () => {
    const client = makeClient();
    client.conversations.history = mock.fn(async () => {
      throw new Error('ratelimited');
    });
    await handleTldvSalesThread({
      client: /** @type {any} */ (client),
      event: makeEvent(),
      logger: /** @type {any} */ (logger),
    });
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
  });
});
