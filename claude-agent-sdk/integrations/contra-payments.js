/**
 * Turning Contra's payment links into "who is this for", and its wallet log into "who paid, for what, when".
 *
 * A link (`list_payment_links`) has a title and the day it was made, and nothing about the client: no name, no email.
 *
 * The log (`list_contractor_transactions`) has every payment that came in, with what it was for but not who paid.
 * Who paid is looked up in the list it came from: the payment link's buyers (the only one with emails), the project,
 * or the invoice. Checked on 2026-12-24 against all 261 entries and 33 links in the account.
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

const WORK_WORDS =
  'brand|branding|rebrand|web|website|site|app|product|design|designs|landing|pages?|sprint|retainer|deposit|milestone|invoice|payment|additional|extra|external|wire|follow|phase|month|monthly|project|engagement|development|dev|support|seo|aeo|motion|video|logo|audit|diagnostic|webflow|framer|deck';
/** Words for the work itself. A title that starts with one of these doesn't start with the client's name. */
const WORK = new RegExp(`\\b(?:${WORK_WORDS})\\b`, 'i');
/** Where a client's name ends at the latest, in a title without a colon or a slash. The apps are where work is for. */
const NOT_A_NAME = new RegExp(
  `^(?:${WORK_WORDS}|milestones|campaign|remaining|balance|advance|upfront|first|second|third|half|full|new|custom|linkedin|instagram|twitter|youtube)$`,
  'i',
);
/** Longer than this, the start of a title is a sentence and not a name. */
const MAX_NAME_WORDS = 3;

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
 * @property {string} link - The payment link it came through (its slug), or ''.
 *
 * Where to look up who paid.
 * @typedef {{ projectId?: string, linkSlug?: string, invoiceNumber?: string }} Lookup
 *
 * @typedef {{ payment: Payment, lookup: Lookup } | { skipped: string } | { unreadable: string }} Reading
 *
 * @typedef {Object} PaymentLink
 * @property {string} slug
 * @property {number} createdAt - Epoch ms.
 * @property {string} title
 * @property {string} company - From the title, or ''.
 * @property {boolean} guessed - The title doesn't mark where the name ends, so `company` may be wrong.
 */

/** @param {any} v */
const words = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/** The rows in an answer: `transactions`, `invoices`, `projects` or `paymentLinks`. @param {any} answer @returns {any[]} */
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
 * The words a title starts with, up to the first one that is about the work: "Acme landing page" → "Acme". Only a
 * guess, for a person to check.
 * @param {string} title
 * @returns {string}
 */
function nameAtStart(title) {
  const start = title
    .split(/:\s|\s[/–—-]\s|[,(+]/)[0]
    .split(' ')
    .filter(Boolean);
  const end = start.findIndex((w) => /\d/.test(w) || NOT_A_NAME.test(w));
  const name = end < 0 ? start : start.slice(0, end);
  return name.length <= MAX_NAME_WORDS ? name.join(' ') : '';
}

/**
 * One payment link. It counts from the day it was made, published or not.
 * @param {any} row
 * @returns {{ link: PaymentLink } | { skipped: string } | { unreadable: string }}
 */
export function readLink(row) {
  if (row?.archivedAt) return { skipped: 'archived' };
  const slug = words(row?.slug);
  const createdAt = Date.parse(row?.createdAt) || 0;
  if (!slug || !createdAt) return { unreadable: `a payment link without ${slug ? 'a date' : 'an address'}` };
  const title = words(row.title).slice(0, 120);
  const named = companyIn(title);
  const company = named || nameAtStart(title);
  return { link: { slug, createdAt, title, company: company.slice(0, 80), guessed: Boolean(company && !named) } };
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
      link: words(row.paymentLink?.slug),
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
