import { query } from '@anthropic-ai/claude-agent-sdk';

import { parseModelJson } from '../schedules/dashboard-sync.js';

/**
 * What a client update drafted by the bot may say and how it sounds, whichever feature drafts it: the short note
 * of a weekday or a silence alert (`agent/daily-draft.js`) and the Tuesday/Friday update (`agent/update-draft.js`).
 *
 * A lead designer copies these drafts straight into a client channel, so the checks here are about what a
 * client must never read. The model is told the rules; code enforces the ones code can judge: links not
 * already shared with the client, other clients' names, money, hours and pings. What code cannot judge
 * (tone, whether something counts as internal feedback) is left to the prompt and to the designer, who
 * reads every draft before it goes anywhere.
 */

/** Pinned per the hard rules in CLAUDE.md (model is set in code, never config). */
const MODEL = 'claude-sonnet-5-6';

/** The rules every drafting prompt carries, word for word. */
export const NEVER_MENTION = [
  'Never mention any of these, even to explain a delay:',
  '- hours, time spent, prices, invoices or contract terms',
  '- internal feedback, criticism of the work, or that something was redone',
  '- other clients or projects',
  '- team problems: who is away, busy, late or blocked',
  '- internal tools, internal channels, or that this is a draft',
];

/** How a call recap sounds. It goes after the agency voice, and wins where the two differ. */
export const NEUTRAL_TONE = [
  'Tone: neutral and factual. Say what happened and what comes next, and let the work speak for itself. No praise for',
  'the work, no excitement, no selling ("great", "exciting", "really well", "happy to share"), no thanks, no apologies,',
  'no filler, no exclamation marks, no emoji.',
];

/**
 * How the Tuesday and Friday updates sound. After reading one, the client should feel that the team is working, the
 * project is moving, and they know what comes next. The short notes in between have their own, lighter tone
 * (`agent/daily-draft.js`).
 */
export const PROGRESS_STORY = [
  'Tell it as progress:',
  '- Start from the strongest real progress in the sources.',
  '- Show movement, from where to where: "moved from wireframe to design", "now at 5 of 6 pages", never "working on".',
  "- Say why it matters to the client's launch or goal for at least one thing, when the sources say so.",
  '- When their feedback shaped the work, say so: "You asked for a clearer offer, so the hero now has six proof points."',
  '- A decision we made or an option we ruled out is progress too, when the sources say why.',
  '- Never repeat the wording or the main point of the earlier updates you are given.',
  '- Never say that work is paused, blocked or waiting on them. What we need from them has its own place.',
  '- Something they praised or approved, or a real piece of work we finished, may be named as a win. When there is none,',
  '  say nothing about it.',
  'Tone: calm, warm and confident. No hype ("great", "exciting", "amazing", "thrilled"), no "just checking in", no',
  '"sorry for the delay", no "unfortunately", no thanks, no "good point", no filler, no dashes between words, no',
  'exclamation marks, no emoji: code adds the icons.',
  'Keep it true: never call unfinished work done, and never write "on track". When a date the client knows has moved, say',
  'so in one line, with the new date and what is still moving. Without a new date, write [confirm date].',
];

/** Phrases that spoil an update, as the model and the designer are told about them. @type {Array<[RegExp, string]>} */
const OFF_TONE = [
  [/\bjust checking in\b/i, 'it says "just checking in"'],
  [/\b(?:sorry|apolog(?:y|ies|i[sz]e))\b/i, 'it apologises'],
  [/\bunfortunately\b/i, 'it says "unfortunately"'],
  [/\b(?:paused|on hold|blocked|stalled)\b/i, 'it says that work has stopped'],
  [/\bon track\b/i, 'it says "on track", which nothing here can prove'],
  [/\b(?:excit(?:ed|ing)|amazing|awesome|thrilled|fantastic|incredible|stunning)\b/i, 'it sounds like hype ("$&")'],
];

/** What in a client update does not sound like us. @param {string} text @returns {string[]} */
export const offTone = (text) =>
  OFF_TONE.flatMap(([pattern, problem]) => {
    const [found] = text.match(pattern) || [];
    return found ? [problem.replace('$&', () => found)] : [];
  });

