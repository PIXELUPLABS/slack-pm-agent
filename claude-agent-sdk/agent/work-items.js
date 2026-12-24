import { confirmDates, datesIn } from './draft-dates.js';
import { LINK_RULES, withoutAddresses } from './draft-links.js';
import { orEmpty, plainLine } from './draft-rules.js';

/**
 * What every client update is built from: a list of items, each with who does it and where it stands.
 *
 * The model reads the sources and labels each item; code decides from the labels where an item goes. So our work
 * and the client's cannot end up under the same heading, a request that was settled is never brought up again,
 * a meeting never counts as something finished, and no date reaches the client that they were not given.
 */

/** @typedef {{ known: Set<string>, today: string }} ClientDates - `known`: every date the client was given. `today`: "2026-12-22". */

/** The rules for the list, for every drafting prompt. */
export const ITEM_RULES = [
  'First work out the items: every piece of work, request and open question in the sources, one item each. Everyone in',
  'the messages is marked (PIXELUP) or (client). Fill in each item in this order:',
  '- proof: where the item comes from: who said the last thing about it, where, on which date, and what, in at most 30',
  '  words: "Daksh (PIXELUP), internal channel, Dec 22: asked the client for the updated copy". Never empty: what no',
  '  source says is not an item, and the text never says more than the proof does, so the proof names all of it. What',
  '  they sent us proves that we have it, not that we used it. An earlier update to the client proves nothing new.',
  '- heard: for something we sent the client: what they said about it after that, in at most 10 words: "only the image',
  '  swap is missing". Look in their channel and in the call notes. "" when they said nothing yet, or only thanks or that',
  '  they will look. What they asked to change is an item of its own.',
  '- who: who has to do the next thing about it, "pixelup" or "client". What our side asks them for is theirs. So is',
  '  what they write, send, decide or answer, even when it stands on a list of ours ("update the copy", "nudge them for',
  '  feedback"). An item is only ever one side\'s: when our part is finished and we now need theirs, that is two items,',
  '  ours "done" and theirs with only the thing we need.',
  '- state, one of:',
  '  "in_review": we sent it to the client for their view, and they have not answered yet. Also when we call it done.',
  '  Once they answered, it is no longer in review, even when our own notes still say it is with them.',
  '  "done": finished, not waiting for their view, and the proof is someone saying so, or a tick on the item. When the',
  '  last word on it is a request or a plan, it is not done. What they asked for is done when our side says that very',
  '  change was made, never because they like the result. Work that still waits for copy, feedback or a next step may be',
  '  done in part: say which part, never "finished" or "complete" for the whole.',
  '  "in_progress": started and not finished.',
  '  "next": planned and not started.',
  '  "closed": nobody has to do anything about it any more: handled, answered, dropped or no longer needed.',
  '  "talk": not work: meetings, calls, moving a call, thanks, our own chores such as sending an update.',
  '- text: what to tell the client about it, as "you". For an item of the client that is not done, just what we need',
  '  from them ("The copy for the pricing page"): nothing about our own work, and not that we asked before. For one in review,',
  '  what we sent them ("Three logo options are with you"), and not that we need their feedback. Our own work',
  '  is "we", also when a note in the sources tells someone to do it. Never make it sound further along than the source',
  '  does: "address feedback on the icons", ticked, is "We addressed your feedback on the icons", not "finalized".',
  '- date_from: where a date in the text comes from: "client" (the client channel or a call), "internal" (only the',
  '  internal channel, the standup or the dashboard), or "" when there is no date in it.',
  ...LINK_RULES,
  '',
  'How to decide:',
  '- Messages come grouped by conversation, with the replies under the message they answer. Read each one to its last',
  '  reply before you label anything in it: the last word counts, not the first.',
  '- A request is closed when the client says it is handled, or when our team says so internally ("they have taken care',
  '  of it"). A to-do about it in the standup is closed too, whatever it says.',
  '- Before you say we need something from them, look for it in everything they sent after we asked: copy, a file, an',
  '  answer. When it came, or when our own later work shows we have it, the item is closed.',
  '- What we told them we would share, and have not shared yet, is a "next" item of ours with the day we gave them:',
  '  "The updated landing page by Dec 24".',
  '- What we do as soon as their part is in is a "next" item of ours: "Update the pricing page once your copy is in".',
  '- Reaching a next step on paper is not work: something counts as done only when a piece of the work is finished.',
  '  The client signing something off is their decision, which they know about: "closed", not "done".',
  '- Leave nothing out. Go through the conversations and then the standup line by line, "Where we are" included: every',
  '  line about work belongs to an item. Label closed items and talk as well. Code takes them out.',
  '- In a list with ticks, what has no tick is not finished: "in_progress" when it was started, otherwise "next".',
  '- One item for one thing: when we wait for their word on several parts of the same work, that is one item.',
  '',
  'Dates:',
  '- Only give a date the client already has for that same thing, from the client channel or a call. When only an',
  '  internal source has it, keep the sentence and write [confirm date] where the date goes ("We\'ll share it by',
  '  [confirm date]"), so the designer sees there is one. Never work a date out yourself.',
  '- The "ETA" in the standup is our own plan for the day, not a date for the client. Leave it out.',
];

