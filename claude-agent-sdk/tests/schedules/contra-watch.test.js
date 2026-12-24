import assert from 'node:assert';
import { beforeEach, describe, it } from 'node:test';

import { approveOnboarding, dismissOnboarding } from '../../approvals/onboarding.js';
import { onboardingSettings, recentCards } from '../../approvals/onboarding-record.js';
import { resetResolverCache } from '../../config/resolver.js';
import { checkContra, describeConnection, readingProblem } from '../../schedules/contra-watch.js';
import { conventionsOf, fakeSlack, HOUR, ist, setWelcomeLinks, TEAM } from '../fixtures/fake-slack.js';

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
  link: '',
  ...over,
});

/** @param {string} slug @param {any} [over] */
const link = (slug, over = {}) => ({
  slug,
  createdAt: NOW - HOUR,
  title: 'Zeta: Brand sprint',
  company: 'Zeta',
  guessed: false,
  ...over,
});

/** @param {any[]} payments @param {any} [source] @param {any[]} [links] @returns {any} */
const reading = (payments, source = {}, links = []) => ({
  payments,
  links,
  tools: [],
  sources: [
    {
      tool: 'list_contractor_transactions',
      rows: payments.length,
      used: payments.length,
      unreadable: [],
      error: '',
      ...source,
    },
    { tool: 'list_payment_links', rows: links.length, used: links.length, unreadable: [], error: '' },
  ],
});

function workspace() {
  const slack = fakeSlack({ [SALES]: [] });
  slack.clock.now = NOW;
  slack.channels.push({ id: SALES, name: 'sales', is_member: true });
  slack.users[LEAD] = { id: LEAD, team_id: TEAM, profile: { real_name: 'Lee Lead' } };
  /** @param {any[]} payments @param {any} [conventions] @param {any[]} [links] */
  const check = (payments, conventions = conv(), links = []) =>
    checkContra({
      client: slack.client,
      conventions,
      logger: quiet,
      now: NOW,
      read: async () => reading(payments, {}, links),
    });
  /** @param {any[]} links @param {any[]} [payments] @param {any} [conventions] */
  const checkLinks = (links, payments = [], conventions = conv()) => check(payments, conventions, links);
  return { ...slack, check, checkLinks };
}

beforeEach(() => {
  resetResolverCache();
  setWelcomeLinks();
});