/**
 * Where a piece of work stands, at the end of its line. Code adds these: whatever the model writes loses its emoji.
 * What is ready for the client to review has none (Arjun, 2026-12-24).
 */
export const ICONS = {
  done: ':white_check_mark:',
  inReview: '',
  inProgress: ':hourglass_flowing_sand:',
  next: ':soon:',
};

/** A line with its icon, if it has one, at the end, where the period was. @param {string} line @param {string} icon */
export const withIcon = (line, icon) => `${line.replace(/\.$/, '')} ${icon}`.trimEnd();

/** The bold name a line starts with. Slack turns "*Ultra.cc:*" into a broken link, so such a name stays plain. @param {string} name */
export const label = (name) => (/\.[a-z]{2,}$/i.test(name) ? `${name}:` : `*${name}:*`);

/** What the lead designer is asked when the sources show no work at all. @param {string} clientName */
export const askForWork = (clientName) =>
  `I found nothing for ${clientName} today. What did you work on? One line is enough.`;

// ---- Client names ---------------------------------------------------------------------------------

/**
 * Client names that are also everyday words. "final copy" and "replay the animation" are not about a
 * client, so these only count when they are written like a name.
 */
const COMMON_WORDS = new Set([
  'abundant',
  'autumn',
  'bland',
  'content',
  'crossword',
  'final',
  'fuse',
  'grounded',
  'induction',
  'limelight',
  'marker',
  'prism',
  'replay',
  'review',
  'streamline',
  'sunset',
]);

/** @param {string} s */
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Does this line name the client?
 * @param {string} line
 * @param {string} name
 * @returns {boolean}
 */
function lineNames(line, name) {
  const words = name.trim().split(/[\s-]+/);
  const pattern = words.map(escapeRegExp).join('[\\s-]?');
  if (words.length > 1 || !COMMON_WORDS.has(name.trim().toLowerCase())) {
    return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'iu').test(line);
  }
  // An everyday word counts as the client when it heads the line ("Final: …", "*Replay `P0`*") …
  const heading = line.replace(/^[\s•◦▪*_~>`-]+/, '').replace(/^items?\s*[|:–-][\s*_~`]*/i, '');
  if (new RegExp(`^${pattern}[*_~]*\\s*(?:$|[\`:|–—(\\[<]|-\\s|P\\d\\b)`, 'iu').test(heading)) return true;
  // … or is capitalised in the middle of a sentence ("shared with Replay today").
  const capitalised = name.trim()[0].toUpperCase() + name.trim().slice(1).toLowerCase();
  return new RegExp(`[\\p{Ll}\\p{N},;&)]\\s+[*_~]*${escapeRegExp(capitalised)}(?![\\p{L}\\p{N}])`, 'u').test(line);
}

/**
 * @param {string} text
 * @param {string[]} names
 * @returns {string | null} The first name found, or null.
 */
export function findClientName(text, names) {
  for (const line of String(text || '').split('\n')) {
    for (const name of names) {
      if (name.trim() && lineNames(line, name)) return name;
    }
  }
  return null;
}

/**
 * How deep a line sits in a list. A line that is not a bullet outranks every bullet, so a plain heading
 * owns the bullets under it whether or not they are indented.
 * @param {string} line
 * @returns {number}
 */
function lineDepth(line) {
  const match = line.match(/^(\s*)([•◦▪]|[-*]\s)?/);
  const spaces = (match?.[1] || '').replace(/\t/g, '    ').length;
  const bullet = match?.[2]?.trim();
  if (!bullet) return spaces - 1;
  return Math.max(spaces, bullet === '◦' ? 4 : bullet === '▪' ? 8 : 0);
}

/**
 * The part of a standup post that is about one client. #daily-updates covers every client at once, so it
 * is cut down here, before the model sees it. A line naming a client owns the lines nested under it; in a
 * code block (how the team writes "Where we are / Next plan" per client) it owns the rest of the block.
 * Kept: what this client owns. Dropped: anything under, or naming, another client.
 * @param {string} text
 * @param {string[]} names - This client's names.
 * @param {string[]} otherNames - Every other client's names.
 * @returns {string}
 */
