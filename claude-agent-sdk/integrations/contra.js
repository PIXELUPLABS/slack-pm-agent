import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { mergePayments, readPayment, rowsIn, statusOf } from './contra-payments.js';
import { contraAccessToken } from './contra-signin.js';
import { CONTRA_MCP, serverUrl } from './mcp-servers.js';

/**
 * Reading payments from Contra, and nothing else.
 *
 * THIS LOGIN CAN SEND MONEY, post jobs and message people as the account's owner. Contra has no read-only
 * login, so the limit is here: `read` refuses every tool that isn't in READ_TOOLS, and one that Contra itself
 * marks as writing. The agent never gets this connection. Don't add a tool here that isn't a plain read.
 */

/** Money we were paid. `list_client_transactions` is left out on purpose: that is money we paid others. */
export const PAYMENT_TOOLS = ['list_contractor_transactions', 'list_invoices_sent', 'list_invoices_receivable'];
/** Contra's documentation names no tool for these. They are used if this account turns out to have one. */
export const PROJECT_TOOLS = ['list_projects', 'list_contractor_projects', 'list_contracts'];
export const READ_TOOLS = new Set(['whoami', ...PAYMENT_TOOLS, ...PROJECT_TOOLS]);

const TIMEOUT_MS = 30_000;
const PAGE_SIZE = 50;
const MAX_PAGES = 4;

/** @typedef {import('./contra-payments.js').Payment} Payment */
/** @typedef {{ name: string, inputSchema?: any, annotations?: { readOnlyHint?: boolean, destructiveHint?: boolean } }} Tool */

/**
 * @typedef {Object} ContraSession
 * @property {() => Promise<Tool[]>} tools
 * @property {(name: string, args?: Record<string, any>) => Promise<any>} read
 */

/**
 * What one tool gave: rows read as payments, rows that aren't income, and rows it could not understand.
 * @typedef {{ tool: string, rows: number, payments: Payment[], statuses: string[], unreadable: string[], fields: string[], error: string }} SourceReport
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
      if (annotations?.readOnlyHint === false || annotations?.destructiveHint === true) {
        throw new Error(`Refusing to call Contra's ${name}: Contra says it changes something.`);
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

/** Ask for a full page, by whatever name this tool uses for it. @param {Tool} tool */
function pageArgs(tool) {
  const props = tool.inputSchema?.properties || {};
  const size = ['first', 'limit', 'pageSize', 'perPage', 'take'].find((k) => props[k]);
  const next = ['after', 'cursor', 'pageToken'].find((k) => props[k]);
  const max = size ? (props[size].maximum ?? PAGE_SIZE) : 0;
  return { args: size ? { [size]: Math.min(PAGE_SIZE, max) } : {}, next };
}

/** @param {any} answer @returns {string} */
function nextCursorOf(answer) {
  if (!answer || typeof answer !== 'object') return '';
  if (answer.pageInfo) return answer.pageInfo.hasNextPage ? String(answer.pageInfo.endCursor || '') : '';
  if (typeof answer.nextCursor === 'string') return answer.nextCursor;
  for (const v of Object.values(answer)) {
    const found = Array.isArray(v) ? '' : nextCursorOf(v);
    if (found) return found;
  }
  return '';
}

/**
 * Everything one tool lists, read as payments.
 * @param {ContraSession} session
 * @param {Tool} tool
 * @param {string[]} ownDomains
 * @returns {Promise<SourceReport>}
 */
async function readSource(session, tool, ownDomains) {
  /** @type {SourceReport} */
  const report = { tool: tool.name, rows: 0, payments: [], statuses: [], unreadable: [], fields: [], error: '' };
  const isProject = PROJECT_TOOLS.includes(tool.name);
  try {
    const { args, next } = pageArgs(tool);
    let cursor = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer = await session.read(tool.name, { ...args, ...(cursor && next && { [next]: cursor }) });
      const rows = rowsIn(answer);
      report.rows += rows.length;
      report.fields = [...new Set([...report.fields, ...rows.flatMap((r) => Object.keys(r))])];
      report.statuses = [...new Set([...report.statuses, ...rows.map(statusOf).filter(Boolean)])];
      for (const row of rows) {
        const reading = readPayment(row, { source: isProject ? 'project' : tool.name, ownDomains, isProject });
        if ('payment' in reading) report.payments.push(reading.payment);
        else if ('unreadable' in reading) report.unreadable.push(reading.unreadable);
      }
      cursor = next ? nextCursorOf(answer) : '';
      if (!cursor) break;
    }
  } catch (e) {
    report.error = /** @type {Error} */ (e).message;
  }
  return report;
}

/**
 * What the signed-in account was paid, and how well it could be read.
 * @param {ContraSession} session
 * @param {{ ownDomains?: string[] }} [options]
 * @returns {Promise<{ payments: Payment[], sources: SourceReport[], tools: Tool[] }>}
 */
export async function readContra(session, { ownDomains = [] } = {}) {
  const tools = await session.tools();
  /** @type {SourceReport[]} */
  const sources = [];
  for (const name of [...PAYMENT_TOOLS, ...PROJECT_TOOLS]) {
    const tool = tools.find((t) => t.name === name);
    if (tool) sources.push(await readSource(session, tool, ownDomains));
  }
  return { payments: mergePayments(sources.flatMap((s) => s.payments)), sources, tools };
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