describe('a new payment link on Contra', () => {
  const cardsIn = (/** @type {any} */ client, conventions = conv()) =>
    recentCards({ client, settings: onboardingSettings(conventions), now: NOW });

  it('gets one card with everything in it, sent to the person who approves, and creates nothing', async () => {
    const { client, store, checkLinks } = workspace();
    const conventions = conv({ cards_to: LEAD });
    assert.strictEqual((await checkLinks([link('s1')], [], conventions)).cards, 1);
    assert.strictEqual((await checkLinks([link('s1')], [], conventions)).cards, 0, 'not again at the next check');
    assert.strictEqual(store[SALES].length, 0);
    const [{ record }] = await cardsIn(client, conventions);
    assert.deepStrictEqual(
      [record.name, record.key, record.links, record.status, record.paid_at],
      ['Zeta', 'zeta', ['s1'], 'waiting', 0],
    );
    const [{ blocks }] = store[`D0${LEAD}`];
    const text = JSON.stringify(blocks);
    assert.match(text, /#zeta-internal.*#zeta-pixelup/);
    assert.match(text, /Welcome to our slack!/);
    assert.match(text, /onboarding_approve/);
    for (const fn of [client.conversations.create, client.conversations.inviteShared]) {
      assert.strictEqual(fn.mock.callCount(), 0);
    }
  });

  it('gets none when it is for a client we have, or for one who has a card', async () => {
    const { store, checkLinks } = workspace();
    const ours = link('s1', { title: 'Acme: Extra pages', company: 'Acme' });
    assert.deepStrictEqual(await checkLinks([ours]), { cards: 0, known: 0, problem: '' });
    assert.strictEqual(store[SALES].length, 0);
    // Two for the same new client: the first one made is the card.
    const second = link('s3', { title: 'Zeta: Website', createdAt: NOW - HOUR / 2 });
    assert.strictEqual((await checkLinks([second, link('s2')])).cards, 1);
    assert.match(store[SALES][0].text, /Zeta/);
    assert.match(JSON.stringify(store[SALES][0].blocks), /“Zeta: Brand sprint” was created/);
  });

  it('asks who it is for when the title doesn’t say, and says when the name is a guess', async () => {
    const { store, checkLinks } = workspace();
    await checkLinks([
      link('s1', { title: 'Brand sprint', company: '', createdAt: NOW - 2 * HOUR }),
      link('s2', { title: 'Yotta milestone 2', company: 'Yotta', guessed: true }),
    ]);
    const [unnamed, guessed] = store[SALES].map((m) => JSON.stringify(m.blocks));
    assert.match(unnamed, /Name missing/);
    assert.ok(!unnamed.includes('onboarding_approve'));
    assert.match(guessed, /took the name from the link’s title/);
  });

  it('takes a name like Yotta.com for the website too', async () => {
    const { client, checkLinks } = workspace();
    await checkLinks([link('s1', { title: 'Yotta.com', company: 'Yotta.com', guessed: true })]);
    const [{ record }] = await cardsIn(client);
    assert.deepStrictEqual([record.name, record.key, record.website], ['Yotta', 'yotta', 'yotta.com']);
  });

  it('has who paid added when it is paid, on the same card', async () => {
    const { client, store, checkLinks } = workspace();
    await checkLinks([link('s1')]);
    const payment = paid('1', { link: 's1', company: '' });
    assert.deepStrictEqual(await checkLinks([link('s1')], [payment]), { cards: 0, known: 0, problem: '' });
    await checkLinks([link('s1')], [payment]);
    const [{ record }] = await cardsIn(client);
    assert.deepStrictEqual([record.email, record.payments.length], ['jo@zeta.example', 1]);
    assert.strictEqual(store[SALES].filter((m) => !m.thread_ts).length, 1);
    assert.strictEqual(store[SALES].filter((m) => m.thread_ts).length, 1, 'said once in the thread');
  });

  it('is enough with its payment when both turn up at once', async () => {
    const { store, checkLinks } = workspace();
    await checkLinks([link('s1')], [paid('1', { link: 's1' })]);
    assert.strictEqual(store[SALES].filter((m) => !m.thread_ts).length, 1);
  });

  it('is caught when it is paid, if it was wrongly taken for a client we have', async () => {
    const { store, checkLinks } = workspace();
    const ours = link('s1', { title: 'Acme: Extra pages', company: 'Acme' });
    const payment = (/** @type {string} */ id) => paid(id, { link: 's1', company: 'Acme', email: '' });
    assert.strictEqual((await checkLinks([ours], [payment('1')])).known, 1);
    assert.match(JSON.stringify(store[SALES][0].blocks), /we already work with them/);
    assert.strictEqual((await checkLinks([ours], [payment('1'), payment('2')])).known, 1, 'each payment has its line');
  });

  it('doesn’t count when it was made before this was switched on', async () => {
    const { store, checkLinks } = workspace();
    await checkLinks([link('old', { createdAt: ist('2026-12-31 23:00') })]);
    assert.strictEqual(store[SALES].length, 0);
  });
});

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
    assert.match(JSON.stringify(store[SALES][2].blocks), /someone put their last card aside, as not a new client/);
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
    const { sources } = reading([]);
    for (const [i, what] of [/payments I read/, /payment links I read/].entries()) {
      const one = { payments: [], links: [], tools: [], sources: sources.filter((_s, at) => at !== i) };
      assert.match(readingProblem(one), what);
    }
  });

  it('describes a new connection so a person can check it', () => {
    const seen = reading([paid('1')], {}, [link('s1', { title: 'Yotta: Logo' })]);
    const text = describeConnection({ account: '@owner', reading: seen, since: NOW });
    assert.match(text, /connected as @owner/);
    assert.match(text, /5 Jan: Zeta, Jo Doe, for “Brand sprint”/);
    assert.match(text, /The newest payment link is “Yotta: Logo”, from 5 Jan/);
    assert.match(text, /A payment link made from 5 Jan on gets a card/);
  });
});
