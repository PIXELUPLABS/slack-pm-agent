import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { gatherChannelActivity, isSubstantiveMessage, windowStart } from '../../schedules/channel-activity.js';

describe('isSubstantiveMessage', () => {
  it('keeps a normal message', () => {
    assert.strictEqual(isSubstantiveMessage({ type: 'message', text: 'ship it' }), true);
  });

  it('drops channel bookkeeping subtypes', () => {
    assert.strictEqual(isSubstantiveMessage({ type: 'message', subtype: 'channel_join', text: 'joined' }), false);
    assert.strictEqual(isSubstantiveMessage({ type: 'message', subtype: 'channel_topic', text: 'set topic' }), false);
  });

  it('keeps a message that is only a file or a reaction', () => {
    assert.strictEqual(isSubstantiveMessage({ type: 'message', files: [{ id: 'F1' }] }), true);
    assert.strictEqual(isSubstantiveMessage({ type: 'message', reactions: [{ name: 'eyes', count: 1 }] }), true);
  });

  it('drops non-messages and empty messages', () => {
    assert.strictEqual(isSubstantiveMessage({ type: 'file_comment', text: 'hi' }), false);
    assert.strictEqual(isSubstantiveMessage({ type: 'message', text: '' }), false);
    assert.strictEqual(isSubstantiveMessage(null), false);
  });
});

describe('windowStart', () => {
  it('subtracts the lookback from now', () => {
    assert.strictEqual(windowStart(new Date('2026-07-31T09:00:00Z'), 24), '2026-07-30T09:00:00.000Z');
  });
});

