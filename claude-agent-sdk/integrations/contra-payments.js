/**
 * Turning what Contra returns into "who paid, for what, when".
 *
 * Contra does not publish the shape of its answers, so this looks for the usual names of each field and says so
 * when it can't tell: a payment it does not understand is reported, never guessed at. `npm run contra:check`
 * shows what it made of the real answers. If a field is missed there, add its name to the lists below.
 */

const ID_FIELDS = ['id', 'transactionId', 'invoiceId', 'paymentId', 'paymentLinkId', 'projectId', 'contractId'];
const STATUS_FIELDS = ['status', 'state', 'paymentStatus', 'invoiceStatus', 'transactionStatus'];
const PAID_AT_FIELDS = [
  'paidAt',
  'paidOn',
  'paidDate',
  'datePaid',
  'completedAt',
  'settledAt',
  'receivedAt',
  'processedAt',
];
const DATE_FIELDS = [
  'createdAt',
  'created',
  'date',
  'transactionDate',
  'issuedAt',
  'startedAt',
  'startDate',
  'updatedAt',
];
const TITLE_FIELDS = [
  'title',
  'name',
  'projectTitle',
  'projectName',
  'paymentLinkTitle',
  'serviceName',
  'description',
  'memo',
];
const TITLE_PARENTS = ['project', 'paymentLink', 'service', 'invoice', 'contract'];
const PARTY_FIELDS = ['client', 'payer', 'customer', 'buyer', 'sender', 'from', 'counterparty', 'billTo', 'recipient'];
const COMPANY_FIELDS = ['companyName', 'company', 'organizationName', 'organization', 'businessName', 'business'];
const NAME_FIELDS = ['fullName', 'name', 'displayName', 'legalName'];
const EMAIL_FIELDS = ['email', 'emailAddress', 'contactEmail', 'billingEmail'];
const WEBSITE_FIELDS = ['website', 'websiteUrl', 'companyWebsite', 'domain'];
const KIND_FIELDS = ['type', 'kind', 'direction', 'transactionType', 'category'];
const AMOUNT_FIELDS = ['amount', 'total', 'totalAmount', 'amountInCents', 'grossAmount', 'netAmount', 'price'];

const PAID = new Set(
  [
    'PAID',
    'COMPLETE',
    'COMPLETED',
    'SUCCEEDED',
    'SUCCESS',
    'SUCCESSFUL',
    'SETTLED',
    'RECEIVED',
    'FUNDED',
    'CLEARED',
  ].concat(['DEPOSITED', 'PROCESSED', 'AVAILABLE']),
);
const NOT_PAID = new Set(
  [
    'UNPAID',
    'PENDING',
    'PROCESSING',
    'DRAFT',
    'SENT',
    'OPEN',
    'OVERDUE',
    'DUE',
    'VIEWED',
    'SCHEDULED',
    'IN_PROGRESS',
  ].concat(
    [
      'CANCELED',
      'CANCELLED',
      'VOID',
      'VOIDED',
      'FAILED',
      'REFUNDED',
      'EXPIRED',
      'DECLINED',
      'REJECTED',
      'DISPUTED',
      'ACTIVE',
    ],
    ['INACTIVE', 'ARCHIVED', 'PARTIALLY_PAID', 'AWAITING_PAYMENT', 'INITIATED', 'CREATED', 'REVERSED'],
  ),
);
/** Money that is not a client paying us. */
const NOT_INCOME = /withdraw|pay-?_?out|fee|refund|charge-?_?back|outgoing|outbound|debit|cash-?_?out|bank_transfer/i;

/**
 * @typedef {Object} Payment
 * @property {string[]} ids - `source:id`. More than one when Contra lists the same payment twice.
 * @property {number} paidAt - Epoch ms.
 * @property {string} payer - The person, when known.
 * @property {string} company
 * @property {string} email
 * @property {string} website
 * @property {string} title - What it was for.
 * @property {string} amount - Only to tell the same payment from another one. Never shown or stored.
 *
 * @typedef {{ payment: Payment } | { skipped: string } | { unreadable: string }} Reading
 */

/** @param {any} v @returns {v is Record<string, any>} */
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
/** @param {any} v */
const words = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/**
 * The rows in an answer: the list closest to the top, with GraphQL's `edges`/`node` wrapping taken off.
 * @param {any} answer
 * @returns {any[]}
 */
export function rowsIn(answer) {
  /** @type {any[]} */
  let level = [answer];
  for (let depth = 0; depth < 5 && level.length; depth++) {
    const lists = level.filter(Array.isArray);
    const found = lists.find((l) => l.some(isObject));
    if (found) return found.map((/** @type {any} */ r) => (isObject(r?.node) ? r.node : r)).filter(isObject);
    level = level.filter(isObject).flatMap((o) => Object.values(o));
  }
  return [];
}

/** The first of these fields that holds text, also as `{ name }`. @param {any} o @param {string[]} fields */
function textAt(o, fields) {
  if (!isObject(o)) return '';
  for (const f of fields) {
    const v = isObject(o[f]) ? (o[f].name ?? o[f].title ?? o[f].value ?? o[f].displayName) : o[f];
    if (words(v)) return words(v);
  }
  return '';
}

/** @param {any} v @returns {number} Epoch ms, or 0. */
function timeOf(v) {
  if (typeof v === 'number' && v > 1e9) return v > 1e12 ? v : v * 1000;
  if (typeof v !== 'string' || !v.trim()) return 0;
  if (/^\d{10,13}$/.test(v)) return timeOf(Number(v));
  return Date.parse(v) || 0;
}