/** A meeting is not work, whatever the model calls it. */
const TALK_NAME =
  /^(?:(?:weekly|client|next|team|review)\s+)*(?:meetings?|calls?|syncs?|catch-?ups?|scheduling|kick-?offs?)$/i;
const TALK =
  /\b(?:re-?scheduled|(?:meeting|call|sync)\s+(?:is\s+|was\s+|has been\s+|got\s+)?(?:re-?scheduled|moved|set|booked|confirmed|held))\b/i;

/** Our work, told as if it were theirs: "You're drafting the About page". */
const THEIR_DOING = /^you(?:['’](?:re|ve|ll)| are| have| will)\b/i;

/** @param {unknown} v @returns {any[]} */
export const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);

/**
 * Reads one line of the model's answer: links and pings made safe, and dates the client was not given taken out.
 * `labels: true` is for a line that has its links on it already.
 * @param {{ allowedLinks: Set<string>, nameOf?: (userId: string) => string, labels?: boolean, dates: ClientDates }} args
 * @returns {(raw: unknown, dateFrom?: unknown) => string}
 */
export function lineReader({ allowedLinks, nameOf, labels, dates }) {
  /** The title has the day, so "This week, we …" says nothing. Dashes between words are not how the team writes. */
  const tidy = (/** @type {string} */ text) =>
    text
      .replace(/\s+[—–]\s+|—/g, ', ')
      .replace(/^(?:this week|today)(?:,\s*|\s+(?=(?:we|the|our|your|you|it)\b))(\S)/i, (_, first) =>
        first.toUpperCase(),
      );
  return (raw, dateFrom) =>
    confirmDates(tidy(orEmpty(plainLine(raw, { allowedLinks, nameOf, labels }))), {
      known: dates.known,
      today: dates.today,
      told: !/internal/i.test(String(dateFrom || '')),
    });
}

/**
 * @typedef {Object} SortedItems
 * @property {any[]} done - PIXELUP's finished work.
 * @property {any[]} inReview - PIXELUP's work the client still has to answer on.
 * @property {any[]} inProgress
 * @property {any[]} next
 * @property {any[]} need - What the client owes.
 * @property {string[]} problems
 */

/** Where a line comes from, for the team. @param {string} text @param {unknown} proof */
export const sourceOf = (text, proof) => `${text.replace(/^• /, '')} ← ${String(proof || '').trim() || 'no source'}`;

/**
 * Put each item where its labels say.
 * @param {unknown} raw
 * @returns {SortedItems}
 */
export function sortItems(raw) {
  /** @type {SortedItems} */
  const sorted = { done: [], inReview: [], inProgress: [], next: [], need: [], problems: [] };
  for (const item of list(raw)) {
    const name = String(item?.work || '').trim();
    const text = String(item?.text || '');
    const state = String(item?.state || '')
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    if (state === 'closed' || state === 'talk' || TALK_NAME.test(name) || (state === 'done' && TALK.test(text)))
      continue;
    // Every claim needs a source.
    if (!String(item?.proof || '').trim()) {
      sorted.problems.push(`nothing shows where "${(name || text).slice(0, 40)}" comes from`);
      continue;
    }
    const who = String(item?.who || '').toLowerCase();
    // Only our work can be in review with them, whoever has the next move.
    if (state === 'in_review') {
      // They answered, whatever our standup still says.
      if (!orEmpty(String(item?.heard || ''))) sorted.inReview.push(item);
    } else if (who === 'client') {
      if (state !== 'done') sorted.need.push(item);
    } else if (who !== 'pixelup') {
      sorted.problems.push(`the item "${(name || text).slice(0, 40)}" does not say who does it`);
    } else if (THEIR_DOING.test(text)) {
      sorted.problems.push(`"${text.slice(0, 60)}" says the client does it, but it is marked as our work`);
    } else if (state === 'done') sorted.done.push(item);
    else if (state === 'in_progress') sorted.inProgress.push(item);
    else if (state === 'next') sorted.next.push(item);
    else sorted.problems.push(`the item "${(name || text).slice(0, 40)}" has no state`);
  }
  return sorted;
}

/** A proof that points at what the client already read. */
const TOLD =
  /\b(?:last|main|earlier|previous|our|\d{1,2}|(?:mon|tues|wednes|thurs|fri)day(?:['’]s)?) (?:client )?update\b/i;

/**
 * The days a proof names, "2026-12-17". A weekday next to a date only repeats it.
 * @param {string} proof
 * @param {string} today
 */
const daysOf = (proof, today) =>
  datesIn(
    proof.replace(/\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b,?/gi, '').replace(/([a-z]{3})(\d)/gi, '$1 $2'),
    today,
  )
    .flatMap((d) => d.keys)
    .filter((k) => /^\d{4}-/.test(k));

/**
 * Did the client already know this? It comes from an earlier update, from a day before the news starts, or from what
 * we told them ourselves on the day of the last update.
 * @param {unknown} proof
 * @param {{ newsFrom?: string, today: string, retold?: boolean }} args - `newsFrom`: the day the news starts, "2026-12-22". `retold`: the update looks back over a whole week, so what an update already told counts again.
 * @returns {boolean}
 */
export function isOldNews(proof, { newsFrom = '', today, retold = false }) {
  const text = String(proof || '');
  if (!retold && TOLD.test(text)) return true;
  const newest = daysOf(text, today).sort().at(-1);
  if (!newest) return false;
  if (newest < newsFrom) return true;
  return !retold && newest === newsFrom && newsFrom < today && /client channel/i.test(text);
}

/** Does this rest only on what the client said or sent? That is not work of ours. @param {unknown} proof */
export const onlyTheirWord = (proof) => /\(client\)/i.test(String(proof || '')) && !/pixelup/i.test(String(proof));

/** @param {string} text */
const keyWords = (text) =>
  new Set(
    (
      withoutAddresses(text)
        .toLowerCase()
        .match(/[\p{L}\p{N}]{4,}/gu) || []
    )
      .filter(
        (w) =>
          !/^(?:that|this|with|from|have|been|were|will|your|they|them|then|each|every|into|also|still|next)$/.test(w),
      )
      .map((w) => w.slice(0, 5)),
  );

/** Do two lines tell the same thing? Most of the shorter one's words are in the other. @param {string} a @param {string} b */
export function saysTheSame(a, b) {
  const [few, many] = [keyWords(a), keyWords(b)].sort((x, y) => x.size - y.size);
  return few.size > 2 && [...few].filter((w) => many.has(w)).length / few.size >= 0.6;
}

/** A piece of work's name inside a sentence: "Logo" → "logo". @param {unknown} work */
export const inSentence = (work) =>
  String(work || '')
    .trim()
    .replace(/^\p{Lu}(?=\p{Ll}+(?:\s|$))/u, (c) => c.toLowerCase());

/**
 * What we need to hear about work they are reviewing. "Let us know if it works" does not say what "it" is.
 * @param {any} item
 * @returns {string}
 */
export function askAbout(item) {
  const ask = orEmpty(String(item?.ask || ''));
  const name = inSentence(item?.work);
  return name && /^(?:please )?(?:let us know|share|tell us)\b/i.test(ask) ? `Your feedback on the ${name}` : ask;
}

/**
 * The dates in call notes, as given to the client on the day of the call.
 * @param {Array<{ dateKey: string, text: string }>} said
 * @returns {string[]}
 */
export const datesSaid = (said) => said.flatMap((s) => datesIn(s.text, s.dateKey).flatMap((d) => d.keys));
