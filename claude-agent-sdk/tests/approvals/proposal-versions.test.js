import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

import { createProposalTools } from '../../agent/tools/proposals.js';
import { describeWaiting } from '../../approvals/proposal-versions.js';
import { proposalStore } from '../../approvals/store.js';
import { resetResolverCache } from '../../config/resolver.js';
import { handleProposalApprove } from '../../listeners/actions/approval-buttons.js';

const ASKER = 'U000000MEMBR';
const LEAD = 'U0000000LEAD';
const conventions = /** @type {any} */ ({
  clients: {},
  users: {
    [ASKER]: { name: 'Example Designer', clickup_user_id: 2, role: 'member' },
    [LEAD]: { name: 'Example Lead', clickup_user_id: 1, role: 'lead' },
  },
  channels: { drafts_channel_id: '' },
  internal_lists: { automation_ideas: { list_id: '1' } },
});

/** A thread in Slack where the bot is asked things. */
function setUp() {
  let n = 0;
  const client = /** @type {any} */ ({
    chat: {
      postMessage: mock.fn(async (/** @type {any} */ args) => ({ channel: args.channel, ts: `2.${++n}` })),
      update: mock.fn(async () => ({ ok: true })),
    },
    conversations: { info: mock.fn(async () => ({ channel: { name: 'acme-internal' } })) },
  });
  /** One message to the agent, in which it proposes this. @param {any} args @param {string} [userId] */
  const propose = async (args, userId = ASKER, threadTs = '1.0') => {
    const deps = /** @type {any} */ ({ client, userId, channelId: 'C1', threadTs });
    const tools = createProposalTools(deps, conventions);
    const tool = /** @type {any} */ (tools.find((t) => t.name === 'propose_automation_idea'));
    return (await tool.handler(args, {})).content[0].text;
  };
  return { client, propose, waiting: () => proposalStore.waitingIn('C1', '1.0') };
}

beforeEach(() => {
  proposalStore._store.clear();
  resetResolverCache();
});

describe('changing a card the agent made', () => {
  it('posts the changed card in the thread, closes the old one, and keeps who asked for it', async () => {
    const { client, propose, waiting } = setUp();
    await propose({ title: 'Sync invoices' });
    const [old] = waiting();
    const answer = await propose({ title: 'Sync invoices weekly', replaces: old.id }, LEAD);
    assert.match(answer, /as version 2/);
    const [next, ...others] = waiting();
    assert.strictEqual(others.length, 0);
    assert.strictEqual(next.payload.title, 'Sync invoices weekly');
    assert.strictEqual(next.requesterId, ASKER);
    assert.strictEqual(proposalStore.get(old.id)?.status, 'replaced');
    const closed = client.chat.update.mock.calls[0].arguments[0];
    assert.strictEqual(closed.ts, old.messageTs);
    assert.doesNotMatch(JSON.stringify(closed.blocks), /"actions"|reply in this thread/);
    assert.match(JSON.stringify(client.chat.postMessage.mock.calls[1].arguments[0].blocks), /version 2/);
  });

  it('makes a tap on the old card harmless', async () => {
    const { client, propose, waiting } = setUp();
    await propose({ title: 'A' });
    const [old] = waiting();
    await propose({ title: 'B', replaces: old.id });
    const respond = mock.fn(async (/** @type {any} */ _message) => {});
    const body = { user: { id: LEAD }, actions: [{ value: old.id }] };
    const logger = { info() {}, error() {} };
    await handleProposalApprove(/** @type {any} */ ({ ack: async () => {}, body, client, logger, respond }));
    assert.match(respond.mock.calls[0].arguments[0].text, /newer version is further down/);
    assert.strictEqual(waiting()[0].status, 'pending');
  });

  it('never leaves two cards for one thing: the agent has to say whether it is a change', async () => {
    const { client, propose, waiting } = setUp();
    await propose({ title: 'A' });
    assert.match(await propose({ title: 'B' }), /Nothing posted yet/);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 1);
    await propose({ title: 'Something else', replaces: 'none' });
    assert.strictEqual(waiting().length, 2);
  });

  it('refuses a card from another thread, one that was dealt with, and people outside the team', async () => {
    const { propose, waiting } = setUp();
    await propose({ title: 'A' });
    const [old] = waiting();
    assert.match(await propose({ title: 'B', replaces: old.id }, ASKER, '9.0'), /not a waiting automation_idea card/);
    assert.match(await propose({ title: 'B', replaces: old.id }, 'U0STRANGER'), /only someone on the team/);
    proposalStore.setStatus(old.id, 'executed');
    assert.match(await propose({ title: 'B', replaces: old.id }), /not a waiting automation_idea card/);
  });

  it('keeps the old card when the new one can’t be posted', async () => {
    const { client, propose, waiting } = setUp();
    await propose({ title: 'A' });
    const [old] = waiting();
    client.chat.postMessage = mock.fn(async () => {
      throw new Error('slack down');
    });
    await assert.rejects(propose({ title: 'B', replaces: old.id }), /slack down/);
    assert.deepStrictEqual(
      waiting().map((p) => p.id),
      [old.id],
    );
  });
});

describe('what the agent is told about waiting cards', () => {
  it('names each with its content, and nothing when there are none', async () => {
    const { propose, waiting } = setUp();
    assert.strictEqual(describeWaiting(waiting()), '');
    await propose({ title: 'Sync invoices' });
    const text = describeWaiting(waiting());
    assert.match(text, new RegExp(`id ${waiting()[0].id}, automation_idea: .*Sync invoices`));
    assert.match(text, /You cannot approve a card/);
  });
});
