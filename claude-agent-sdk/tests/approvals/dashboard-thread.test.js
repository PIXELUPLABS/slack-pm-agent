import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

import { answerDashboardReplies } from '../../approvals/dashboard-thread.js';
import { proposalStore } from '../../approvals/store.js';
import { resetResolverCache } from '../../config/resolver.js';
import { drawDashboardCard } from '../../schedules/dashboard-sync.js';
import {
  BOT,
  CLIENT_CHANNEL,
  CONTACT,
  conventionsOf,
  DESIGNER,
  fakeSlack,
  INTERNAL,
  ist,
  TEAM,
  tsOf,
} from '../fixtures/fake-slack.js';

const LEAD = 'U0LEADLEAD';
const NOW = ist('2026-12-23 19:00');
const quiet = { error: mock.fn() };
const conventions = { ...conventionsOf(), users: { [LEAD]: { name: 'Lee Lead', clickup_user_id: 1, role: 'lead' } } };

const task = (/** @type {string} */ id, /** @type {string} */ title) => ({
  id,
  title,
  status: 'in_progress',
  workstream_id: 'ws1',
  week: 5,
  owner_id: null,
  needs_client_input: false,
  client_visible: true,
  parent_id: null,
  has_subtasks: false,
});
const view = /** @type {any} */ ({
  project: {
    slug: 'acme',
    name: 'Acme',
    client_name: 'Acme Inc',
    chat: 'slack',
    archived: false,
    kickoff_date: '2026-11-02',
    timezone: 'America/New_York',
    today: '2026-12-23',
    current_week: 5,
    total_weeks: 10,
  },
  team: [],
  workstreams: [{ id: 'ws1', slug: 'brand', name: 'Brand', start_week: 1, end_week: 6 }],
  tasks: [task('t1', 'Logo concepts'), task('t2', 'Homepage')],
  recent_updates: [],
});
const status = (/** @type {string} */ id, /** @type {string} */ to, reason = 'Sent to the client') => ({
  action: 'set_task_status',
  fields: { task_id: id, status: to },
  label: `“${id}” → ${to}`,
  reason,
});

/** @param {any} answer @returns {any} */
const model = (answer) =>
  mock.fn(async function* () {
    yield { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(answer) }] } };
  });

/** A dashboard card in the internal channel. @param {any[]} changes */
async function setUp(changes) {
  const slack = fakeSlack({});
  slack.clock.now = NOW;
  slack.users[LEAD] = { id: LEAD, team_id: TEAM, profile: { real_name: 'Lee Lead' } };
  const card = proposalStore.create({
    type: 'dashboard_sync',
    requesterId: 'dashboard-sync',
    payload: {
      slug: 'acme',
      projectName: 'Acme',
      channelId: CLIENT_CHANNEL,
      channelName: 'acme-pixelup',
      postChannelId: INTERNAL,
      postChannelName: 'acme-internal',
      dateKey: '2026-12-23',
      summary: '• Client asked for a darker logo',
      changes,
      dropped: [],
      activity: `<@${CONTACT}>: the logo could be darker`,
    },
  });
  const posted = await slack.client.chat.postMessage({ channel: INTERNAL, text: 'x', blocks: drawDashboardCard(card) });
  proposalStore.attachMessage(card.id, INTERNAL, posted.ts);
  let at = NOW + 60_000;
  /** @param {string} text @param {any} answer @param {string} [user] */
  const reply = async (text, answer, user = LEAD) => {
    at += 60_000;
    slack.clock.now = at + 1000;
    slack.store[INTERNAL].push({ type: 'message', user, text, ts: tsOf(at), thread_ts: posted.ts });
    const query = model(answer);
    const handled = await answerDashboardReplies({
      client: slack.client,
      conventions,
      channelId: INTERNAL,
      rootTs: posted.ts,
      logger: quiet,
      query,
      getView: async () => view,
    });
    return { handled, query };
  };
  const latest = () => proposalStore.waitingIn(INTERNAL, posted.ts).at(-1);
  const inThread = () => slack.store[INTERNAL].filter((m) => m.user === BOT && m.thread_ts);
  const root = () => JSON.stringify(slack.store[INTERNAL].find((m) => m.ts === posted.ts).blocks);
  return { slack, card, reply, latest, inThread, root };
}

