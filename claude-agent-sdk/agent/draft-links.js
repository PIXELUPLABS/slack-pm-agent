import { orEmpty, plainLine } from './draft-rules.js';

/**
 * Links in client drafts, the way the team writes them: on the words they belong to ("plus a white version", with
 * "white version" as the link), in every update that shows the client something.
 *
 * The model says which link goes on which words; code checks that the client was really sent that link, and puts
 * it there. A link they were not sent becomes "[add link]", and so does a missing one when a whole update shows
 * finished work without any.
 */

export const ADD_LINK = '[add link]';

/** The rule for the model, for every draft whose items carry links. */
export const LINK_RULES = [
  '- links: where the client can see it. Every link PIXELUP shared with them is listed after the messages, under the',
  '  message it came with. That list is old news, only for finding a link: never make an item from it. When a message',
  '  there says its link shows this piece of work, add {"words":"…","url":"…"}. words: the few words in the text the link',
  '  belongs on, copied exactly from the text. url: copied exactly. When the text says we shared something, its link',
  '  belongs there. Two things with a link each get two links, each on its own name, so the text names both: "Texture',
  '  Generator" and "Halftone Generator". The newest link when several show the same thing. Never on something we still',
  '  have to make or share. Empty when no message ties a link to this work. Never write an address in the text.',
];

/** Longer than a name, words get their link after them. */
const MAX_WORDS_CHARS = 60;
/** Words that look like an address could hide where the link really goes. */
const LIKE_ADDRESS = /^https?:|^[\w.-]+\.[a-z]{2,}(?:\/|$)/i;

/** Whether a link can be shown as these words. @param {string} words */
const canShow = (words) =>
  Boolean(words) && words.length <= MAX_WORDS_CHARS && !/[<>|[\]]/.test(words) && !LIKE_ADDRESS.test(words);

/** Something at the end of a line, before its period. @param {string} line @param {string} end */
const atEnd = (line, end) => line.replace(/\.?$/, (period) => ` ${end}${period}`);

/**
 * The link on the first place these words stand, outside other links and "[add …]" gaps.
 * @param {string} text - Already clean.
 * @param {string} words
 * @param {string} url
 * @returns {string} The text unchanged when the words are not in it.
 */
function linkOn(text, words, url) {
  if (!canShow(words)) return text;
  const literal = words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const at = new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, 'iu');
  // Odd parts are links and gaps already in the text.
  const parts = text.split(/(<[^>]*>|\[[^\]]*\]|https?:\/\/\S+)/);
  const i = parts.findIndex((part, n) => n % 2 === 0 && at.test(part));
  if (i < 0) return text;
  parts[i] = parts[i].replace(at, (said) => `<${url}|${said}>`);
  return parts.join('');
}

/**
 * "Texture and Halftone generators" names the Texture generator without spelling it out: its link goes on "Texture".
 * @param {string} text
 * @param {string} words - "Texture generator".
 * @returns {string} The part of the words the text does have, or ''.
 */
function sharedName(text, words) {
  const [, name = '', noun = ''] = words.match(/^(.{4,}) (\p{L}{3,}?)s?$/u) || [];
  return noun && withoutAddresses(text).toLowerCase().includes(noun.toLowerCase()) ? name : '';
}

/**
 * @param {any} link - `{ words, url }`, or just the address.
 * @param {Set<string>} allowedLinks
 * @returns {{ words: string, url: string } | null} `url` is empty when the client was not sent this link; null when none is given.
 */
function readLink(link, allowedLinks) {
  const given = orEmpty(String((typeof link === 'string' ? link : link?.url) || ''));
  if (!given) return null;
  const url = plainLine(given.match(/https?:\/\/[^\s<>|]+/i)?.[0] || '', { allowedLinks });
  const words = plainLine(link?.words, { allowedLinks }).replace(/[.,:;]$/, '');
  return { words, url: /^https?:\S+$/i.test(url) ? url : '' };
}

/** @param {unknown} v @returns {any[]} */
const listOf = (v) => (Array.isArray(v) ? v : v ? [v] : []);

/** @param {string} line @returns {string} The line with the gap for a link, once. */
export const askForLink = (line) => (!line || line.includes(ADD_LINK) ? line : atEnd(line, ADD_LINK));

/** Whether a text has a link, or already asks for one. @param {string} text */
export const hasLink = (text) => /<?https?:\/\//.test(text) || text.includes(ADD_LINK);

/**
 * One line with its links: on their words, or after the line when the words are not in it.
 * @param {string} line - Already clean.
 * @param {unknown} links - The model's list.
 * @param {Set<string>} allowedLinks - Every link the client was sent.
 * @returns {string}
 */
export function withLinks(line, links, allowedLinks) {
  let text = line;
  let missing = false;
  for (const raw of listOf(links)) {
    const link = readLink(raw, allowedLinks);
    if (!link) continue;
    if (!link.url) missing = true;
    else if (!text.includes(link.url)) {
      let linked = linkOn(text, link.words, link.url);
      if (linked === text) linked = linkOn(text, sharedName(text, link.words), link.url);
      const isNew = canShow(link.words) && !withoutAddresses(text).toLowerCase().includes(link.words.toLowerCase());
      text = linked === text ? atEnd(text, `(<${link.url}|${isNew ? link.words : 'link'}>)`) : linked;
    }
  }
  return missing ? askForLink(text) : text;
}

/**
 * A whole text with links on the words that are in it. A link that has no place in the text is left out.
 * @param {string} text - Already clean.
 * @param {unknown} links
 * @param {Set<string>} allowedLinks
 * @returns {string}
 */
export function linkWords(text, links, allowedLinks) {
  return listOf(links).reduce((out, raw) => {
    const link = readLink(raw, allowedLinks);
    return link?.url && !out.includes(link.url) ? linkOn(out, link.words, link.url) : out;
  }, text);
}

/** A text as the client reads it: links as their words. @param {string} text */
export const withoutAddresses = (text) => text.replace(/<https?:[^|>]*\|([^>]*)>/g, '$1');

/** How many words the client reads: links as their words, without bullets and icons. @param {string} text */
export const wordsIn = (text) =>
  withoutAddresses(text)
    .replace(/:[a-z_]+:/g, ' ')
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
