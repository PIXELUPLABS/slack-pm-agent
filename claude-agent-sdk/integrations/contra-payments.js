/**
 * Turning Contra's wallet log into "who paid, for what, when".
 *
 * The log (`list_contractor_transactions`) has every payment that came in, with what it was for but not who paid.
 * Who paid is looked up in the list it came from: the payment link's buyers (the only one with emails), the project,
 * or the invoice. Checked on 2026-12-24 against all 261 entries in the account.
 *
 * A kind or status that isn't listed here is reported, never guessed at.
 */

/** Clients paying us. */
const INCOME =
  /PaidProjectPayment|PaymentLink\w*Payment|SubscriptionPayment|StandaloneInvoicePayment|InboundBankTransfer/;
/** Everything else in the log: our payouts and bills, transfers between our own workspaces, rewards, refunds. */
const NOT_INCOME = /Payout|WorkspaceTransfer|Reward|BillPayment|Dispute|Refund|Fee|Withdraw/;
const PAID = new Set(['SUCCEEDED', 'PAID', 'COMPLETED']);
const NOT_PAID = /PENDING|PROCESSING|FAILED|CANCEL|REFUND|REJECT|REVERS|SCHEDULED|INITIATED|DECLINED|DISPUTED/;

/** Words for the work itself. A title that starts with one of these doesn't start with the client's name. */
const WORK =
  /\b(?:brand|branding|rebrand|web|website|site|app|product|design|designs|landing|pages?|sprint|retainer|deposit|milestone|invoice|payment|additional|extra|external|wire|follow|phase|month|monthly|project|engagement|development|dev|support|seo|aeo|motion|video|logo|audit|diagnostic|webflow|framer|deck)\b/i;

/**
 * @typedef {Object} Payment
 * @property {string[]} ids - `source:id`.
 * @property {number} paidAt - Epoch ms.
 * @property {string} payer - The person, when known.
 * @property {string} company
 * @property {string} email - Only known for payment links, and not for every buyer.
 * @property {string} website
 * @property {string} title - What it was for.
 * @property {string[]} earlier - What else the same person paid for before this, newest first.
 *
 * Where to look up who paid.
 * @typedef {{ projectId?: string, linkSlug?: string, invoiceNumber?: string }} Lookup
 *
 * @typedef {{ payment: Payment, lookup: Lookup } | { skipped: string } | { unreadable: string }} Reading
 */

/** @param {any} v */
const words = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/** The rows in an answer: `transactions`, `invoices` or `projects`. @param {any} answer @returns {any[]} */
export function rowsIn(answer) {
  const list = Object.values(answer || {}).find(Array.isArray) || [];
  return list.filter((/** @type {any} */ r) => r && typeof r === 'object');
}

/** When an entry was made, or 0. @param {any} row @returns {number} */
export const timeOf = (row) => Date.parse(row?.transactionTime) || 0;

/**
 * The client's name, when a title starts with it the way we write them: "Acme: Brand Sprint", "Acme / 1st month".
 * @param {string} title
 * @returns {string}
 */
export function companyIn(title) {
  const name = words(title.match(/^([^:/]+?)\s*(?::\s|\s\/\s)/)?.[1]);
  return name && name.split(' ').length <= 4 && !/[%()#,+]/.test(name) && !WORK.test(name) ? name : '';
}

/**
 * One entry of the log as a payment.
 * @param {any} row
 * @returns {Reading}
 */
export function readPayment(row) {
  const id = words(row?.id);
  if (!id) return { unreadable: 'no id' };
  const kind = words(row.type)
    .replace(/^ContractorWallet/, '')
    .replace(/Transaction$/, '');
  if (NOT_INCOME.test(kind)) return { skipped: kind };
  if (!INCOME.test(kind)) return { unreadable: kind ? `a kind of entry called ${kind}` : 'no kind' };
  const status = words(row.statusLabel).toUpperCase();
  if (!PAID.has(status)) {
    return NOT_PAID.test(status) ? { skipped: status } : { unreadable: status ? `status ${status}` : 'no status' };
  }
  const paidAt = timeOf(row);
  if (!paidAt) return { unreadable: 'no date' };

  const description = words(row.description);
  const invoiceNumber = description.match(/\bInvoice #([\w-]+)$/)?.[1];
  const wire = words(description.match(/^External wire:(.+)$/)?.[1]);
  const title =
    words(row.paidProject?.title) || words(row.paymentLink?.title) || description.replace(/:?\s*Invoice #[\w-]+$/, '');
  // "Title: Jo Doe", for a payment link.
  const buyer = row.paymentLink && description.startsWith(`${title}: `) ? description.slice(title.length + 2) : '';
  return {
    payment: {
      ids: [`list_contractor_transactions:${id}`],
      paidAt,
      payer: buyer.slice(0, 80),
      company: (wire || companyIn(title)).slice(0, 80),
      email: '',
      website: '',
      title: title.slice(0, 120),
      earlier: [],
    },
    lookup: {
      projectId: words(row.paidProject?.paidProjectId) || undefined,
      linkSlug: words(row.paymentLink?.slug) || undefined,
      invoiceNumber,
    },
  };
}

/**
 * The person who bought through a payment link. More than one can use the same link, so without a name to go by it
 * is only known when there was just one.
 * @param {any[]} rows
 * @param {string} name
 * @returns {{ name: string, email: string }}
 */
export function buyerIn(rows, name) {
  const buyers = rows.map(({ customer: c }) => ({
    name: words(`${c?.firstName || ''} ${c?.lastName || ''}`),
    email: words(c?.emailAddress).toLowerCase(),
  }));
  const wanted = words(name).toLowerCase();
  const same = buyers.filter((b) => b.name.toLowerCase() === wanted);
  const found = wanted ? same : new Set(buyers.map((b) => b.name)).size === 1 ? buyers : [];
  const emails = new Set(found.map((b) => b.email).filter(isEmail));
  return { name: found[0]?.name || name, email: emails.size === 1 ? [...emails][0] : '' };
}

/**
 * Whose invoice was paid. Invoice numbers start again for some clients, so the title has to be the same too.
 * @param {any[]} invoices
 * @param {{ invoiceNumber?: string, title: string }} paid
 * @returns {string} '' when there is none, or when two people fit.
 */
export function invoicedTo(invoices, { invoiceNumber, title }) {
  if (!invoiceNumber) return '';
  const names = new Set(
    invoices
      .filter((i) => i.invoiceNumber === invoiceNumber && words(i.title).slice(0, 120) === title)
      .map((i) => words(i.clientName)),
  );
  return names.size === 1 ? [...names][0] : '';
}

/**
 * What else someone paid us for before this. Most payments come without an email, so this is often the only way to
 * see that a payer isn't new.
 * @param {any[]} invoices
 * @param {Payment} payment
 * @returns {string[]}
 */
export function earlierWork(invoices, { payer, title, paidAt }) {
  if (!payer) return [];
  const theirs = invoices
    .filter((i) => i.status === 'PAID' && words(i.clientName).toLowerCase() === payer.toLowerCase())
    .filter((i) => Date.parse(i.creationDate) < paidAt)
    .sort((a, b) => Date.parse(b.creationDate) - Date.parse(a.creationDate))
    .map((i) => words(i.title).slice(0, 120));
  return [...new Set(theirs)].filter((t) => t && t !== title);
}

/** @param {string} s */
export const isEmail = (s) => /^[^\s@<>|,;:"'()]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(s) && s.length <= 254;
