import assert from 'node:assert';
import { beforeEach, describe, it } from 'node:test';

import { approveOnboarding, dismissOnboarding } from '../../approvals/onboarding.js';
import { onboardingSettings, recentCards } from '../../approvals/onboarding-record.js';
import { resetResolverCache } from '../../config/resolver.js';
import { checkContra, describeConnection, readingProblem } from '../../schedules/contra-watch.js';
import { conventionsOf, fakeSlack, HOUR, ist, TEAM } from '../fixtures/fake-slack.js';

const LEAD = 'U0LEADLEAD';
const SALES = 'C0SALESTEAM';
const NOW = ist('2027-01-05 12:00');
const quiet = { info: () => {}, error: () => {} };

/** @param {any} [over] @returns {any} */
const conv = (over = {}) => ({
  ...conventionsOf(),
  onboarding: {
    enabled: true,
    dry_run: false,
    channel: SALES,
    approvers: [LEAD],
    team: [LEAD],
    payments_since: '2027-01-01',
    ...over,
  },
});

/** @param {string} id @param {any} [over] */
const paid = (id, over = {}) => ({
  ids: [`list_contractor_transactions:${id}`],
  paidAt: NOW - HOUR,
  payer: 'Jo Doe',
  company: 'Zeta',
  email: 'jo@zeta.example',
  website: '',
  title: 'Brand sprint',
  earlier: [],
  ...over,
});

/** @param {any[]} payments @param {any} [source] @returns {any} */
const reading = (payments, source = {}) => ({
  payments,
  tools: [],
  sources: [
    {
      tool: 'list_contractor_transactions',
      rows: payments.length,
      payments: payments.length,
      unreadable: [],
      error: '',
      ...source,
    },
  ],
});

function workspace() {
  const slack = fakeSlack({ [SALES]: [] });
  slack.clock.now = NOW;
  slack.channels.push({ id: SALES, name: 'sales', is_member: true });
  slack.users[LEAD] = { id: LEAD, team_id: TEAM, profile: { real_name: 'Lee Lead' } };
  /** @param {any[]} payments @param {any} [conventions] */
  const check = (payments, conventions = conv()) =>
    checkContra({ client: slack.client, conventions, logger: quiet, now: NOW, read: async () => reading(payments) });
  return { ...slack, check };
}

beforeEach(() => resetResolverCache());

