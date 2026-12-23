import { loadConventions } from '../../config/index.js';
import { canBotPostInChannel } from '../../config/resolver.js';

/**
 * tl;dv call notes → the matching "A call was booked" thread in #sales.
 *
 * tl;dv posts each recorded call's notes in #tldv-channel. When a sales call
 * booked through the website finishes, this listener finds the PIXELUP Leads
 * booking message for that call in #sales and replies in its thread with the
 * same notes, copied as tl;dv posted them.
 *
 * There is no tl;dv API call: the match is made from Slack alone. The lead's
 * name (or business name) has to appear in the tl;dv title, and the booked call
 * time has to fall shortly before the tl;dv post. Anything that does not match
 * — client check-ins, internal calls, a title without the lead's name — is
 * skipped silently. Plain code, no model call.
 */

const EVENT_TYPE = 'tldv_notes_forwarded';
const TLDV_MEETING_LINK = /tldv\.io\/app\/meetings\/([a-zA-Z0-9]+)/;
const BOOKING_MARKER = /a call was booked/i;

/** Defaults for the optional config fields. */
const DEFAULT_LOOKBACK_DAYS = 45;
const DEFAULT_MAX_HOURS_AFTER_CALL = 24;
/** A first-name-only match is weaker evidence, so the call must be this recent. */
const FIRST_NAME_MAX_HOURS = 6;
/** tl;dv never posts before the call starts; allow for a clock or timezone wobble. */
const EARLY_GRACE_MS = 60 * 60 * 1000;
/** A booking whose call time could not be read only matches while it is this fresh. */
const UNTIMED_BOOKING_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const HISTORY_PAGE_SIZE = 200;
const HISTORY_MAX_PAGES = 10;
/** Slack's cap is 50 blocks per message; one is the header. */
const MAX_COPIED_BLOCKS = 49;

// Remember tl;dv posts already handled (forwarded, or definitively unmatched),
// and the ones in flight, so a Slack retry or a tl;dv edit does not post twice.
// The booking thread is also checked before posting, which covers restarts.
const PROCESSED_MAX = 500;
/** @type {Set<string>} */
const processed = new Set();
/** @type {Set<string>} */
const inFlight = new Set();
/** The latest edit that arrived while its post was in flight. @type {Map<string, any>} */
const pendingEdits = new Map();

/** @param {string} key @returns {void} */
function remember(key) {
  processed.add(key);
  if (processed.size > PROCESSED_MAX) {
    const oldest = processed.values().next().value;
    if (oldest !== undefined) processed.delete(oldest);
  }
}

/** Test hook: clear the processed set. @returns {void} */
export function resetProcessed() {
  processed.clear();
  inFlight.clear();
  pendingEdits.clear();
}

/** @param {string | undefined} value @returns {boolean} Real Slack channel ID. */
function looksLikeChannelId(value) {
  return /^[CG][A-Z0-9]{5,}$/.test(value || '');
}

// ---------------------------------------------------------------------------
// Reading Slack messages as plain text
// ---------------------------------------------------------------------------

/**
 * Slack wire format → readable text: `<url|label>` → label, `<mailto:a|a>` → a,
 * bare `<url>` → url, entities decoded, bold/italic/strike markers dropped.
 * @param {string} text
 * @returns {string}
 */