describe('gatherChannelActivity', () => {
  const SINCE = '2026-07-30T09:00:00Z';
  const UNTIL = '2026-07-31T09:00:00Z';
  const sinceSec = Math.floor(Date.parse(SINCE) / 1000);
  /** A ts inside the window. */
  const inWindow = (/** @type {number} */ minutes = 60) => String(sinceSec + minutes * 60);
  /** A ts before the window opened. */
  const older = (/** @type {number} */ hours = 48) => String(sinceSec - hours * 3600);

  /**
   * @param {Record<string, any[] | Error>} history Keyed by channel id.
   * @param {Record<string, any[]>} [threads] Keyed by parent ts.
   */
  const clientWith = (history, threads = {}) => ({
    conversations: {
      history: mock.fn(async (/** @type {any} */ { channel }) => {
        const messages = history[channel];
        if (messages instanceof Error) throw messages;
        return { messages: messages || [], has_more: false };
      }),
      replies: mock.fn(async (/** @type {any} */ { ts }) => ({ messages: threads[ts] || [], has_more: false })),
    },
  });

  const channel = (/** @type {any} */ o) => ({
    id: 'C1',
    name: 'acme-internal',
    clientKey: 'acme',
    isMember: true,
    ...o,
  });

  it('returns active channels with a compacted digest', async () => {
    const client = clientWith({ C1: [{ type: 'message', user: 'U1', ts: inWindow(), text: 'ship it' }] });
    const { active, quiet } = await gatherChannelActivity({
      client: /** @type {any} */ (client),
      channels: [channel({})],
      since: SINCE,
      until: UNTIL,
    });
    assert.strictEqual(active.length, 1);
    assert.strictEqual(active[0].messageCount, 1);
    assert.match(active[0].text, /ship it/);
    assert.deepStrictEqual(quiet, []);
  });

  it('ignores messages older than the window', async () => {
    // The scan window is deliberately wider, so old messages ARE fetched — they
    // must not be returned unless a thread of theirs moved.
    const client = clientWith({ C1: [{ type: 'message', user: 'U1', ts: older(), text: 'last week' }] });
    const { active, quiet } = await gatherChannelActivity({
      client: /** @type {any} */ (client),
      channels: [channel({})],
      since: SINCE,
      until: UNTIL,
    });
    assert.deepStrictEqual(active, []);
    assert.strictEqual(quiet.length, 1);
  });

  it('drops a channel with nothing substantive in the window', async () => {
    const client = clientWith({
      C1: [{ type: 'message', subtype: 'channel_join', ts: inWindow(), text: 'joined' }],
    });
    const { active, quiet } = await gatherChannelActivity({
      client: /** @type {any} */ (client),
      channels: [channel({})],
      since: SINCE,
      until: UNTIL,
    });
    assert.deepStrictEqual(active, []);
    assert.strictEqual(quiet.length, 1);
  });

  it('never calls Slack for a channel the bot is not in', async () => {
    const client = clientWith({});
    const { unreadable } = await gatherChannelActivity({
      client: /** @type {any} */ (client),
      channels: [channel({ isMember: false })],
      since: SINCE,
    });
    assert.strictEqual(client.conversations.history.mock.callCount(), 0);
    assert.strictEqual(unreadable.length, 1);
    assert.match(unreadable[0].error, /not_in_channel/);
  });

  it('records a Slack error instead of failing the whole run', async () => {
    const err = Object.assign(new Error('nope'), { data: { error: 'channel_not_found' } });
    const client = clientWith({
      C1: err,
      C2: [{ type: 'message', user: 'U1', ts: inWindow(), text: 'hi' }],
    });
    const { active, unreadable } = await gatherChannelActivity({
      client: /** @type {any} */ (client),
      channels: [channel({}), channel({ id: 'C2', name: 'beta-internal', clientKey: 'beta' })],
      since: SINCE,
      until: UNTIL,
    });
    assert.strictEqual(unreadable[0].error, 'channel_not_found');
    assert.strictEqual(active.length, 1);
  });

  it('includes the in-thread ANSWER to a question asked in the window', async () => {
    const parentTs = inWindow(10);
    const client = clientWith(
      {
        C1: [
          {
            type: 'message',
            user: 'U1',
            ts: parentTs,
            text: 'can we ship?',
            reply_count: 1,
            latest_reply: inWindow(20),
          },
        ],
      },
      {
        [parentTs]: [
          { type: 'message', user: 'U1', ts: parentTs, text: 'can we ship?' },
          { type: 'message', user: 'U2', ts: inWindow(20), text: 'yes, approved' },
        ],
      },
    );
    const { active } = await gatherChannelActivity({
      client: /** @type {any} */ (client),
      channels: [channel({})],
      since: SINCE,
      until: UNTIL,
    });
    assert.strictEqual(active[0].threadsExpanded, 1);
    assert.strictEqual(active[0].messageCount, 2, 'question + answer');
    assert.match(active[0].text, /yes, approved/);
    // The reply is marked, so the model cannot read it as a top-level message.
    assert.match(active[0].text, /↳ \[reply in thread on "can we ship\?"\]/);
  });

  it('finds replies on a thread whose parent predates the window', async () => {
    // A QA thread from last week that moved yesterday. conversations.history keys
    // off the parent ts, so without latest_reply detection this is invisible.
    const parentTs = older(72);
    const client = clientWith(
      {
        C1: [
          { type: 'message', user: 'U1', ts: parentTs, text: 'QA round 3', reply_count: 2, latest_reply: inWindow(30) },
        ],
      },
      {
        [parentTs]: [
          { type: 'message', user: 'U1', ts: parentTs, text: 'QA round 3' },
          { type: 'message', user: 'U2', ts: inWindow(30), text: 'all 12 bugs fixed' },
        ],
      },
    );
    const { active, quiet } = await gatherChannelActivity({
      client: /** @type {any} */ (client),
      channels: [channel({})],
      since: SINCE,
      until: UNTIL,
    });
    assert.deepStrictEqual(quiet, [], 'thread-only activity still counts as active');
    assert.strictEqual(active[0].messageCount, 1, 'the reply only — the old parent is not returned');
    assert.match(active[0].text, /all 12 bugs fixed/);
    assert.match(active[0].text, /QA round 3/, 'parent carried as context on the reply');
    // The old parent must not appear as its own top-level line.
    assert.doesNotMatch(active[0].text, new RegExp(`\\[ts:${parentTs}\\] <@U1>: QA round 3`));
  });

  it('excludes replies that fall outside the window', async () => {
    const parentTs = older(72);
    const client = clientWith(
      {
        C1: [
          { type: 'message', user: 'U1', ts: parentTs, text: 'old thread', reply_count: 2, latest_reply: inWindow(30) },
        ],
      },
      {
        [parentTs]: [
          { type: 'message', user: 'U1', ts: parentTs, text: 'old thread' },
          { type: 'message', user: 'U2', ts: older(70), text: 'stale reply' },
          { type: 'message', user: 'U3', ts: inWindow(30), text: 'fresh reply' },
        ],
      },
    );
    const { active } = await gatherChannelActivity({
      client: /** @type {any} */ (client),
      channels: [channel({})],
      since: SINCE,
      until: UNTIL,
    });
    assert.match(active[0].text, /fresh reply/);
    assert.doesNotMatch(active[0].text, /stale reply/);
    assert.strictEqual(active[0].messageCount, 1);
  });

  it('does not expand a thread whose replies all predate the window', async () => {
    const parentTs = older(72);
    const client = clientWith(
      { C1: [{ type: 'message', user: 'U1', ts: parentTs, text: 'dormant', reply_count: 1, latest_reply: older(70) }] },
      { [parentTs]: [{ type: 'message', user: 'U1', ts: parentTs, text: 'dormant' }] },
    );
    const { active, quiet } = await gatherChannelActivity({
      client: /** @type {any} */ (client),
      channels: [channel({})],
      since: SINCE,
      until: UNTIL,
    });
    assert.strictEqual(client.conversations.replies.mock.callCount(), 0, 'no wasted API call');
    assert.deepStrictEqual(active, []);
    assert.strictEqual(quiet.length, 1);
  });

  it('caps threads per channel and says how many it skipped', async () => {
    /** @type {any[]} */
    const parents = [];
    /** @type {Record<string, any[]>} */
    const threads = {};
    for (let i = 0; i < 15; i++) {
      const ts = inWindow(i + 1);
      parents.push({ type: 'message', user: 'U1', ts, text: `q${i}`, reply_count: 1, latest_reply: inWindow(i + 2) });
      threads[ts] = [
        { type: 'message', user: 'U1', ts, text: `q${i}` },
        { type: 'message', user: 'U2', ts: inWindow(i + 2), text: `a${i}` },
      ];
    }
    const client = clientWith({ C1: parents }, threads);
    const { active } = await gatherChannelActivity({
      client: /** @type {any} */ (client),
      channels: [channel({})],
      since: SINCE,
      until: UNTIL,
    });
    assert.strictEqual(client.conversations.replies.mock.callCount(), 12, 'MAX_THREADS');
    assert.strictEqual(active[0].threadsExpanded, 12);
    assert.match(active[0].text, /3 more thread\(s\) in this channel had replies in the window but were not expanded/);
  });
});