describe('watching Contra', () => {
  it('posts one card for a new client’s payment, and none at the next check or after a restart', async () => {
    const { store, check, client } = workspace();
    assert.deepStrictEqual(await check([paid('1')]), { cards: 1, known: 0, problem: '' });
    assert.deepStrictEqual(await check([paid('1')]), { cards: 0, known: 0, problem: '' });
    assert.strictEqual(store[SALES].length, 1);
    const [{ record }] = await recentCards({ client, settings: onboardingSettings(conv()), now: NOW });
    assert.deepStrictEqual(
      [record.name, record.key, record.email, record.website, record.status],
      ['Zeta', 'zeta', 'jo@zeta.example', 'zeta.example', 'waiting'],
    );
  });

  it('only notes a payment from a client we have', async () => {
    const { store, check } = workspace();
    assert.deepStrictEqual(await check([paid('1', { company: 'Acme', email: '' })]), {
      cards: 0,
      known: 1,
      problem: '',
    });
    const text = JSON.stringify(store[SALES][0].blocks);
    assert.match(text, /Nothing to set up: we already work with them/);
    assert.ok(!text.includes('onboarding_approve'));
    assert.ok(!text.includes(`<@${LEAD}>`), 'nobody is pinged');
  });

  it('only notes a second payment while the first card is open, done or put aside', async () => {
    const { client, store, check } = workspace();
    await check([paid('1')]);
    assert.strictEqual((await check([paid('1'), paid('2')])).known, 1);
    assert.match(JSON.stringify(store[SALES][1].blocks), /still waiting for approval/);
    await dismissOnboarding({
      client,
      conventions: conv(),
      channelId: SALES,
      ts: store[SALES][0].ts,
      rev: 1,
      userId: LEAD,
    });
    assert.strictEqual((await check([paid('3')])).known, 1);
    assert.match(JSON.stringify(store[SALES][2].blocks), /aren’t a new client/);
  });

  it('knows a payer again by name, since most payments come without an email', async () => {
    const { store, check } = workspace();
    const unnamed = { company: '', email: '', title: 'Retainer' };
    assert.strictEqual((await check([paid('1', unnamed)])).cards, 1);
    assert.strictEqual((await check([paid('2', unnamed)])).known, 1);
    assert.strictEqual((await check([paid('3', { ...unnamed, payer: 'Al Doe' })])).cards, 1);
    assert.strictEqual(store[SALES].length, 3);
  });

  it('makes a card for a second company of the same person', async () => {
    const { check } = workspace();
    const [one, two] = ['Zeta', 'Yotta'].map((company, i) => paid(String(i), { company, email: '' }));
    assert.strictEqual((await check([one, two])).cards, 2);
  });

  it('goes by what the same person paid for before', async () => {
    const { store, check } = workspace();
    const retainer = { company: '', email: '', title: 'Retainer' };
    assert.strictEqual((await check([paid('1', { ...retainer, earlier: ['Acme: Brand sprint'] })])).known, 1);
    assert.match(JSON.stringify(store[SALES][0].blocks), /the same person paid for “Acme: Brand sprint” before/);
    const unknown = { ...retainer, payer: 'Al Doe', earlier: ['Yotta: Logo'] };
    assert.strictEqual((await check([paid('2', unknown)])).cards, 1);
    assert.match(JSON.stringify(store[SALES][1].blocks), /They paid us before, for “Yotta: Logo”/);
    const second = { company: 'Omega', email: '', payer: 'Sam Doe', earlier: ['Acme: Brand sprint'] };
    assert.strictEqual((await check([paid('3', second)])).cards, 1, 'a company we don’t know is new');
  });

  it('recognises a client it has set up itself', async () => {
    const { client, store, check } = workspace();
    await check([paid('1')]);
    const ts = store[SALES][0].ts;
    const args = {
      client,
      sender: client,
      conventions: conv(),
      channelId: SALES,
      ts,
      rev: 1,
      userId: LEAD,
      logger: quiet,
    };
    assert.strictEqual(await approveOnboarding(args), '');
    assert.strictEqual((await check([paid('2', { email: 'al@zeta.example', company: '' })])).known, 1);
  });

  it('ignores payments from before it was switched on, without reading Slack', async () => {
    const { client, store, check } = workspace();
    await check([paid('old', { paidAt: ist('2026-12-31 23:00') })]);
    assert.strictEqual(store[SALES].length, 0);
    assert.strictEqual(client.conversations.history.mock.callCount(), 0);
  });

  it('still makes a card when it doesn’t know who paid, but not one that can be approved', async () => {
    const { store, check } = workspace();
    assert.strictEqual((await check([paid('1', { company: '', email: 'jo@gmail.com' })])).cards, 1);
    const text = JSON.stringify(store[SALES][0].blocks);
    assert.match(text, /Name missing/);
    assert.ok(!text.includes('onboarding_approve'));
  });

  it('spreads out a burst', async () => {
    const { store, check } = workspace();
    const many = [...Array(7).keys()].map((n) => paid(String(n), { company: `New ${n}`, email: `a@new${n}.example` }));
    assert.strictEqual((await check(many)).cards, 5);
    assert.strictEqual((await check(many)).cards, 2);
    assert.strictEqual(store[SALES].length, 7);
  });

  it('keeps test cards and real ones apart', async () => {
    const { store, check } = workspace();
    await check([paid('1')], conv({ dry_run: true }));
    assert.strictEqual(store[SALES].length, 0);
    assert.strictEqual((await check([paid('1')])).cards, 1);
  });
});

describe('noticing that Contra can’t be read', () => {
  it('knows an empty account from answers it does not understand', () => {
    assert.strictEqual(readingProblem(reading([])), '');
    assert.match(readingProblem(reading([], { rows: 2, unreadable: ['status X'] })), /status X/);
    assert.strictEqual(readingProblem(reading([], { error: 'timeout' })), 'timeout');
    assert.match(readingProblem({ payments: [], tools: [], sources: [] }), /not there any more/);
  });

  it('describes a new connection so a person can check it', () => {
    const text = describeConnection({ account: '@owner', reading: reading([paid('1')]), since: NOW });
    assert.match(text, /connected as @owner/);
    assert.match(text, /5 Jan: Zeta, Jo Doe, for “Brand sprint”/);
    assert.match(text, /A new project counts once its first payment comes in/);
  });
});