export function plainText(text) {
  return String(text || '')
    .replace(/<mailto:([^|>]+)(?:\|([^>]*))?>/gi, (_, addr, label) => label || addr)
    .replace(/<((?:https?|ftp):[^|>]+)\|([^>]*)>/gi, '$2')
    .replace(/<((?:https?|ftp):[^>]+)>/gi, '$1')
    .replace(/<[#@!][^|>]*\|([^>]*)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/[*_~`]/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n');
}

/**
 * One rich_text element run as mrkdwn.
 * @param {any} el
 * @returns {string}
 */
function richRunToMrkdwn(el) {
  if (!el || typeof el !== 'object') return '';
  if (el.type === 'text') {
    let t = String(el.text || '');
    if (!t.trim()) return t;
    const s = el.style || {};
    if (s.code) t = `\`${t}\``;
    if (s.bold) t = `*${t}*`;
    if (s.italic) t = `_${t}_`;
    if (s.strike) t = `~${t}~`;
    return t;
  }
  if (el.type === 'link') return el.text ? `<${el.url}|${el.text}>` : `<${el.url}>`;
  if (el.type === 'emoji') return `:${el.name}:`;
  if (el.type === 'user') return `<@${el.user_id}>`;
  if (el.type === 'channel') return `<#${el.channel_id}>`;
  if (el.type === 'usergroup') return `<!subteam^${el.usergroup_id}>`;
  if (el.type === 'broadcast') return `<!${el.range}>`;
  return '';
}

/**
 * A rich_text block as mrkdwn text.
 * @param {any} block
 * @returns {string}
 */
function richTextToMrkdwn(block) {
  /** @type {string[]} */
  const out = [];
  for (const part of Array.isArray(block?.elements) ? block.elements : []) {
    const runs = (/** @type {any[]} */ els) => (Array.isArray(els) ? els.map(richRunToMrkdwn).join('') : '');
    if (part.type === 'rich_text_section') out.push(runs(part.elements));
    else if (part.type === 'rich_text_quote') out.push(`> ${runs(part.elements)}`);
    else if (part.type === 'rich_text_preformatted') out.push(`\`\`\`${runs(part.elements)}\`\`\``);
    else if (part.type === 'rich_text_list') {
      const items = Array.isArray(part.elements) ? part.elements : [];
      const indent = '    '.repeat(Number(part.indent) || 0);
      items.forEach((/** @type {any} */ item, /** @type {number} */ i) => {
        const bullet = part.style === 'ordered' ? `${i + 1}.` : '•';
        out.push(`${indent}${bullet} ${runs(item?.elements)}`);
      });
    }
  }
  return out.join('\n');
}

/**
 * A Block Kit block as mrkdwn text (best effort — for matching and for the
 * text-only fallback post).
 * @param {any} block
 * @returns {string}
 */
function blockToMrkdwn(block) {
  if (!block || typeof block !== 'object') return '';
  switch (block.type) {
    case 'header':
      return block.text?.text ? `*${block.text.text}*` : '';
    case 'section': {
      const parts = [];
      if (block.text?.text) parts.push(block.text.text);
      if (Array.isArray(block.fields)) parts.push(...block.fields.map((/** @type {any} */ f) => f?.text || ''));
      const link = buttonLink(block.accessory);
      if (link) parts.push(link);
      return parts.filter(Boolean).join('\n');
    }
    case 'context':
      return (Array.isArray(block.elements) ? block.elements : [])
        .map((/** @type {any} */ e) => e?.text || '')
        .filter(Boolean)
        .join(' ');
    case 'rich_text':
      return richTextToMrkdwn(block);
    case 'actions':
      return (Array.isArray(block.elements) ? block.elements : []).map(buttonLink).filter(Boolean).join('\n');
    default:
      return '';
  }
}

/**
 * A URL button as a mrkdwn link, or '' for anything else.
 * @param {any} element
 * @returns {string}
 */
function buttonLink(element) {
  if (element?.type !== 'button' || typeof element.url !== 'string') return '';
  const label = element.text?.text || 'Open';
  return `<${element.url}|${label}>`;
}

/**
 * Everything a message says, as mrkdwn: its text, its blocks, its attachments.
 * Duplicates are fine — this is used for matching and as a fallback body.
 * @param {any} message
 * @returns {string}
 */
export function messageToMrkdwn(message) {
  const parts = [];
  const blocks = Array.isArray(message?.blocks) ? message.blocks : [];
  const fromBlocks = blocks.map(blockToMrkdwn).filter(Boolean).join('\n');
  const text = String(message?.text || '');
  // Prefer the richer of the two: some apps put only a short fallback in `text`.
  parts.push(fromBlocks.length > text.length ? fromBlocks : text);
  for (const a of Array.isArray(message?.attachments) ? message.attachments : []) {
    // A link preview Slack attached is not part of what tl;dv wrote.
    if (a?.from_url || a?.original_url || a?.is_app_unfurl) continue;
    const attachment = [
      a?.pretext,
      a?.title,
      a?.text,
      ...(Array.isArray(a?.fields)
        ? a.fields.map((/** @type {any} */ f) => `${f?.title || ''}\n${f?.value || ''}`)
        : []),
      ...(Array.isArray(a?.blocks) ? a.blocks.map(blockToMrkdwn) : []),
    ]
      .filter(Boolean)
      .join('\n');
    if (attachment) parts.push(attachment);
  }
  return parts.filter(Boolean).join('\n');
}

// ---------------------------------------------------------------------------
// tl;dv post
// ---------------------------------------------------------------------------

/**
 * The tl;dv meeting ID out of a post, or null when it carries no meeting link
 * (which also means it is not a finished call's notes).
 * @param {any} message
 * @returns {string | null}
 */
export function tldvMeetingId(message) {
  const raw = `${JSON.stringify(message?.blocks || [])}\n${message?.text || ''}\n${JSON.stringify(message?.attachments || [])}`;
  return raw.match(TLDV_MEETING_LINK)?.[1] || null;
}

/**
 * The call title: the first non-empty line of the post
 * (e.g. "45 Min Discovery Call between Daksh and Aurora Zelia").
 * @param {any} message
 * @returns {string}
 */
export function tldvTitle(message) {
  const lines = plainText(messageToMrkdwn(message))
    .split('\n')
    .map((l) => l.replace(/^>\s*/, '').trim())
    .filter(Boolean);
  return lines[0] || '';
}

// ---------------------------------------------------------------------------
// Booking message
// ---------------------------------------------------------------------------

/** Minutes east of UTC for the zone abbreviations a booking may carry. */
const TZ_OFFSET_MINUTES = /** @type {Record<string, number>} */ ({
  IST: 330,
  UTC: 0,
  GMT: 0,
  BST: 60,
  CET: 60,
  CEST: 120,
  EST: -300,
  EDT: -240,
  CST: -360,
  CDT: -300,
  MST: -420,
  MDT: -360,
  PST: -480,
  PDT: -420,
});

const MONTHS = /** @type {Record<string, number>} */ ({
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
});

/**
 * Parse the booking's call time, e.g. "Thu, 17 Dec, 2026, 10:00 am IST".
 * A missing zone is read as IST (the booking bot's own zone); an unknown one
 * gives null rather than a wrong time.
 * @param {string} text Plain text of the booking.
 * @returns {number | null} Epoch milliseconds.
 */
export function parseCallTime(text) {
  const m = String(text || '').match(
    // `[*_ \t]*` around the label tolerates Slack's raw "*Call:*" markup; the
    // zone must sit on the same line, so a missing zone can never pick up the
    // next form label ("Your name") as one.
    /Call[*_ \t]*:[*_ \t]*(?:[A-Za-z]{3,9},?\s+)?(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4}),?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?[ \t]*([ap]\.?m\.?)?[ \t]*([A-Z]{2,5})?\b/i,
  );
  if (!m) return null;
  const [, day, monthName, year, hourRaw, minuteRaw, meridiem, zone] = m;
  const month = MONTHS[monthName.slice(0, 3).toLowerCase()];
  if (month === undefined) return null;
  let hour = Number(hourRaw);
  const minute = Number(minuteRaw || 0);
  if (meridiem) {
    const pm = meridiem.toLowerCase().startsWith('p');
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
  }
  if (hour > 23 || minute > 59) return null;
  const zoneKey = (zone || 'IST').toUpperCase();
  const offset = TZ_OFFSET_MINUTES[zoneKey];
  if (offset === undefined) return null;
  const utc = Date.UTC(Number(year), month, Number(day), hour, minute) - offset * 60000;
  return Number.isFinite(utc) ? utc : null;
}

/**
 * The value under a label in the booking form ("*Your name*\nAkarien Dames"),
 * also accepting "Label: value" on one line.
 * @param {string[]} lines Plain-text lines.
 * @param {RegExp} label
 * @returns {string}
 */
function fieldValue(lines, label) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const sameLine = line.match(new RegExp(`^(?:${label.source})\\s*[:\\-–]\\s*(.+)$`, 'i'));
    if (sameLine) return sameLine[1].trim();
    if (new RegExp(`^(?:${label.source})\\s*:?$`, 'i').test(line)) {
      const next = lines.slice(i + 1).find((l) => l.trim());
      return next ? next.trim() : '';
    }
  }
  return '';
}

