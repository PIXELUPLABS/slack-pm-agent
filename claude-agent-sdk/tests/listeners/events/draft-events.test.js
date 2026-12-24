import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { loadConventions } from '../../../config/index.js';
import { handleAppMentioned } from '../../../listeners/events/app-mentioned.js';
import { handleClientReplyNotice } from '../../../listeners/events/client-reply-notice.js';
import { handleDraftReply } from '../../../listeners/events/draft-replies.js';
import { DAILY_EVENT, UPDATE_EVENT } from '../../../schedules/draft-pipeline.js';
import { BOT, fakeSlack, ist, said, TEAM } from '../../fixtures/fake-slack.js';

// These run on the real config: live for every client.
const { silence_alerts: alerts } = /** @type {any} */ (loadConventions());
const { pvx } = alerts.clients;
const UNLISTED = 'C0NOTLISTED';
const PERSON = 'U0PVXPERSN';
const quiet = /** @type {any} */ ({ info() {}, error: mock.fn() });

function workspace() {
  const slack = fakeSlack({ [pvx.client_channel]: [], [pvx.internal_channel]: [], [alerts.test_channel]: [] });
  slack.channels.push(
    { id: pvx.client_channel, name: 'pvx-pixelup', is_member: true },
    { id: pvx.internal_channel, name: 'pvx-internal', is_member: true },
    { id: UNLISTED, name: 'other-pixelup', is_member: true },
    { id: alerts.test_channel, name: 'pixelup-bot', is_member: true },
  );
  slack.users[PERSON] = { id: PERSON, team_id: 'T0PVXINC01', is_stranger: true, profile: { real_name: 'Sam Lee' } };
  slack.users[pvx.lead_designer] = { id: pvx.lead_designer, team_id: TEAM, profile: { real_name: 'Kashish Rao' } };
  slack.clock.now = ist('2026-12-23 12:00');
  return slack;
}
/** @param {ReturnType<typeof workspace>} slack @param {any} event */
const args = (slack, event) =>
  /** @type {any} */ ({
    client: slack.client,
    context: { botUserId: BOT, userId: event.user },
    event,
    logger: quiet,
    say: mock.fn(),
  });
/** @param {ReturnType<typeof workspace>} slack @returns {any[]} */
const posts = (slack) => slack.client.chat.postMessage.mock.calls.map((/** @type {any} */ c) => c.arguments[0]);

describe('a client talking to the bot', () => {
  const tag = (/** @type {any} */ over = {}) => ({
    ...said(PERSON, '2026-12-23 12:00', `<@${BOT}> when is this ready?`),
    channel: pvx.client_channel,
    ...over,
  });

  it('gets no answer; the team gets a link, once', async () => {
    const slack = workspace();
    await Promise.all([handleClientReplyNotice(args(slack, tag())), handleClientReplyNotice(args(slack, tag()))]);
    await handleClientReplyNotice(args(slack, tag()));
    const [notice, ...rest] = posts(slack);
    assert.strictEqual(rest.length, 0);
    assert.strictEqual(notice.channel, pvx.internal_channel);
    assert.match(
      notice.text,
      /^<@U09RW8P7M9T> Sam Lee tagged me in <#C0CGMU0Q1NJ>: <https:\/\/slack\.example\/p[\d.]+\|see it>/,
    );
  });

  it('is noticed when they reply under one of its messages', async () => {
    const slack = workspace();
    const reply = tag({ text: 'love it', thread_ts: '1.0', parent_user_id: BOT });
    await handleClientReplyNotice(args(slack, reply));
    assert.match(posts(slack)[0].text, /Sam Lee replied to my message/);
  });

  it('ignores other messages, other threads, teammates, and channels that are not a listed client’s', async () => {
    const slack = workspace();
    for (const over of [
      { text: 'hello team' },
      { text: 'sure', thread_ts: '1.0', parent_user_id: PERSON },
      { user: pvx.lead_designer },
      { bot_id: 'B1' },
      { channel: UNLISTED },
    ]) {
      await handleClientReplyNotice(args(slack, tag(over)));
    }
    assert.strictEqual(posts(slack).length, 0);
    assert.strictEqual(quiet.error.mock.callCount(), 0);
  });
});

describe('a reply in a draft’s thread', () => {
  const ROOT = '1798038000.000100';
  const text = 'Hey team, quick update:\n• The logo is final.';
  const draft = (/** @type {string} */ user = BOT) => ({
    type: 'message',
    user,
    ts: ROOT,
    text: 'draft',
    blocks: [],
    metadata: {
      event_type: DAILY_EVENT,
      event_payload: {
        feature: 'daily',
        client: 'pvx',
        date: '2026-12-23',
        version: 1,
        status: 'waiting',
        text,
        open: true,
        seen: '',
        remind_at: 9e12,
        expires_at: 9e12,
      },
    },
  });
  const reply = (/** @type {string} */ body, /** @type {any} */ over = {}) => ({
    ...said(pvx.lead_designer, '2026-12-23 21:05', body, { thread_ts: ROOT }),
    channel: alerts.test_channel,
    ...over,
  });

  it('changes the draft, even before Slack shows the reply in the thread', async () => {
    const slack = workspace();
    slack.store[alerts.test_channel].push(draft());
    await handleDraftReply(args(slack, reply('use this: Hey team, all done.')));
    assert.strictEqual(posts(slack).length, 1);
    assert.strictEqual(posts(slack)[0].metadata.event_payload.text, 'Hey team, all done.');
  });

  it('is left alone in any other thread or channel', async () => {
    const slack = workspace();
    slack.store[alerts.test_channel].push({ ...said(BOT, '2026-12-23 21:00', 'something else'), ts: ROOT });
    await handleDraftReply(args(slack, reply('use this: x')));
    await handleDraftReply(args(slack, reply('use this: x', { channel: pvx.client_channel })));
    await handleDraftReply(args(slack, reply('use this: x', { user: BOT })));
    assert.strictEqual(posts(slack).length, 0);
  });

  it('is not also answered by the agent when it tags the bot', async () => {
    const slack = workspace();
    slack.store[alerts.test_channel].push(draft());
    const event = reply(`<@${BOT}> say Thursday`);
    const given = args(slack, event);
    await handleAppMentioned(given);
    assert.strictEqual(given.say.mock.callCount(), 0);
    assert.strictEqual(posts(slack).length, 0);
  });
});

describe('a reply under a draft the designer sends by hand', () => {
  it('changes the draft where it stands, and the agent stays out of it', async () => {
    const slack = workspace();
    const channel = alerts.test_channel;
    const payload = { client: 'pvx', client_channel: pvx.client_channel, date: '2026-12-22', kind: 'draft' };
    const draft = said(BOT, '2026-12-22 21:00', 'The old text', {
      metadata: { event_type: UPDATE_EVENT, event_payload: payload },
    });
    slack.store[channel].push(draft);
    const reply = said(pvx.lead_designer, '2026-12-23 12:00', `<@${BOT}> use this: The new text`, {
      channel,
      thread_ts: draft.ts,
      parent_user_id: BOT,
    });
    await handleAppMentioned(args(slack, reply));
    assert.strictEqual(posts(slack).length, 0);
    await handleDraftReply(args(slack, reply));
    assert.strictEqual(slack.store[channel][0].text, 'The new text');
    assert.match(posts(slack)[0].text, /^Changed\./);
    assert.strictEqual(slack.store[pvx.client_channel].length, 0);
  });
});