export function linesAboutClient(text, names, otherNames) {
  /** @type {string[]} */
  const kept = [];
  /** @type {Array<{ depth: number, mine: boolean }>} */
  let owners = [];
  let inBlock = false;
  for (const line of String(text || '')
    .replace(/```/g, '\n```\n')
    .split('\n')) {
    if (line === '```') {
      inBlock = !inBlock;
      owners = [];
      continue;
    }
    if (!line.trim()) continue;
    const other = findClientName(line, otherNames) !== null;
    const named = other || findClientName(line, names) !== null;
    const depth = lineDepth(line);
    // "Where we are" sits level with the client's name in a block, but is still about that client.
    const continues = inBlock && depth < 0 && !named;
    while (
      owners.length &&
      (continues ? owners[owners.length - 1].depth >= 0 : owners[owners.length - 1].depth >= depth)
    ) {
      owners.pop();
    }
    const parent = owners[owners.length - 1];
    const mine = parent && !parent.mine ? false : named ? !other : Boolean(parent);
    if (named) owners.push({ depth, mine });
    if (mine) kept.push(line);
  }
  return kept.join('\n');
}

// ---- Links ----------------------------------------------------------------------------------------

/**
 * One spelling per link, so the same URL compares equal however Slack or the model wrote it.
 * @param {string} url
 * @returns {string}
 */
function normalizeUrl(url) {
  return url
    .replace(/&amp;/g, '&')
    .replace(/[.,;:!?)\]}'"*`]+$/, '')
    .replace(/\/$/, '');
}

const URL_PATTERN = /https?:\/\/[^\s<>|]+/gi;
/** A link typed without https:// ("figma.com/design/x"), which Slack would still turn into one. */
const BARE_URL_PATTERN = /(?<![\w@/.-])(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>|]+/gi;

/**
 * Every link in the client channel's messages, which are the only links a draft may contain.
 * @param {string} text
 * @returns {Set<string>}
 */
export function linksIn(text) {
  return new Set((String(text || '').match(URL_PATTERN) || []).map(normalizeUrl));
}

// ---- Cleaning and checking ------------------------------------------------------------------------

const MONEY =
  /[$€£₹]\s?\d|\b\d[\d,.]*\s?(?:k|m)?\s?(?:usd|inr|eur|gbp|dollars?|rupees?|euros?|pounds?|lakhs?)\b|\b(?:usd|inr|eur|gbp|rs\.?)\s?\d|\binvoices?\b|\bretainers?\b/i;
/** "Pricing" in a list of pages: "Company and Pricing", "Pricing, Blog and Contact". */
const PRICING_IN_A_LIST = /(?<=(?:,|\b(?:and|or|like|as))\s)Pricing\b|\bPricing(?=(?:,| and) [A-Z])/g;
/** A pricing page is work, not a price. */
const PAYMENTS =
  /\b(?:pay(?:s|ing|ments?)?|paid|unpaid|budgets?|contracts?|refunds?|discounts?)\b|\bpric(?:e|es|ing|ed)\b(?!\s+(?:page|section|table|screen|cards?|layout|component|switch|toggle|slider|comparison))/i;
