import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { contraAccount, READ_TOOLS, readContra, sessionOf } from '../../integrations/contra.js';
import {
  buyerIn,
  companyIn,
  earlierWork,
  invoicedTo,
  readLink,
  readPayment,
} from '../../integrations/contra-payments.js';

const PAID_AT = '2027-01-05T10:00:00.000Z';
/** An entry of Contra's wallet log, as it really looks. @param {string} kind @param {any} [over] */
const entry = (kind, over = {}) => ({
  id: 'tx1',
  type: `ContractorWallet${kind}Transaction`,
  statusLabel: 'SUCCEEDED',
  transactionTime: PAID_AT,
  amount: '4242.00',
  description: 'Brand Sprint',
  paidProject: null,
  paymentLink: null,
  payout: null,
  ...over,
});
/** @param {any} row @returns {any} */
const read = (row) => readPayment(row);
const link = (/** @type {string} */ title, slug = 's1') => ({ paymentLink: { slug, title } });
/** @param {string} firstName @param {string | null} emailAddress */
const customer = (firstName, emailAddress) => ({ customer: { firstName, lastName: 'Doe', emailAddress } });

const readOnlyHint = true;
const ALL_TOOLS = [...READ_TOOLS].map((name) => ({ name, annotations: { readOnlyHint } }));

/** @param {any[]} tools @param {Record<string, (args: any) => any>} answers */
function fakeClient(tools, answers) {
  return /** @type {any} */ ({
    listTools: mock.fn(async () => ({ tools })),
    callTool: mock.fn(async ({ name, arguments: args }) => ({
      content: [{ type: 'text', text: JSON.stringify(answers[name](args)) }],
    })),
  });
}

