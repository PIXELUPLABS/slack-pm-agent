/**
 * Dates in client drafts. A draft may only give the client a date they already have: one from the client
 * channel or from a call. The model is told so; this checks it. Every day, week or month a text mentions is
 * turned into a real one, so "Wednesday" said on Monday and "Dec 23" said today count as the same date.
 */

export const CONFIRM_DATE = '[confirm date]';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const WEEKDAY = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?';
const NUMBER = '\\d{1,2}(?:st|nd|rd|th)?(?!\\d|:\\d)';

/** Longest first, so "Wed, Dec 23" is one date and not two. */
const DATES = new RegExp(
  `\\b(?:${[
    `(?<md>(?:${WEEKDAY},?\\s+)?(?:${MONTH}\\.?\\s+${NUMBER}|${NUMBER}\\s+(?:of\\s+)?${MONTH}\\b))`,
    '(?<iso>20\\d{2}-\\d{2}-\\d{2})',
    "(?<holiday>christmas eve|christmas(?: day)?|xmas|new year'?s? eve|new year(?:'?s)?(?: day)?|the holidays)",
    `(?<weekday>(?:(?:this|next|coming|last)\\s+)?${WEEKDAY}\\b)`,
    '(?<day>today|tonight|tomorrow|eod|(?:the )?end of (?:the )?day)',
    '(?<week>eow|(?:the )?end of (?:the |this |next )?week|(?:this|next|coming)\\s+week(?:end)?|(?:the )?weekend)',
    `(?<month>(?:the )?end of (?:the |this |next )?month|(?:this|next)\\s+month|(?:(?:early|mid|late)[- ]|(?:in|from|by|until|end of)\\s+)${MONTH}\\b(?!\\.?\\s+\\d{1,2}(?!\\d)))`,
    '(?<nth>(?<=\\b(?:by|on|before|after|until|till|from)\\s+(?:the\\s+)?)\\d{1,2}(?:st|nd|rd|th)\\b)',
  ].join('|')})`,
  'gi',
);

const LINK = /https?:\/\/[^\s<>|]+/gi;
/** What we already did can name its day: "shared on Friday". */
const DID = /\b(?:\w+ed|sent|built|made|gave|got|met|done|drawn|spoke|said)\b[^.;]*$/i;
const WILL = /\b(?:will|once|we'll|you'll|going to|by|before|until|next|this|coming|share|send)\b[^.;]*$/i;

/** Looking back: "up from two on Friday", "since Monday", "the copy you sent on Thursday". */
const BACK =
  /\b(?:since|compared (?:to|with)|up from [^.;,]{1,25}\son|(?:you|we) (?:sent|shared|gave|posted|asked|approved)\b[^.;,]{0,25}?(?:\son)?)\s+$/i;