const RECORDING_TOOLS = /\bfireflies\b|\btl[;:.]?dv\b/i;
/** They read it, so it talks to them. */
const ABOUT_THEM = /\bthe client(?:['’]s)?\b/i;
const HOURS = /\b\d+(?:\.\d+)?\s?-?\s?h\b|\b(?:hrs?|hours?)\b/i;

/**
 * Turn the model's text into text that is safe to post. Fixed silently, because the fix is always right:
 * Markdown bold, bullets, code fences, pings, and links the client has not been sent ("[add link]").
 * @param {unknown} raw
 * `neutral: false` leaves emoji and exclamation marks alone, for text a designer has already worked on.
 * `labels: true` keeps the words a link is shown as ("<url|Pricing>") instead of spelling the link out.
 * @param {{ allowedLinks: Set<string>, nameOf?: (userId: string) => string, neutral?: boolean, labels?: boolean }} args
 * @returns {string}
 */
export function cleanDraftText(raw, { allowedLinks, nameOf = () => '', neutral = true, labels = false }) {
  let text = typeof raw === 'string' ? raw : '';
  text = text
    .replace(/\r/g, '')
    .replace(/```[a-z]*\n?/gi, '')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/^(\s*)[-*]\s+/gm, '$1• ')
    // Pings: a person becomes their name, a channel or group mention disappears.
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id) => nameOf(id))
    .replace(/<[!#][^>]*>/g, '')
    .replace(/(^|\s)@(?:here|channel|everyone)\b/gi, '$1');
  // Neutral in code too: emoji go, and nothing is exclaimed.
  if (neutral) {
    text = text
      .replace(/ ?(?<![\w:/]):[a-z][a-z0-9_+-]*:(?!\w)/g, '')
      .replace(/ ?\p{Emoji_Presentation}\uFE0F?/gu, '')
      .replace(/!+(?=["')\]]?(?:\s|$))/g, '.');
  }

  /** @param {string} url */
  const linkOrPlaceholder = (url) => (allowedLinks.has(normalizeUrl(url)) ? normalizeUrl(url) : '[add link]');
  /** @type {string[]} */
  const links = [];
  /** @param {string} url @param {string} [words] */
  const hold = (url, words = '') => {
    const value = linkOrPlaceholder(url);
    if (value === '[add link]') return value;
    links.push(words ? `<${value}|${words}>` : value);
    return `\u0000${links.length - 1}\u0000`;
  };
  const allowedBare = new Set([...allowedLinks].map((u) => u.replace(/^https?:\/\/(?:www\.)?/i, '')));
  text = text
    .replace(/<(https?:\/\/[^|>]+)(?:\|([^>]*))?>/gi, (_, url, label) => {
      const words = (label || '').trim();
      // Words that look like an address could hide where the link really goes.
      if (!words || /^https?:|^[\w.-]+\.[a-z]{2,}(?:\/|$)/i.test(words)) return hold(url);
      if (labels) return hold(url, words.replace(/&amp;/g, '&'));
      return `${words}: ${hold(url)}`;
    })
    .replace(URL_PATTERN, (url) => {
      const trailing = url.match(/[.,;:!?)\]}'"*`]+$/)?.[0] || '';
      return hold(url) + trailing;
    })
    .replace(BARE_URL_PATTERN, (url) => (allowedBare.has(normalizeUrl(url)) ? url : '[add link]'))
    // Whatever is left is prose: escaped, so nothing in it can become a ping or a disguised link.
    .replace(/&(?!amp;|lt;|gt;)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL marks the held links; it cannot occur in the text.
    .replace(/\u0000(\d+)\u0000/g, (_, i) => links[Number(i)].replace(/&/g, '&amp;'))
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

/** Models write "None" as often as they leave a field empty. @param {string} s */
export const orEmpty = (s) =>
  /^(?:none|n\/a|nothing)(?: (?:right now|for now|yet|at the moment|needed))?\.?$/i.test(s.trim()) ? '' : s.trim();

/**
 * One plain line of the model's text, for drafts whose headings and bullets are written by code.
 * @param {unknown} raw
 * @param {{ allowedLinks?: Set<string>, nameOf?: (userId: string) => string, labels?: boolean }} [args]
 * @returns {string}
 */
export function plainLine(raw, { allowedLinks = new Set(), nameOf, labels } = {}) {
  return cleanDraftText(typeof raw === 'string' ? raw.replace(/\*/g, '') : '', { allowedLinks, nameOf, labels })
    .replace(/\s+/g, ' ')
    .replace(/^•\s*/, '')
    .trim();
}

/**
 * Everything in a cleaned draft that a client must not read. These cannot be fixed in code, so the caller
 * asks the model once more, and a draft that still fails is not posted.
 * @param {string} text
 * @param {string[]} otherNames - Every other client's names.
 * @returns {string[]}
 */
export function forbiddenIn(text, otherNames) {
  // A figure or a name inside an allowed URL is not something the draft says.
  const prose = text.replace(URL_PATTERN, ' ');
  /** @type {string[]} */
  const problems = [];
  if (MONEY.test(prose)) problems.push('it mentions money');
  if (HOURS.test(prose)) problems.push('it mentions hours');
  if (findClientName(prose, otherNames)) problems.push('it mentions another client');
  if (ABOUT_THEM.test(prose)) problems.push('it says "the client" where it should say "you"');
  return problems;
}

/**
 * What must also stay out of anything the bot itself may send to a client: a recap or a daily update.
 * @param {string} text
 * @returns {string[]}
 */
export function privateIn(text) {
  // A link that reads "Pricing" is a page.
  const prose = text.replace(/\|Pricing(?=>)/gi, '|').replace(URL_PATTERN, ' ');
  /** @type {string[]} */
  const problems = [];
  if (PAYMENTS.test(prose.replace(PRICING_IN_A_LIST, 'page')))
    problems.push('it mentions payments, prices or contracts');
  if (RECORDING_TOOLS.test(prose)) problems.push('it mentions the recording tool');
  return problems;
}

// ---- Gaps -----------------------------------------------------------------------------------------

/** Everything in a text a person still has to fill in, like "[add date]". @param {string} text */
export function gapsIn(text) {
  return [...new Set(text.match(/\[(?:add|confirm)\b[^\]]*\]/gi) || [])];
}