beforeEach(() => {
  proposalStore._store.clear();
  resetResolverCache();
  quiet.error.mock.resetCalls();
});

describe('replying to a dashboard card', () => {
  it('posts a new version in the thread, keeps what nobody mentioned, and closes the old card', async () => {
    const { card, reply, latest, inThread, root, slack } = await setUp([
      status('t1', 'in_review'),
      status('t2', 'done'),
    ]);
    const { query } = await reply('homepage isn’t done, drop that', { action: 'edit', keep: [1], changes: [] });
    const next = /** @type {any} */ (latest());
    assert.strictEqual(next.version, 2);
    assert.strictEqual(next.payload.changes.length, 1);
    assert.strictEqual(next.payload.changes[0].fields.task_id, 't1');
    assert.strictEqual(next.payload.summary, card.payload.summary);
    assert.strictEqual(proposalStore.get(card.id)?.status, 'replaced');
    assert.match(root(), /version 2 is in this thread/);
    assert.doesNotMatch(root(), /"actions"/);
    assert.strictEqual(inThread().length, 1);
    assert.match(JSON.stringify(inThread()[0].blocks), /version 2.*"actions"/);
    assert.deepStrictEqual(slack.store[CLIENT_CHANNEL], [], 'nothing in the client channel');
    const { prompt } = query.mock.calls[0].arguments[0];
    assert.match(prompt, /2\. \{"action":"set_task_status","task_id":"t2"/);
    assert.match(prompt, /Lee Lead: homepage isn’t done/);
  });

  it('takes a change on a card that had none, so it can be approved', async () => {
    const { reply, latest, root } = await setUp([]);
    assert.doesNotMatch(root(), /"actions"/);
    await reply('logo is in review now', {
      action: 'edit',
      keep: [],
      changes: [{ action: 'set_task_status', task_id: 't1', status: 'in_review' }],
    });
    const [change] = /** @type {any} */ (latest()).payload.changes;
    assert.deepStrictEqual(change.fields, { task_id: 't1', status: 'in_review' });
    assert.match(change.reason, /Lee asked for it/);
  });

  it('corrects the summary, and changes the newest version next time', async () => {
    const { reply, latest } = await setUp([]);
    await reply('they said lighter', {
      action: 'edit',
      keep: [],
      changes: [],
      summary: '• Client asked for a lighter logo',
    });
    await reply('and bigger', {
      action: 'edit',
      keep: [],
      changes: [],
      summary: '• Client asked for a lighter, bigger logo',
    });
    assert.strictEqual(latest()?.version, 3);
    assert.match(latest()?.payload.summary, /lighter, bigger/);
    assert.strictEqual(proposalStore.waitingIn(INTERNAL, latest()?.threadTs).length, 1);
  });

  it('puts every change through the daily sync’s checks, and says why one can’t be made', async () => {
    const { card, reply, inThread } = await setUp([status('t1', 'in_review')]);
    await reply('mark the brochure done', {
      action: 'edit',
      keep: [1],
      changes: [{ action: 'set_task_status', task_id: 'made-up', status: 'done' }],
    });
    assert.strictEqual(proposalStore.get(card.id)?.status, 'pending');
    assert.match(inThread()[0].text, /^I can’t make that change: /);
  });

  it('listens to the team only, never approves from words, and asks when it isn’t clear', async () => {
    const { card, reply, inThread } = await setUp([status('t1', 'in_review')]);
    assert.strictEqual((await reply('drop it', { action: 'edit', keep: [] }, CONTACT)).query.mock.callCount(), 0);
    await reply('approved', { action: 'approve' });
    await reply('change the date', { action: 'question', question: 'Which task’s date?' }, DESIGNER);
    assert.deepStrictEqual(
      inThread().map((m) => m.text),
      ['I only start from the button. A lead can tap *Approve* on the latest card.', 'Which task’s date?'],
    );
    assert.strictEqual(proposalStore.get(card.id)?.status, 'pending');
  });

  it('leaves a card alone that was approved, and threads without one', async () => {
    const { card, reply } = await setUp([status('t1', 'in_review')]);
    proposalStore.setStatus(card.id, 'executed');
    const { handled, query } = await reply('drop it', { action: 'edit', keep: [] });
    assert.strictEqual(handled, false);
    assert.strictEqual(query.mock.callCount(), 0);
  });
});
