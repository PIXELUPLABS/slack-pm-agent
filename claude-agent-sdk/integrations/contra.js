import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { buyerIn, earlierWork, invoicedTo, readPayment, rowsIn, timeOf } from './contra-payments.js';
import { contraAccessToken } from './contra-signin.js';
import { CONTRA_MCP, serverUrl } from './mcp-servers.js';

/**
 * Reading payments from Contra, and nothing else. The bot never writes anything there.
 *
 * THIS LOGIN CAN SEND MONEY, post jobs and message people as the account's owner. Contra has no read-only
 * login, so the limit is here: `read` refuses every tool that isn't in READ_TOOLS, and any that Contra doesn't
 * itself mark as read-only. The agent never gets this connection. Don't add a tool here that isn't a plain read.
 */

/** Everything that came in or went out. `list_invoices_receivable` is not for this: those are bills we have to pay. */
export const PAYMENTS_TOOL = 'list_contractor_transactions';
/** Who paid, for each kind of payment. Only the buyers of a payment link come with an email. */
const PROJECTS_TOOL = 'list_paid_projects';
const INVOICES_TOOL = 'list_invoices_sent';
const BUYERS_TOOL = 'list_payment_link_transactions';
export const READ_TOOLS = new Set(['whoami', PAYMENTS_TOOL, PROJECTS_TOOL, INVOICES_TOOL, BUYERS_TOOL]);

const TIMEOUT_MS = 30_000;
const MAX_PAGES = 4;

/** @typedef {import('./contra-payments.js').Payment} Payment */
/** @typedef {{ name: string, inputSchema?: any, annotations?: { readOnlyHint?: boolean, destructiveHint?: boolean } }} Tool */

/**
 * @typedef {Object} ContraSession
 * @property {() => Promise<Tool[]>} tools
 * @property {(name: string, args?: Record<string, any>) => Promise<any>} read
 */

/**
 * What the log gave: how many entries, how many were payments, and the recent ones it could not understand.
 * @typedef {{ tool: string, rows: number, payments: number, unreadable: string[], error: string }} SourceReport
 */

/**
 * One connection to Contra.
 * @template T
 * @param {(session: ContraSession) => Promise<T>} work
 * @returns {Promise<T>}
 */
export async function withContra(work) {
  const open = async (/** @type {string} */ token) => {
    const client = new Client({ name: 'pixelup-labs-agent', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(serverUrl(CONTRA_MCP)), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport, { timeout: TIMEOUT_MS });
    return client;
  };
  const token = await contraAccessToken();
  /** @type {Client} */
  let client;
  try {
    client = await open(token);
  } catch (e) {
    if (!isRefusal(e)) throw e;
    client = await open(await contraAccessToken({ rejected: token }));
  }
  try {
    return await work(sessionOf(client));
  } finally {
    await client.close().catch(() => {});
  }
}

/** @param {any} e */
const isRefusal = (e) => e?.code === 401 || /\b401\b|unauthorized/i.test(String(e?.message));

/**
 * @param {Pick<Client, 'listTools' | 'callTool'>} client
 * @returns {ContraSession}
 */
export function sessionOf(client) {
  /** @type {Promise<Tool[]> | null} */
  let listed = null;
  const tools = () => {
    listed ??= (async () => {
      /** @type {Tool[]} */
      const all = [];
      /** @type {string | undefined} */
      let cursor;
      do {
        const page = await client.listTools(cursor ? { cursor } : {}, { timeout: TIMEOUT_MS });
        all.push(.../** @type {Tool[]} */ (page.tools));
        cursor = page.nextCursor;
      } while (cursor);
      return all;
    })();
    return listed;
  };
  return {
    tools,
    read: async (name, args = {}) => {
      if (!READ_TOOLS.has(name)) throw new Error(`Refusing to call Contra's ${name}: it is not on the read list.`);
      const { annotations } = (await tools()).find((t) => t.name === name) || {};
      if (annotations?.readOnlyHint !== true || annotations.destructiveHint === true) {
        throw new Error(`Refusing to call Contra's ${name}: Contra doesn't mark it as read-only.`);
      }
      const result = /** @type {any} */ (
        await client.callTool({ name, arguments: args }, undefined, { timeout: TIMEOUT_MS })
      );
      const text = (result.content || []).find((/** @type {any} */ c) => c.type === 'text')?.text || '';
      if (result.isError) throw new Error(`Contra's ${name} failed: ${text.slice(0, 200) || 'no reason given'}`);
      if (result.structuredContent) return result.structuredContent;
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`Contra's ${name} answered with something that isn't data.`);
      }
    },
  };
}

/**
 * The rows of a numbered list, newest first, until `enough` says stop.
 * @param {ContraSession} session
 * @param {string} tool
 * @param {(rows: any[]) => boolean} enough
 * @returns {Promise<any[]>}
 */
async function pagesOf(session, tool, enough) {
  /** @type {any[]} */
  const rows = [];
  for (let pageIndex = 1; pageIndex <= MAX_PAGES; pageIndex++) {
    const answer = await session.read(tool, { pageIndex, pageSize: 100 });
    const page = rowsIn(answer);
    rows.push(...page);
    if (!page.length || pageIndex >= (answer.pageCount ?? MAX_PAGES) || enough(rows)) break;
  }
  return rows;
}