/**
 * @typedef {{ ts: string, name: string, email: string, business: string, website: string, callTime: number | null }} Booking
 */

/**
 * Read a PIXELUP Leads "A call was booked" message, or null when the message is
 * not one.
 * @param {any} message
 * @returns {Booking | null}
 */
export function parseBooking(message) {
  if (!message?.ts) return null;
  const text = plainText(messageToMrkdwn(message));
  if (!BOOKING_MARKER.test(text)) return null;
  // Older bookings list the fields as bullets ("• Your name - Abdelhakime"),
  // newer ones as a label line then a value line; strip quote and bullet marks.
  const lines = text
    .split('\n')
    .map((l) => l.replace(/^(?:>\s*)?(?:[•◦▪‣]\s*)?/, '').trim())
    .filter(Boolean);
  const name = fieldValue(lines, /(?:your\s+)?(?:full\s+)?name/);
  const business = fieldValue(lines, /business\s+name|company(?:\s+name)?/);
  const website = fieldValue(lines, /business\s+website|website/);
  const email = fieldValue(lines, /email(?:\s+address)?/);
  if (!name && !business) return null;
  return { ts: message.ts, name, email, business, website, callTime: parseCallTime(text) };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/** Words that say nothing about who a company is. */
const BUSINESS_STOPWORDS = new Set([
  'ai',
  'io',
  'co',
  'com',
  'app',
  'inc',
  'llc',
  'ltd',
  'labs',
  'lab',
  'hq',
  'the',
  'and',
  'www',
  'http',
  'https',
  'net',
  'org',
  'dev',
  'studio',
  'agency',
  'group',
  'company',
  'technologies',
  'tech',
  'pixelup',
  'pixeluplabs',
]);

/** @param {string} text @returns {string[]} lowercase ASCII word tokens. */
export function tokens(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Does the title name this lead? Every word of their name (2+ letters) must be
 * in the title; a one-word name must be 3+ letters.
 * @param {string[]} titleTokens
 * @param {string} name
 * @returns {boolean}
 */
function titleHasPerson(titleTokens, name) {
  const words = tokens(name).filter((w) => w.length >= 2);
  if (words.length === 0) return false;
  if (words.length === 1 && words[0].length < 3) return false;
  const have = new Set(titleTokens);
  return words.every((w) => have.has(w));
}

/**
 * Does the title name this lead by first name only ("Intro Chat between Daksh
 * and Isabel")? Weaker than a full name, so it needs a tighter time window, and
 * a first name the team itself uses never counts.
 * @param {string[]} titleTokens
 * @param {string} name
 * @param {Set<string>} teamFirstNames
 * @returns {boolean}
 */
function titleHasFirstName(titleTokens, name, teamFirstNames) {
  const first = tokens(name)[0];
  if (!first || first.length < 3 || teamFirstNames.has(first)) return false;
  return titleTokens.includes(first);
}

/**
 * Does the title name this lead's business (or website)? Generic words are
 * ignored, and what is left must be distinctive (4+ letters in all).
 * @param {string[]} titleTokens
 * @param {string} business
 * @returns {boolean}
 */
function titleHasBusiness(titleTokens, business) {
  const words = tokens(business).filter((w) => !BUSINESS_STOPWORDS.has(w));
  if (words.length === 0 || words.join('').length < 4) return false;
  const have = new Set(titleTokens);
  if (words.every((w) => have.has(w))) return true;
  // "Bimengine" in a title vs "Bim Engine" as the business name, and back.
  const squashedTitle = titleTokens.join('');
  return words.join('').length >= 5 && squashedTitle.includes(words.join(''));
}

/** @param {string} website @returns {string} The domain's main label ("bimengine" for https://www.bimengine.ai/). */
function websiteLabel(website) {
  const host = String(website || '')
    .trim()
    .replace(/^[a-z]+:\/\//i, '')
    .replace(/^www\./i, '')
    .split(/[/?#]/)[0];
  const labels = host.split('.').filter(Boolean);
  return labels.length >= 2 ? labels[labels.length - 2] : '';
}

/**
 * Pick the booking this tl;dv post belongs to, strongest evidence first:
 *   1. the lead's full name or business in the title, and the booked call
 *      started up to `maxHoursAfterCall` before the post;
 *   2. only their first name in the title, with the call up to
 *      FIRST_NAME_MAX_HOURS before the post;
 *   3. full name or business, but the call time could not be read — only for a
 *      booking posted in the last two weeks.
 * Within a tier the call closest to the post wins. A call far outside the
 * window (a later check-in with the same client) never matches.
 * @param {{ title: string, postedAt: number, bookings: Booking[], maxHoursAfterCall?: number, teamFirstNames?: Set<string> }} args
 * @returns {{ booking: Booking, reason: string } | null}
 */
export function matchBooking({
  title,
  postedAt,
  bookings,
  maxHoursAfterCall = DEFAULT_MAX_HOURS_AFTER_CALL,
  teamFirstNames = new Set(),
}) {
  const titleTokens = tokens(title);
  if (titleTokens.length === 0) return null;
  const maxAfterMs = maxHoursAfterCall * 60 * 60 * 1000;
  const firstNameMaxMs = Math.min(maxAfterMs, FIRST_NAME_MAX_HOURS * 60 * 60 * 1000);

  /** @type {{ booking: Booking, reason: string, tier: number, distance: number }[]} */
  const candidates = [];

  for (const booking of bookings) {
    const byName = titleHasPerson(titleTokens, booking.name);
    const byBusiness =
      !byName &&
      (titleHasBusiness(titleTokens, booking.business) || titleHasBusiness(titleTokens, websiteLabel(booking.website)));
    const byFirstName = !byName && !byBusiness && titleHasFirstName(titleTokens, booking.name, teamFirstNames);
    if (!byName && !byBusiness && !byFirstName) continue;
    const how = byName
      ? `name "${booking.name}"`
      : byBusiness
        ? `business "${booking.business || booking.website}"`
        : `first name of "${booking.name}"`;

    if (booking.callTime !== null) {
      const delta = postedAt - booking.callTime;
      const limit = byFirstName ? firstNameMaxMs : maxAfterMs;
      if (delta < -EARLY_GRACE_MS || delta > limit) continue;
      candidates.push({
        booking,
        reason: `${how} in the title, call booked ${describeDelta(delta)}`,
        tier: byFirstName ? 2 : 1,
        distance: Math.abs(delta),
      });
    } else if (!byFirstName) {
      const age = postedAt - Number(booking.ts) * 1000;
      if (!(age >= 0 && age <= UNTIMED_BOOKING_MAX_AGE_MS)) continue;
      candidates.push({ booking, reason: `${how} in the title (call time unreadable)`, tier: 3, distance: age });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.tier - b.tier || a.distance - b.distance);
  return { booking: candidates[0].booking, reason: candidates[0].reason };
}

/**
 * First names the team uses, from the roster in config — never evidence that a
 * title names a lead ("Intro Chat between Daksh and …").
 * @param {import('../../config/index.js').Conventions} conventions
 * @returns {Set<string>}
 */
export function teamFirstNamesFrom(conventions) {
  const names = new Set();
  for (const user of Object.values(conventions.users || {})) {
    const first = tokens(user?.name)[0];
    if (first) names.add(first);
  }
  return names;
}

/** @param {number} deltaMs @returns {string} */
function describeDelta(deltaMs) {
  const minutes = Math.round(Math.abs(deltaMs) / 60000);
  const span = minutes >= 120 ? `${Math.round(minutes / 60)}h` : `${minutes}m`;
  return deltaMs >= 0 ? `${span} before the notes` : `${span} after the notes`;
}

// ---------------------------------------------------------------------------
// Copying the post
// ---------------------------------------------------------------------------

/**
 * tl;dv's blocks, made safe to post as this app. Buttons become plain links —
 * a copied button would send its clicks to this app, which has no handler for
 * them and would show the user an error. Block types this app should not
 * re-post are dropped, and so are block IDs.
 * @param {any[]} blocks
 * @returns {any[]}
 */
export function copyableBlocks(blocks) {
  /** @type {any[]} */
  const out = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue;
    const { block_id: _id, ...rest } = block;
    if (['header', 'divider', 'context', 'rich_text', 'image'].includes(block.type)) {
      out.push(rest);
    } else if (block.type === 'section') {
      const section = { ...rest };
      const link = buttonLink(section.accessory);
      if (section.accessory && section.accessory.type !== 'image') delete section.accessory;
      if (!section.text && !section.fields) continue;
      out.push(section);
      if (link) out.push({ type: 'section', text: { type: 'mrkdwn', text: link } });
    } else if (block.type === 'actions') {
      const links = (Array.isArray(block.elements) ? block.elements : []).map(buttonLink).filter(Boolean);
      if (links.length > 0) out.push({ type: 'section', text: { type: 'mrkdwn', text: links.join('   ') } });
    }
  }
  return out;
}

/**
 * Remove channel-wide pings (`<!here>`, `<!channel>`, `<!everyone>`, and
 * rich-text broadcast elements) from anything about to be re-posted. Copying
 * notes into a thread must never ping the whole sales channel.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function scrubBroadcasts(value) {
  if (typeof value === 'string') {
    return /** @type {T} */ (/** @type {unknown} */ (value.replace(/<!(here|channel|everyone)(\|[^>]*)?>/gi, '')));
  }
  if (Array.isArray(value)) {
    return /** @type {T} */ (
      /** @type {unknown} */ (
        value.filter((v) => !(v && typeof v === 'object' && v.type === 'broadcast')).map((v) => scrubBroadcasts(v))
      )
    );
  }
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubBroadcasts(v);
    return /** @type {T} */ (out);
  }
  return value;
}

/**
 * The thread reply: a one-line header, then the tl;dv post as posted. Falls
 * back to plain text when there are no usable blocks or too many.
 * @param {{ message: any, tldvChannelId: string, permalink?: string | null }} args
 * @returns {{ text: string, blocks?: any[] }}
 */
export function buildForward({ message, tldvChannelId, permalink }) {
  const source = permalink ? `<${permalink}|tl;dv post>` : `<#${tldvChannelId}>`;
  const headerText = `:memo: *Call notes from tl;dv* (copied from ${source})`;
  const title = tldvTitle(message) || 'the call';
  const fallback = `Call notes from tl;dv: ${title}`;
  const blocks = scrubBroadcasts(copyableBlocks(message?.blocks));
  if (blocks.length > 0 && blocks.length <= MAX_COPIED_BLOCKS) {
    return {
      text: fallback,
      blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: headerText }] }, ...blocks],
    };
  }
  return { text: scrubBroadcasts(`${headerText}\n\n${messageToMrkdwn(message)}`) };
}

