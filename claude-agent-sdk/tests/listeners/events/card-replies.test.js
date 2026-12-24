import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

import { buildApprovalCard, buildResolvedCard } from '../../../approvals/card-builder.js';
import { newRecord, onboardingSettings, postCard } from '../../../approvals/onboarding-record.js';
import { proposalStore } from '../../../approvals/store.js';
import { loadConventions } from '../../../config/index.js';
import { resetResolverCache } from '../../../config/resolver.js';
import { handleAppMentioned } from '../../../listeners/events/app-mentioned.js';
import { handleCardReply } from '../../../listeners/events/card-replies.js';
import { isEngaged } from '../../../listeners/events/message.js';
import { sessionStore } from '../../../thread-context/index.js';
import { BOT, fakeSlack, INTERNAL, ist, tsOf } from '../../fixtures/fake-slack.js';

// These run on the real config, because the listeners load it themselves.
const PERSON = 'U0TEAMMATE';
const NOW = ist('2026-12-24 12:00');
const quiet = /** @type {any} */ ({ info: mock.fn(), error: mock.fn() });

function workspace() {
  const settings = onboardingSettings(loadConventions());
  const slack = fakeSlack({ [settings.channel]: [] });
  slack.clock.now = NOW;
  slack.channels.push({ id: settings.channel, name: 'pixelup-bot', is_member: true });
  return { slack, settings };
}
/** @param {any} slack @param {any} event */
const args = (slack, event) =>
  /** @type {any} */ ({
    client: slack.client,
    context: { botUserId: BOT, userId: event.user },
    event,
    logger: quiet,
    say: mock.fn(),
    setStatus: mock.fn(async () => assert.fail('the agent should not have started')),
  });
const proposal = (type = 'task') =>
  proposalStore.create({
    type: /** @type {any} */ (type),
    payload: { title: 'x', changes: [], projectName: 'Acme', summary: '', dropped: [] },
    requesterId: PERSON,
  });

beforeEach(() => {
  proposalStore._store.clear();
  resetResolverCache();
  quiet.error.mock.resetCalls();
});

describe('who answers a reply in a thread', () => {
  it('the agent does where a card of its own waits, but not under a dashboard card', () => {
    assert.strictEqual(isEngaged('C1', '1.0'), false);
    proposalStore.attachMessage(proposal().id, 'C1', '1.5', '1.0');
    proposalStore.attachMessage(proposal('dashboard_sync').id, 'C1', '2.0');
    assert.strictEqual(isEngaged('C1', '1.0'), true);
    assert.strictEqual(isEngaged('C1', '2.0'), false);
  });

  it('a tagged reply is answered once: the tag listener stays out where the message listeners answer', async () => {
    const { slack, settings } = workspace();
    const record = newRecord({ name: 'Zeta', key: 'zeta', paid_at: NOW, test: settings.dryRun });
    const card = await postCard({ client: slack.client, conventions: loadConventions(), record });
    const before = slack.client.chat.postMessage.mock.callCount();
    proposalStore.attachMessage(proposal('dashboard_sync').id, INTERNAL, '2.0');
    sessionStore.setSession(INTERNAL, '3.0', 'a-session');
    for (const [channel, thread_ts] of [
      [settings.channel, card.ts],
      [INTERNAL, '2.0'],
      [INTERNAL, '3.0'],
    ]) {
      const event = { type: 'app_mention', channel, user: PERSON, text: `<@${BOT}> change it`, ts: '9.0', thread_ts };
      const call = args(slack, event);
      await handleAppMentioned(call);
      assert.strictEqual(call.setStatus.mock.callCount(), 0, thread_ts);
      assert.strictEqual(call.say.mock.callCount(), 0, thread_ts);
    }
    assert.strictEqual(slack.client.chat.postMessage.mock.callCount(), before);
  });
});

describe('a reply under a card that is gone', () => {
  /** @param {any[]} blocks */
  async function under(blocks, over = {}) {
    const { slack } = workspace();
    const root = tsOf(NOW);
    slack.store[INTERNAL].push({ type: 'message', user: BOT, ts: root, text: 'card', blocks });
    const send = async () => {
      const ts = tsOf(slack.clock.now + 60_000);
      const event = {
        channel: INTERNAL,
        user: PERSON,
        text: 'make it Friday',
        ts,
        thread_ts: root,
        parent_user_id: BOT,
      };
      await handleCardReply(args(slack, { ...event, ...over }));
    };
    return {
      send,
      answers: () => slack.store[INTERNAL].filter((m) => m.user === BOT && m.thread_ts).map((m) => m.text),
    };
  }

  it('says once that it expired', async () => {
    const { send, answers } = await under(buildApprovalCard(proposal()));
    proposalStore._store.clear();
    await send();
    await send();
    assert.deepStrictEqual(answers(), [
      'This card has expired, so I can’t change it any more. Tag me with what you need and I’ll make a new one.',
    ]);
    assert.strictEqual(quiet.error.mock.callCount(), 0);
  });

  it('says nothing under a card that was dealt with, another message of the bot, or a person’s message', async () => {
    const done = buildResolvedCard(proposal(), { outcome: 'executed', actorId: PERSON });
    const card = buildApprovalCard(proposal());
    proposalStore._store.clear();
    for (const { send, answers } of [
      await under(done),
      await under([]),
      await under(card, { parent_user_id: PERSON }),
      await under(card, { bot_id: 'B2' }),
    ]) {
      await send();
      assert.deepStrictEqual(answers(), []);
    }
  });
});
