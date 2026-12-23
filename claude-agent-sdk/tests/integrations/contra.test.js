import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { contraAccount, READ_TOOLS, readContra, sessionOf } from '../../integrations/contra.js';
import { mergePayments, readPayment, rowsIn } from '../../integrations/contra-payments.js';

const PAID_AT = '2027-01-05T10:00:00Z';
/** @param {any} row @param {any} [over] @returns {any} */
const read = (row, over = {}) => readPayment(row, { source: 'list_contractor_transactions', ...over });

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

  it('refuses a read that Contra says writes', async () => {
    const client = fakeClient([{ name: 'list_invoices_sent', annotations: { readOnlyHint: false } }], {});
    await assert.rejects(sessionOf(client).read('list_invoices_sent'), /changes something/);
    assert.strictEqual(client.callTool.mock.callCount(), 0);
  });
});

describe('reading payments', () => {
  it('follows pages, merges a payment listed twice, and survives one list failing', async () => {
    const row = (/** @type {number} */ n) => ({
      id: `t${n}`,
      status: 'COMPLETED',
      completedAt: PAID_AT,
      amount: 1000 + n,
      client: { name: 'Jo Doe', email: `jo${n}@zeta.example` },
    });
    const client = fakeClient(
      [
        {
          name: 'list_contractor_transactions',
          inputSchema: { properties: { first: { maximum: 20 }, after: {} } },
        },
        { name: 'list_invoices_sent' },
        { name: 'list_invoices_receivable' },
      ],
      {
        list_contractor_transactions: ({ after, first }) => {
          assert.strictEqual(first, 20);
          return {
            transactions: {
              edges: [{ node: row(after ? 2 : 1) }],
              pageInfo: { hasNextPage: !after, endCursor: 'c1' },
            },
          };
        },
        list_invoices_sent: () => ({ invoices: [{ ...row(1), id: 'i1', title: 'Brand sprint' }] }),
        list_invoices_receivable: () => {
          throw new Error('timeout');
        },
      },
    );
    const { payments, sources } = await readContra(sessionOf(client));
    assert.deepStrictEqual(
      payments.map((p) => [p.ids, p.title]),
      [
        [['list_contractor_transactions:t1', 'list_invoices_sent:i1'], 'Brand sprint'],
        [['list_contractor_transactions:t2'], ''],
      ],
    );
    assert.deepStrictEqual(
      sources.map((s) => Boolean(s.error)),
      [false, false, true],
    );
  });

  it('finds the rows however they are wrapped', () => {
    for (const answer of [[{ id: 1 }], { items: [{ id: 1 }] }, { data: { x: { edges: [{ node: { id: 1 } }] } } }]) {
      assert.deepStrictEqual(rowsIn(answer), [{ id: 1 }]);
    }
    assert.deepStrictEqual(rowsIn({ items: [], total: 0 }), []);
    assert.deepStrictEqual(rowsIn(null), []);
  });

  it('knows paid from not paid, and says so when it can’t tell', () => {
    const row = { id: 'a', createdAt: PAID_AT };
    assert.ok(read({ ...row, status: 'paid' }).payment);
    assert.ok(read({ ...row, isPaid: true }).payment);
    assert.ok(read({ ...row, paidAt: PAID_AT }).payment);
    for (const status of ['PENDING', 'draft', 'In progress', 'REFUNDED', 'Overdue']) {
      assert.ok(read({ ...row, status }).skipped, status);
    }
    assert.ok(read({ ...row, status: 'PAID', type: 'WITHDRAWAL' }).skipped);
    assert.match(read({ ...row, status: 'WOBBLY' }).unreadable, /WOBBLY/);
    assert.match(read(row).unreadable, /no status/);
    assert.match(read({ status: 'PAID' }).unreadable, /no id/);
    assert.match(read({ id: 'a', status: 'PAID' }).unreadable, /no date/);
  });

  it('counts a project from the moment it exists', () => {
    const project = { id: 'p', title: 'New site', status: 'ACTIVE', createdAt: PAID_AT };
    assert.ok(read(project, { isProject: true }).payment);
    assert.ok(read({ ...project, status: 'DRAFT' }, { isProject: true }).skipped);
  });

  it('takes the client’s details, and never ours', () => {
    const { payment } = read(
      {
        id: 'a',
        status: 'PAID',
        paidAt: PAID_AT,
        recipient: { name: 'Us', email: 'pay@ours.example' },
        sender: { profile: { firstName: 'Jo', lastName: 'Doe' }, email: 'Jo@Zeta.example', company: { name: 'Zeta' } },
        project: { title: 'Brand sprint' },
      },
      { ownDomains: ['ours.example'] },
    );
    assert.deepStrictEqual(
      [payment.payer, payment.email, payment.company, payment.title],
      ['Jo Doe', 'jo@zeta.example', 'Zeta', 'Brand sprint'],
    );
    const flat = read({ id: 'b', status: 'PAID', paidAt: PAID_AT, clientName: 'Jo', clientEmail: 'jo@zeta.example' });
    assert.deepStrictEqual([flat.payment.payer, flat.payment.email], ['Jo', 'jo@zeta.example']);
  });

  it('does not merge two payments from the same list, or from different people', () => {
    const p = (/** @type {any} */ over) => ({
      ids: ['a:1'],
      paidAt: 1,
      payer: 'Jo',
      company: '',
      email: '',
      website: '',
      title: '',
      amount: '5',
      ...over,
    });
    assert.strictEqual(mergePayments([p({}), p({ ids: ['a:2'] })]).length, 2);
    assert.strictEqual(mergePayments([p({}), p({ ids: ['b:2'], payer: 'Al' })]).length, 2);
    assert.strictEqual(mergePayments([p({}), p({ ids: ['b:2'] })]).length, 1);
  });
});

describe('who signed in', () => {
  it('is named by handle', async () => {
    const whoami = { isAuthenticated: true, visitor: { userAccount: { profile: { username: 'owner' } } } };
    const client = fakeClient([{ name: 'whoami' }], { whoami: () => whoami });
    assert.strictEqual(await contraAccount(sessionOf(client)), '@owner');
  });
});