// ---------------------------------------------------------------------------
// Slack reads
// ---------------------------------------------------------------------------

/**
 * Bookings posted in #sales over the lookback window, newest first.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} channel
 * @param {number} oldestSec
 * @returns {Promise<Booking[]>}
 */
export async function fetchBookings(client, channel, oldestSec) {
  /** @type {Booking[]} */
  const bookings = [];
  /** @type {string | undefined} */
  let cursor;
  for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
    const res = await client.conversations.history({
      channel,
      oldest: String(oldestSec),
      limit: HISTORY_PAGE_SIZE,
      cursor,
    });
    for (const m of res.messages || []) {
      // Top-level posts only; a reply broadcast to the channel is not a booking.
      if (m.thread_ts && m.thread_ts !== m.ts) continue;
      const booking = parseBooking(m);
      if (booking) bookings.push(booking);
    }
    cursor = res.response_metadata?.next_cursor || undefined;
    if (!cursor || !res.has_more) break;
  }
  return bookings;
}

/**
 * The copy of this tl;dv post already in the booking thread, if any. Looked up
 * in Slack itself (by the metadata the copy carries), so it survives a restart.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} channel
 * @param {string} threadTs
 * @param {{ tldvTs: string, meetingId: string | null }} keys
 * @returns {Promise<any | null>}
 */