/**
 * Which client each project is with, by project ID.
 * @param {ContraSession} session
 * @param {Set<string>} wanted
 * @returns {Promise<Map<string, string>>}
 */
async function projectClients(session, wanted) {
  /** @type {Map<string, string>} */
  const names = new Map();
  let after = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const answer = await session.read(PROJECTS_TOOL, { first: 50, ...(after && { after }) });
    for (const p of rowsIn(answer)) names.set(p.id, p.counterparty?.name || '');
    after = answer.pageInfo?.hasNextPage ? answer.pageInfo.endCursor || '' : '';
    if (!after || [...wanted].every((id) => names.has(id))) break;
  }
  return names;
}

/**
 * Fill in who paid. A list Contra no longer offers leaves names out; one that fails is an error, so the payment is
 * looked at again at the next check instead of getting a card without its email.
 * @param {ContraSession} session
 * @param {Array<{ payment: Payment, lookup: import('./contra-payments.js').Lookup }>} found
 * @param {string[]} ownDomains
 */
async function addPayers(session, found, ownDomains) {
  const offered = new Set((await session.tools()).map((t) => t.name));
  /** @param {'projectId' | 'linkSlug' | 'invoiceNumber'} key @param {string} tool */
  const wanted = (key, tool) =>
    new Set(offered.has(tool) ? found.flatMap(({ lookup }) => lookup[key] || []) : /** @type {string[]} */ ([]));

  const projects = wanted('projectId', PROJECTS_TOOL);
  const byProject = projects.size ? await projectClients(session, projects) : new Map();
  const invoices = offered.has(INVOICES_TOOL) ? await pagesOf(session, INVOICES_TOOL, () => false) : [];
  /** @type {Map<string, any[]>} */
  const byLink = new Map();
  for (const slug of wanted('linkSlug', BUYERS_TOOL)) {
    byLink.set(slug, rowsIn(await session.read(BUYERS_TOOL, { slug, pageSize: 50 })));
  }

  // One of us can pay through a link for a client. Then the buyer says nothing about who the client is.
  const ourNames = new Set(invoices.map((i) => i.contractorName).filter(Boolean));
  for (const { payment, lookup } of found) {
    payment.payer ||=
      byProject.get(lookup.projectId) ||
      invoicedTo(invoices, { invoiceNumber: lookup.invoiceNumber, title: payment.title });
    if (lookup.linkSlug) {
      const buyer = buyerIn(byLink.get(lookup.linkSlug) || [], payment.payer);
      payment.payer = buyer.name;
      payment.email = buyer.email;
    }
    if (ourNames.has(payment.payer) || ownDomains.some((d) => payment.email.endsWith(`@${d}`))) {
      payment.payer = '';
      payment.email = '';
    }
    payment.earlier = earlierWork(invoices, payment);
  }
}

/**
 * What the signed-in account was paid since a moment, and how well it could be read.
 * @param {ContraSession} session
 * @param {{ ownDomains?: string[], since?: number, latest?: number }} [options] - `latest`: this many of the newest
 *   payments get a name even when they are older, so a person can check them.
 * @returns {Promise<{ payments: Payment[], sources: SourceReport[], tools: Tool[] }>} Newest first. Older payments
 *   can be in there too, without who paid.
 */
export async function readContra(session, { ownDomains = [], since = 0, latest = 0 } = {}) {
  const tools = await session.tools();
  if (!tools.some((t) => t.name === PAYMENTS_TOOL)) return { payments: [], sources: [], tools };
  /** @type {SourceReport} */
  const report = { tool: PAYMENTS_TOOL, rows: 0, payments: 0, unreadable: [], error: '' };
  /** @type {Array<{ payment: Payment, lookup: import('./contra-payments.js').Lookup }>} */
  const found = [];
  try {
    const rows = await pagesOf(session, PAYMENTS_TOOL, (all) => timeOf(all.at(-1)) < since);
    report.rows = rows.length;
    for (const row of rows) {
      const reading = readPayment(row);
      if ('payment' in reading) found.push(reading);
      else if ('unreadable' in reading && !(timeOf(row) && timeOf(row) < since)) {
        report.unreadable.push(reading.unreadable);
      }
    }
    report.payments = found.length;
    found.sort((a, b) => b.payment.paidAt - a.payment.paidAt);
    const wanted = found.filter(({ payment }, i) => i < latest || payment.paidAt >= since);
    if (wanted.length) await addPayers(session, wanted, ownDomains);
  } catch (e) {
    report.error = /** @type {Error} */ (e).message;
  }
  // Without who paid, a payment would get the wrong card. The next check tries again.
  return { payments: report.error ? [] : found.map((f) => f.payment), sources: [report], tools };
}

/**
 * The name of the signed-in account, like "@dakshaswal". '' when Contra doesn't say.
 * @param {ContraSession} session
 * @returns {Promise<string>}
 */
export async function contraAccount(session) {
  const me = await session.read('whoami');
  if (me?.isAuthenticated === false) return '';
  const profile = me?.visitor?.userAccount?.profile || me?.profile || me?.user || {};
  const handle = profile.displayUsername || profile.username || '';
  const name = [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim() || profile.name || '';
  return handle ? `@${handle}` : name;
}