/** @param {any} o @param {string[]} fields */
function timeAt(o, fields) {
  for (const f of fields) {
    const t = timeOf(o[f]);
    if (t) return t;
  }
  return 0;
}

/** @param {string} s */
const statusWord = (s) => s.toUpperCase().replace(/[\s-]+/g, '_');

/** @param {any} row @returns {string} */
export const statusOf = (row) => statusWord(textAt(row, STATUS_FIELDS));

/** @param {any} row */
function amountOf(row) {
  for (const f of AMOUNT_FIELDS) {
    const v = isObject(row[f]) ? (row[f].amount ?? row[f].value ?? row[f].cents) : row[f];
    if ((typeof v === 'number' && Number.isFinite(v)) || words(v)) return String(v).replace(/[^\d.-]/g, '');
  }
  return '';
}

/**
 * One row as a payment.
 * @param {any} row
 * @param {{ source: string, ownDomains?: string[], isProject?: boolean }} args - `isProject`: a project counts from the moment it exists.
 * @returns {Reading}
 */
export function readPayment(row, { source, ownDomains = [], isProject = false }) {
  const idField = ID_FIELDS.find((f) => ['string', 'number'].includes(typeof row[f]) && String(row[f]).trim());
  if (!idField) return { unreadable: 'no id' };

  const kind = textAt(row, KIND_FIELDS);
  if (NOT_INCOME.test(kind)) return { skipped: `not income (${kind})` };
  const status = statusOf(row);
  const paidFlag = row.isPaid ?? row.paid;
  if (isProject) {
    if (['DRAFT', 'CANCELED', 'CANCELLED', 'DECLINED', 'REJECTED', 'EXPIRED'].includes(status)) {
      return { skipped: status };
    }
  } else if (paidFlag !== true && !PAID.has(status)) {
    if (paidFlag === false || NOT_PAID.has(status)) return { skipped: status || 'not paid' };
    if (!timeAt(row, PAID_AT_FIELDS)) return { unreadable: status ? `status ${status}` : 'no status' };
  }

  const paidAt = timeAt(row, PAID_AT_FIELDS) || timeAt(row, DATE_FIELDS);
  if (!paidAt) return { unreadable: 'no date' };

  const isOurs = (/** @type {string} */ email) => ownDomains.some((d) => email.endsWith(`@${d}`));
  const parties = [
    ...PARTY_FIELDS.map((f) => row[f]),
    ...TITLE_PARENTS.flatMap((p) => (isObject(row[p]) ? PARTY_FIELDS.map((f) => row[p][f]) : [])),
  ].filter(isObject);
  // Contra puts us on some rows too. The payer is the first party that isn't us.
  const party = parties.find((p) => !isOurs(textAt(p, EMAIL_FIELDS).toLowerCase())) || {};
  /** `client: { name }`, or `clientName` on the row itself. @param {string[]} fields */
  const fromParty = (fields) =>
    textAt(party, fields) ||
    textAt(
      row,
      PARTY_FIELDS.flatMap((p) => fields.map((f) => p + f[0].toUpperCase() + f.slice(1))),
    );
  const person = isObject(party.profile) ? { ...party.profile, ...party } : party;
  const payer =
    [words(person.firstName), words(person.lastName)].filter(Boolean).join(' ') ||
    fromParty(NAME_FIELDS) ||
    PARTY_FIELDS.map((f) => words(row[f])).find(Boolean) ||
    '';
  const email = fromParty(EMAIL_FIELDS).toLowerCase();
  const title =
    textAt(row, TITLE_FIELDS) ||
    TITLE_PARENTS.map((p) => textAt(row[p], TITLE_FIELDS) || words(row[p])).find(Boolean) ||
    '';

  return {
    payment: {
      ids: [`${source}:${row[idField]}`],
      paidAt,
      payer: payer.slice(0, 80),
      company: (fromParty(COMPANY_FIELDS) || textAt(row, COMPANY_FIELDS)).slice(0, 80),
      email: isEmail(email) && !isOurs(email) ? email : '',
      website: (fromParty(WEBSITE_FIELDS) || textAt(party.company, WEBSITE_FIELDS)).slice(0, 120),
      title: title.slice(0, 120),
      amount: amountOf(row),
    },
  };
}

/** @param {string} s */
export const isEmail = (s) => /^[^\s@<>|,;:"'()]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(s) && s.length <= 254;

/**
 * Contra can list one payment as an invoice and again as a transaction. The same payer paying the same amount
 * within a day is one payment.
 * @param {Payment[]} payments
 * @returns {Payment[]} Oldest first.
 */
export function mergePayments(payments) {
  /** @type {Payment[]} */
  const merged = [];
  for (const p of [...payments].sort((a, b) => a.paidAt - b.paidAt)) {
    const who = (/** @type {Payment} */ x) => (x.email || x.company || x.payer).toLowerCase();
    const twin = merged.find(
      (m) =>
        m.ids[0].split(':')[0] !== p.ids[0].split(':')[0] &&
        who(m) &&
        who(m) === who(p) &&
        m.amount &&
        m.amount === p.amount &&
        Math.abs(m.paidAt - p.paidAt) < 24 * 60 * 60 * 1000,
    );
    if (!twin) {
      merged.push({ ...p });
      continue;
    }
    twin.ids.push(...p.ids);
    for (const f of /** @type {const} */ (['payer', 'company', 'email', 'website', 'title'])) twin[f] ||= p[f];
  }
  return merged;
}