async function findForwarded(client, channel, threadTs, { tldvTs, meetingId }) {
  const res = await client.conversations.replies({
    channel,
    ts: threadTs,
    limit: 200,
    include_all_metadata: true,
  });
  return (
    (res.messages || []).find((/** @type {any} */ m) => {
      const meta = m.metadata;
      if (meta?.event_type !== EVENT_TYPE) return false;
      const p = meta.event_payload || {};
      return p.tldv_ts === tldvTs || (Boolean(meetingId) && p.meeting_id === meetingId);
    }) || null
  );
}

/**
 * What a copy of this post would say — to tell a real edit from Slack merely
 * attaching a link preview (which also arrives as `message_changed`).
 * @param {any} message
 * @returns {string}
 */
function copiedContent(message) {
  return `${JSON.stringify(copyableBlocks(message?.blocks))}\n${messageToMrkdwn(message)}`;
}

// ---------------------------------------------------------------------------
// Listener
// ---------------------------------------------------------------------------

/**
 * The tl;dv post carried by an event: a new bot post, or tl;dv editing one.
 * @param {any} e
 * @returns {{ message: any, edited: boolean } | null}
 */
function tldvMessageFromEvent(e) {
  if (e.subtype === undefined || e.subtype === 'bot_message') {
    return e.bot_id ? { message: e, edited: false } : null;
  }
  if (e.subtype === 'message_changed' && e.message?.bot_id) {
    // Slack also sends this when it attaches a link preview; only a change to
    // what tl;dv wrote counts.
    if (e.previous_message && copiedContent(e.previous_message) === copiedContent(e.message)) return null;
    return { message: e.message, edited: true };
  }
  return null;
}