/** What "[confirm date]" is, when it is among the gaps. @param {string[]} gaps */
export const dateNote = (gaps) =>
  gaps.some((g) => /confirm/i.test(g)) ? ' [confirm date] is a date I only found in our internal channels.' : '';

/**
 * What the designer has to fill in before a draft can go out, in words, or '' when it is complete.
 * @param {string} text
 * @returns {string}
 */
export function inputNeeded(text) {
  const gaps = gapsIn(text);
  if (!gaps.length) return '';
  const all = gaps.length > 1 ? `${gaps.slice(0, -1).join(', ')} and ${gaps[gaps.length - 1]}` : gaps[0];
  return `It needs your input first: fill in ${all}.${dateNote(gaps)}`;
}

// ---- Asking the model -----------------------------------------------------------------------------

/**
 * One toolless turn that answers with a JSON object.
 * @param {{ prompt: string, systemPrompt: string, effort?: 'medium' | 'high', query: typeof query }} args
 * @returns {Promise<any>}
 */
export async function askForJson({ prompt, systemPrompt, effort = 'medium', query: queryFn }) {
  /** @type {string[]} */
  const parts = [];
  for await (const message of queryFn({
    prompt,
    options: {
      model: MODEL,
      systemPrompt,
      maxTurns: 1,
      // As good as the default on real updates, in half the time and at half the cost.
      effort,
      // tools: [] removes the built-in tools, so the single turn can only be text.
      tools: [],
      allowedTools: [],
      permissionMode: 'default',
      // Leaves out CLAUDE.md and AGENTS.md. The prompt has every rule it needs, and they cost ~18,000 tokens a call.
      settingSources: [],
    },
  })) {
    if (message.type === 'assistant') {
      for (const block of message.message.content) {
        if (block.type === 'text') parts.push(block.text);
      }
    }
  }
  return parseModelJson(parts.join('\n'));
}

/**
 * Ask for a draft, check it, and give the model one chance to fix what the check found.
 * @template {{ text: string, problems: string[] }} Draft
 * @param {{ prompt: string, systemPrompt: string, check: (answer: any) => Draft, effort?: 'medium' | 'high', query?: typeof query }} args
 * @returns {Promise<Draft | { text: string, problems: string[] }>} `text` is empty when no draft passed; `problems` says why.
 */
export async function draftWithRetry({ prompt, systemPrompt, check, effort, query: queryFn = query }) {
  /** @type {string[]} */
  let problems = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = problems.length
      ? `\n\nYour last draft was rejected because ${problems.join(', and ')}. Write a new one that fixes this.`
      : '';
    try {
      const draft = check(await askForJson({ prompt: prompt + retry, systemPrompt, effort, query: queryFn }));
      if (!draft.problems.length) return draft;
      problems = draft.problems;
    } catch (e) {
      problems = [`the model did not answer properly (${/** @type {Error} */ (e).message})`];
    }
  }
  return { text: '', problems };
}