describe('what the bot may do on Contra', () => {
  it('only calls the reads it knows, whatever it is asked', async () => {
    const client = fakeClient([{ name: 'send_payment' }, { name: 'whoami' }], {});
    for (const name of ['send_payment', 'withdraw', 'create_invoice', 'list_client_transactions']) {
      await assert.rejects(sessionOf(client).read(name), /not on the read list/);
    }
    assert.strictEqual(client.callTool.mock.callCount(), 0);
    for (const name of READ_TOOLS) assert.match(name, /^(list_|whoami$)/);
  });

  it('refuses anything Contra does not itself mark as read-only', async () => {
    for (const annotations of [undefined, {}, { readOnlyHint: false }, { readOnlyHint, destructiveHint: true }]) {
      const client = fakeClient([{ name: 'list_invoices_sent', annotations }], {});
      await assert.rejects(sessionOf(client).read('list_invoices_sent'), /doesn't mark it as read-only/);
      assert.strictEqual(client.callTool.mock.callCount(), 0);
    }
    await assert.rejects(sessionOf(fakeClient([], {})).read('whoami'), /read-only/);
  });
});

describe('reading one entry', () => {
  it('counts every way a client can pay', () => {
    for (const kind of [
      'PaidProjectPayment',
      'PaymentLinkPayment',
      'StandaloneInvoicePayment',
      'InboundBankTransfer',
      'SubscriptionPayment',
    ]) {
      const { payment } = read(entry(kind));
      assert.deepStrictEqual(
        [payment.ids, payment.paidAt],
        [['list_contractor_transactions:tx1'], Date.parse(PAID_AT)],
      );
      assert.ok(!JSON.stringify(payment).includes('4242'), 'the amount is not kept');
    }
  });

  it('leaves out money that is not a client paying, or not paid yet', () => {
    for (const kind of [
      'Payout',
      'WorkspaceTransfer',
      'ReferralConversionReward',
      'BillPaymentFromContractorWallet',
      'DisputeResolution',
      'PaymentLinkPaymentRefund',
    ]) {
      assert.ok(read(entry(kind)).skipped, kind);
    }
    for (const statusLabel of ['PENDING', 'Processing', 'FAILED', 'REFUNDED']) {
      assert.ok(read(entry('PaidProjectPayment', { statusLabel })).skipped, statusLabel);
    }
  });

  it('says so when it can’t tell', () => {
    assert.match(read(entry('Wobble')).unreadable, /called Wobble/);
    assert.match(read(entry('PaidProjectPayment', { statusLabel: 'WOBBLY' })).unreadable, /WOBBLY/);
    assert.match(read(entry('PaidProjectPayment', { statusLabel: null })).unreadable, /no status/);
    assert.match(read(entry('PaidProjectPayment', { transactionTime: '' })).unreadable, /no date/);
    assert.match(read(entry('PaidProjectPayment', { id: '' })).unreadable, /no id/);
  });

  it('knows what it was for, and where to look up who paid', () => {
    const project = read(
      entry('PaidProjectPayment', {
        description: 'Zeta: Brand Sprint - 25% deposit',
        paidProject: { paidProjectId: 'p1', title: 'Zeta: Brand Sprint' },
      }),
    );
    assert.deepStrictEqual([project.payment.title, project.payment.company], ['Zeta: Brand Sprint', 'Zeta']);
    assert.strictEqual(project.lookup.projectId, 'p1');

    const bought = read(
      entry('PaymentLinkPayment', { description: 'Zeta / 1st month: Jo Doe', ...link('Zeta / 1st month') }),
    );
    assert.deepStrictEqual([bought.payment.payer, bought.payment.company], ['Jo Doe', 'Zeta']);
    assert.strictEqual(bought.lookup.linkSlug, 's1');

    const invoice = read(entry('InboundBankTransfer', { description: 'Retainer (50% advance): Invoice #26-061' }));
    assert.deepStrictEqual([invoice.payment.title, invoice.payment.company], ['Retainer (50% advance)', '']);
    assert.strictEqual(invoice.lookup.invoiceNumber, '26-061');

    const wire = read(entry('InboundBankTransfer', { description: 'External wire: Zeta Inc     ' }));
    assert.strictEqual(wire.payment.company, 'Zeta Inc');
  });

  it('takes a client’s name from a title only when it is clearly one', () => {
    for (const [title, name] of [
      ['Zeta: Brand Sprint + Website (3 to 5 pages)', 'Zeta'],
      ['Zeta Labs: 10-Day Brand Sprint, 50% deposit', 'Zeta Labs'],
      ['Zeta / Follow up Sprint', 'Zeta'],
      ['Brand Sprint + Landing Page: 50% deposit', ''],
      ['Additional pages: Blog, About Us', ''],
      ['Web + AEO Sprint (Deposit, 50%)', ''],
      ['Zeta Rebrand and Website', ''],
      ['', ''],
    ]) {
      assert.strictEqual(companyIn(title), name, title);
    }
  });

  it('reads a payment link: who it is for, and whether that is a guess', () => {
    const one = (/** @type {any} */ over) => /** @type {any} */ (readLink({ slug: 's1', createdAt: PAID_AT, ...over }));
    for (const [title, company, guessed] of [
      ['Zeta: Brand Sprint', 'Zeta', false],
      ['Zeta / 2nd month', 'Zeta', false],
      ['Zeta milestone 2', 'Zeta', true],
      ['Zeta 50%', 'Zeta', true],
      ['Zeta Landing Page Development', 'Zeta', true],
      ['Zeta.com', 'Zeta.com', true],
      ['Brand Sprint (deposit link)', '', false],
      ['Website Design + Dev', '', false],
      ['LinkedIn Campaign', '', false],
      ['', '', false],
    ]) {
      const got = one({ title }).link;
      assert.deepStrictEqual([got.company, got.guessed], [company, guessed], String(title));
    }
    assert.deepStrictEqual(one({ title: 'Zeta: Sprint', amount: 4242 }).link, {
      slug: 's1',
      createdAt: Date.parse(PAID_AT),
      title: 'Zeta: Sprint',
      company: 'Zeta',
      guessed: false,
    });
    assert.ok(one({ archivedAt: PAID_AT }).skipped);
    assert.match(one({ slug: '' }).unreadable, /without an address/);
    assert.match(one({ createdAt: null }).unreadable, /without a date/);
  });

  it('keeps which link a payment came through', () => {
    assert.strictEqual(read(entry('PaymentLinkPayment', link('Zeta: Sprint'))).payment.link, 's1');
    assert.strictEqual(read(entry('PaidProjectPayment')).payment.link, '');
  });

  it('finds the buyer by name, and never mixes up two buyers of one link', () => {
    const rows = [customer('Jo', 'Jo@Zeta.example'), customer('Al', 'al@other.example')];
    assert.deepStrictEqual(buyerIn(rows, 'jo doe'), { name: 'Jo Doe', email: 'jo@zeta.example' });
    assert.deepStrictEqual(buyerIn(rows, 'Sam Doe'), { name: 'Sam Doe', email: '' });
    assert.deepStrictEqual(buyerIn(rows, ''), { name: '', email: '' });
    assert.deepStrictEqual(buyerIn([rows[0], rows[0]], ''), { name: 'Jo Doe', email: 'jo@zeta.example' });
    assert.deepStrictEqual(buyerIn([customer('Jo', null)], 'Jo Doe'), { name: 'Jo Doe', email: '' });
    const twice = [customer('Jo', 'jo@zeta.example'), customer('Jo', 'jo@other.example')];
    assert.strictEqual(buyerIn(twice, 'Jo Doe').email, '', 'two people can share a name');
  });
});

describe('invoices', () => {
  const at = '2026-12-01T00:00:00Z';
  const invoice = (/** @type {any} */ over) => ({ status: 'PAID', creationDate: at, clientName: 'Jo Doe', ...over });

  it('are matched by number and title, because numbers repeat', () => {
    const invoices = [
      invoice({ invoiceNumber: '26-001', title: 'Sprint' }),
      invoice({ invoiceNumber: '26-001', title: 'Website', clientName: 'Al Doe' }),
    ];
    assert.strictEqual(invoicedTo(invoices, { invoiceNumber: '26-001', title: 'Website' }), 'Al Doe');
    assert.strictEqual(invoicedTo(invoices, { invoiceNumber: '26-001', title: 'Logo' }), '');
    assert.strictEqual(invoicedTo(invoices, { invoiceNumber: undefined, title: 'Sprint' }), '');
    const unsure = [...invoices, invoice({ invoiceNumber: '26-001', title: 'Sprint', clientName: 'Sam Doe' })];
    assert.strictEqual(invoicedTo(unsure, { invoiceNumber: '26-001', title: 'Sprint' }), '');
  });

  it('show what someone paid for before', () => {
    /** @type {any} */
    const payment = { payer: 'Jo Doe', title: 'Retainer', paidAt: Date.parse(PAID_AT) };
    const invoices = [
      invoice({ title: 'Zeta: Logo', creationDate: '2026-10-01T00:00:00Z' }),
      invoice({ title: 'Zeta: Sprint' }),
      invoice({ title: 'Zeta: Sprint' }),
      invoice({ title: 'Retainer' }),
      invoice({ title: 'Not paid', status: 'UNPAID' }),
      invoice({ title: 'Later', creationDate: '2027-02-01T00:00:00Z' }),
      invoice({ title: 'Someone else', clientName: 'Al Doe' }),
    ];
    assert.deepStrictEqual(earlierWork(invoices, payment), ['Zeta: Sprint', 'Zeta: Logo']);
    assert.deepStrictEqual(earlierWork(invoices, { ...payment, payer: '' }), []);
  });
});

describe('reading the account', () => {
  const log = [
    entry('PaymentLinkPayment', { id: 'a', description: 'Zeta: Sprint: Jo Doe', ...link('Zeta: Sprint') }),
    entry('PaidProjectPayment', { id: 'b', paidProject: { paidProjectId: 'p2', title: 'Site' } }),
    entry('StandaloneInvoicePayment', { id: 'c', description: 'Sprint: Invoice #26-001' }),
    entry('Payout', { id: 'd' }),
  ];
  const madeLink = { slug: 's1', title: 'Zeta: Sprint', createdAt: PAID_AT, archivedAt: null };
  const answers = {
    list_contractor_transactions: () => ({ ok: true, balance: {}, pageCount: 1, transactions: log }),
    list_payment_links: () => ({ pageCount: 1, paymentLinks: [madeLink] }),
    list_payment_link_transactions: ({ slug }) => ({
      transactions: slug === 's1' ? [customer('Jo', 'jo@zeta.example')] : [],
    }),
    list_paid_projects: ({ after }) => ({
      pageInfo: { hasNextPage: !after, endCursor: 'c1' },
      projects: [after ? { id: 'p2', counterparty: { name: 'Al Doe' } } : { id: 'p1' }],
    }),
    list_invoices_sent: () => ({
      pageCount: 1,
      invoices: [{ invoiceNumber: '26-001', clientName: 'Sam Doe', title: 'Sprint', contractorName: 'Us Name' }],
    }),
  };

  it('puts each payment together with who paid', async () => {
    const { payments, links, sources } = await readContra(sessionOf(fakeClient(ALL_TOOLS, answers)));
    assert.deepStrictEqual(
      payments.map((p) => [p.payer, p.email]),
      [
        ['Jo Doe', 'jo@zeta.example'],
        ['Al Doe', ''],
        ['Sam Doe', ''],
      ],
    );
    assert.deepStrictEqual(sources, [
      { tool: 'list_contractor_transactions', rows: 4, used: 3, unreadable: [], error: '' },
      { tool: 'list_payment_links', rows: 1, used: 1, unreadable: [], error: '' },
    ]);
    assert.deepStrictEqual(
      links.map((l) => [l.slug, l.company]),
      [['s1', 'Zeta']],
    );
  });

  it('leaves out archived links, and minds only recent ones it can’t read', async () => {
    const client = fakeClient(ALL_TOOLS, {
      ...answers,
      list_payment_links: () => ({
        pageCount: 1,
        paymentLinks: [
          madeLink,
          { ...madeLink, slug: 's2', archivedAt: PAID_AT },
          { ...madeLink, slug: '' },
          { ...madeLink, slug: '', createdAt: '2026-06-01T00:00:00.000Z' },
        ],
      }),
    });
    const { links, sources } = await readContra(sessionOf(client), { since: Date.parse('2027-01-01') });
    assert.deepStrictEqual(
      links.map((l) => l.slug),
      ['s1'],
    );
    assert.deepStrictEqual(sources[1].unreadable, ['a payment link without an address']);
    const asked = client.callTool.mock.calls.map((/** @type {any} */ c) => c.arguments[0]);
    const { pageSize } = asked.find((/** @type {any} */ a) => a.name === 'list_payment_links').arguments;
    assert.ok(pageSize <= 50, 'Contra refuses more');
  });

  it('doesn’t take one of us for the client', async () => {
    const ours = {
      ...answers,
      list_payment_link_transactions: () => ({ transactions: [customer('Jo', 'jo@ours.example')] }),
    };
    const { payments } = await readContra(sessionOf(fakeClient(ALL_TOOLS, ours)), { ownDomains: ['ours.example'] });
    assert.deepStrictEqual([payments[0].payer, payments[0].email, payments[0].company], ['', '', 'Zeta']);
    const byName = {
      ...answers,
      list_invoices_sent: () => ({ invoices: [{ title: 'x', contractorName: 'Jo Doe' }] }),
    };
    assert.strictEqual((await readContra(sessionOf(fakeClient(ALL_TOOLS, byName)))).payments[0].payer, '');
  });

  it('gives no payment without who paid when a list fails, so the next check tries again', async () => {
    const broken = {
      ...answers,
      list_payment_link_transactions: () => {
        throw new Error('timeout');
      },
    };
    const { payments, sources } = await readContra(sessionOf(fakeClient(ALL_TOOLS, broken)));
    assert.deepStrictEqual([payments, sources[0].error], [[], 'timeout']);
  });

  it('works without the lists Contra doesn’t offer', async () => {
    const tools = ALL_TOOLS.filter((t) => t.name === 'list_contractor_transactions');
    const { payments } = await readContra(sessionOf(fakeClient(tools, answers)));
    assert.deepStrictEqual(
      payments.map((p) => p.payer),
      ['Jo Doe', '', ''],
    );
    assert.deepStrictEqual((await readContra(sessionOf(fakeClient([], answers)))).sources, []);
  });

  it('reads back only as far as it has to, and minds only recent entries it can’t read', async () => {
    const old = { transactionTime: '2026-06-01T00:00:00.000Z' };
    const client = fakeClient(ALL_TOOLS, {
      ...answers,
      list_contractor_transactions: ({ pageIndex }) => ({
        pageCount: 9,
        transactions: pageIndex === 1 ? log : [entry('Wobble', { id: 'w' }), entry('Bobble', { id: 'x', ...old })],
      }),
    });
    const { sources } = await readContra(sessionOf(client), { since: Date.parse('2027-01-01') });
    assert.deepStrictEqual(sources[0].unreadable, ['a kind of entry called Wobble']);
    assert.strictEqual(sources[0].rows, 6);
  });
});

describe('who signed in', () => {
  it('is named by handle', async () => {
    const whoami = { isAuthenticated: true, visitor: { userAccount: { profile: { username: 'owner' } } } };
    const client = fakeClient(ALL_TOOLS, { whoami: () => whoami });
    assert.strictEqual(await contraAccount(sessionOf(client)), '@owner');
  });
});