/**
 * @param {{ client: import('@slack/web-api').WebClient, event: any, logger: import('@slack/bolt').Logger }} args
 * @returns {Promise<void>}
 */
export async function handleTldvSalesThread({ client, event, logger }) {
  let claimed = '';
  try {
    const conventions = loadConventions();
    const cfg = conventions.tldv_sales_threads;
    if (!cfg || cfg.enabled === false) return;
    if (!looksLikeChannelId(cfg.tldv_channel_id) || !looksLikeChannelId(cfg.sales_channel_id)) return;

    const e = /** @type {any} */ (event);
    if (e.channel !== cfg.tldv_channel_id) return;

    const found = tldvMessageFromEvent(e);
    if (!found?.message?.ts) return;
    const { message, edited } = found;
    // A thread reply in the tl;dv channel is not a call's post.
    if (message.thread_ts && message.thread_ts !== message.ts) return;

    // Every tl;dv post starts with the call's title; without one there is
    // nothing to match on. Some posts are only the title and a "View all notes
    // and recording" button — those are copied too, exactly as tl;dv posted.
    const title = tldvTitle(message);
    if (!title) return;
    const meetingId = tldvMeetingId(message);

    // A new post is handled once; an edit always re-runs (to update the copy).
    const key = `${e.channel}:${message.ts}`;
    if (inFlight.has(key)) {
      if (edited) pendingEdits.set(key, { channel: e.channel, subtype: 'message_changed', message });
      return;
    }
    if (!edited && processed.has(key)) return;
    inFlight.add(key);
    claimed = key;

    const postedAt = Number(message.ts) * 1000;
    const lookbackDays = cfg.lookback_days ?? DEFAULT_LOOKBACK_DAYS;
    const oldestSec = Math.floor(postedAt / 1000 - lookbackDays * 24 * 60 * 60);
    const bookings = await fetchBookings(client, cfg.sales_channel_id, oldestSec);
    const match = matchBooking({
      title,
      postedAt,
      bookings,
      maxHoursAfterCall: cfg.max_hours_after_call ?? DEFAULT_MAX_HOURS_AFTER_CALL,
      teamFirstNames: teamFirstNamesFrom(conventions),
    });
    if (!match) {
      logger.info(`tl;dv notes "${title}" not copied to sales — no booked call matches (${bookings.length} checked).`);
      remember(key);
      return;
    }

    const target = await canBotPostInChannel({ client, conventions, channelId: cfg.sales_channel_id });
    if (!target.allowed) {
      logger.error(`tl;dv notes "${title}" not copied to sales — ${target.reason}.`);
      remember(key);
      return;
    }

    const existing = await findForwarded(client, cfg.sales_channel_id, match.booking.ts, {
      tldvTs: message.ts,
      meetingId,
    });
    if (existing && !edited) {
      logger.info(`tl;dv notes "${title}" are already in the booking thread — skipped.`);
      remember(key);
      return;
    }

    /** @type {string | null} */
    let permalink = null;
    try {
      const res = await client.chat.getPermalink({ channel: e.channel, message_ts: message.ts });
      permalink = res.permalink || null;
    } catch {
      // The link is a nicety; the channel mention stands in for it.
    }

    const forward = buildForward({ message, tldvChannelId: e.channel, permalink });
    const textOnly = buildForward({ message: { ...message, blocks: [] }, tldvChannelId: e.channel, permalink }).text;
    const metadata = { event_type: EVENT_TYPE, event_payload: { tldv_ts: message.ts, meeting_id: meetingId || '' } };

    if (existing) {
      // tl;dv edited its post: bring the copy in the thread up to date.
      const update = { channel: cfg.sales_channel_id, ts: existing.ts, metadata };
      try {
        await client.chat.update({ ...update, text: forward.text, blocks: forward.blocks ?? [] });
      } catch (err) {
        if (!forward.blocks) throw err;
        logger.error(`tl;dv notes blocks rejected on update (${err}) — updating as text.`);
        await client.chat.update({ ...update, text: textOnly, blocks: [] });
      }
      remember(key);
      logger.info(`Updated the copied tl;dv notes "${title}" in sales booking thread ${match.booking.ts}.`);
      return;
    }

    const base = {
      channel: cfg.sales_channel_id,
      thread_ts: match.booking.ts,
      unfurl_links: false,
      unfurl_media: false,
      metadata,
    };
    try {
      await client.chat.postMessage({ ...base, ...forward });
    } catch (err) {
      if (!forward.blocks) throw err;
      // Slack refused a copied block — post the same notes as text instead.
      logger.error(`tl;dv notes blocks rejected (${err}) — posting as text.`);
      await client.chat.postMessage({ ...base, text: textOnly });
    }
    remember(key);
    logger.info(`Copied tl;dv notes "${title}" into the sales booking thread ${match.booking.ts} (${match.reason}).`);
  } catch (err) {
    logger.error(`tl;dv → sales thread handler failed: ${err}`);
  } finally {
    if (claimed) {
      inFlight.delete(claimed);
      // tl;dv edited the post while it was being handled: apply the edit now,
      // so a quick "post, then fill in" never leaves a stale copy behind.
      const pending = pendingEdits.get(claimed);
      if (pending) {
        pendingEdits.delete(claimed);
        await handleTldvSalesThread({ client, event: pending, logger });
      }
    }
  }
}