/** "On Monday, the layout was …" and "Monday's layout was …", read from after the day. */
const BACK_THEN =
  /^(?:(?:,|['’]s\b)[^.;]*\b(?:was|were|had|made|stood|looked)\b|,?\s+(?:we|you|it)\s+(?!need|feed|proceed)(?:\w+ed|sent|built|got|made|had)\b|\s+(?:moved|went|took|brought|was|saw)\b|\s+(?!we\b|you\b)(?:(?!\b(?:that|which|who|what)\b)[^.;]){1,40}?\b(?:was|were|had|stood|looked)\b)/i;

/** @param {string} key @param {number} days */
const shift = (key, days) => new Date(Date.parse(`${key}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** @param {string} key */
const weekdayOf = (key) => new Date(`${key}T00:00:00Z`).getUTCDay();
/** The Monday of that day's week. @param {string} key */
const weekOf = (key) => `week:${shift(key, -((weekdayOf(key) + 6) % 7))}`;

/**
 * The title of an update: "*Acme update | Mon, Dec 21*".
 * @param {string} clientName
 * @param {string} dateKey - "2026-12-21".
 * @returns {string}
 */
export function updateTitle(clientName, dateKey) {
  const day = new Date(`${dateKey}T00:00:00Z`);
  const date = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
  return `*${clientName} update | ${date.format(day)}*`;
}

/**
 * The day with this month and number closest to the day it was written.
 * @param {string} from
 * @param {number} month - 0 to 11.
 * @param {number} day
 */
function closest(from, month, day) {
  const year = Number(from.slice(0, 4));
  const at = Date.parse(`${from}T00:00:00Z`);
  const days = [year - 1, year, year + 1].map((y) => Date.UTC(y, month, day));
  return new Date(days.sort((a, b) => Math.abs(a - at) - Math.abs(b - at))[0]).toISOString().slice(0, 10);
}

/**
 * Every date in a text, as real days, weeks and months.
 * @param {string} text
 * @param {string} from - The day it was written, "2026-12-22".
 * @returns {Array<{ index: number, phrase: string, keys: string[] }>}
 */
export function datesIn(text, from) {
  /** @type {Array<{ index: number, phrase: string, keys: string[] }>} */
  const found = [];
  // Same length, so the positions still hold.
  const prose = String(text || '').replace(LINK, (url) => ' '.repeat(url.length));
  for (const match of prose.matchAll(DATES)) {
    const [phrase] = match;
    const said = phrase.toLowerCase();
    const g = /** @type {Record<string, string | undefined>} */ (match.groups);
    const monthAt = MONTHS.findIndex((m) => new RegExp(`\\b${m}`).test(said));
    const number = Number(said.match(/\d{1,2}/)?.[0]);
    /** @type {string[]} */
    let keys = [];
    if (g.iso) keys = [said];
    else if (g.md) keys = [closest(from, monthAt, number)];
    else if (g.nth) {
      const thisMonth = `${from.slice(0, 8)}${String(number).padStart(2, '0')}`;
      const month = Number(from.slice(5, 7)) - 1;
      keys = [thisMonth < shift(from, -7) ? closest(shift(from, 28), (month + 1) % 12, number) : thisMonth];
    } else if (g.holiday) {
      if (/holidays/.test(said)) keys = ['holidays'];
      else if (/new year/.test(said)) keys = [/eve/.test(said) ? closest(from, 11, 31) : closest(from, 0, 1)];
      else keys = [closest(from, 11, /eve/.test(said) ? 24 : 25)];
    } else if (g.weekday) {
      // "sat" and "sun" are words too: a short day counts only when it is written like a name.
      if (!/day/.test(said) && /^[a-z]/.test(phrase)) continue;
      const day = WEEKDAYS.findIndex((d) => new RegExp(`\\b${d}`).test(said));
      const next = shift(from, (day - weekdayOf(from) + 7) % 7);
      const nextWeek =
        /^next\b/.test(said) || /^[^.;\n]{0,25}\bnext week\b/i.test(prose.slice(match.index + phrase.length));
      if (/^last\b/.test(said)) keys = [shift(from, -((weekdayOf(from) - day + 7) % 7 || 7))];
      else keys = nextWeek ? [next, shift(next, 7)] : [next];
    } else if (g.day) keys = [said === 'tomorrow' ? shift(from, 1) : from];
    else if (g.week) keys = [weekOf(/next|coming/.test(said) ? shift(from, 7) : from)];
    else if (g.month) {
      const now = Number(from.slice(5, 7)) - 1;
      keys = [`month:${monthAt >= 0 ? monthAt : /next/.test(said) ? (now + 1) % 12 : now}`];
    }
    found.push({ index: match.index, phrase, keys });
  }
  return found;
}

/**
 * A line with every date the client was never given swapped for "[confirm date]".
 * @param {string} text
 * @param {{ known: Set<string>, today: string, told?: boolean }} args - `known`: the client's dates. `told: false`: the model says the date is only internal.
 * @returns {string}
 */
export function confirmDates(text, { known, today, told = true }) {
  let out = '';
  let at = 0;
  for (const { index, phrase, keys } of datesIn(text, today)) {
    const before = text.slice(0, index);
    const past =
      keys.every((k) => k < today) ||
      BACK.test(before) ||
      (/(?:^|[.;]\s+)(?:(?:on|by)\s+)?$/i.test(before) && BACK_THEN.test(text.slice(index + phrase.length))) ||
      (DID.test(before) && !WILL.test(before));
    if (past || (told && keys.some((k) => known.has(k)))) continue;
    out += text.slice(at, index) + CONFIRM_DATE;
    at = index + phrase.length;
    // "before Friday's call" reads as "before [confirm date] call".
    if (/^['’]s\b/.test(text.slice(at))) at += 2;
  }
  return (out + text.slice(at)).replace(/\[confirm date\](?:(?:,| or| and| -)?\s*\[confirm date\])+/g, CONFIRM_DATE);
}
