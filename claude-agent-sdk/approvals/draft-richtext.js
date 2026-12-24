/**
 * A draft's text as Slack's formatted text box holds it, and back. In the box people edit what they see (bold, bullets,
 * links on words) instead of the marks behind it.
 */

/** @typedef {{ bold?: boolean, italic?: boolean, strike?: boolean, code?: boolean }} Style */
/** @typedef {{ type: string, text?: string, url?: string, name?: string, style?: Style, [key: string]: any }} Piece */

const BULLET = /^( *)([•◦▪]) +(.*)$/;
/** What a mark means, in the order they are written around words. @type {Array<[keyof Style, string]>} */
const MARKS = [
  ['bold', '*'],
  ['italic', '_'],
  ['strike', '~'],
  ['code', '`'],
];
/** Marks only count around whole words, as in Slack: the "_" in an address or the "*" in "2*3*4" is just text. */
const TOKEN = new RegExp(
  [
    '<((?:https?:|mailto:)[^|>]+)(?:\\|([^>]*))?>',
    '(?<![\\w:]):((?:[a-z0-9_+-]*[a-z][a-z0-9_+-]*|[+-]1)):(?![\\w:])',
    ...MARKS.map(([, m]) => {
      const mark = m === '*' ? '\\*' : m;
      return `(?<![\\p{L}\\p{N}${mark}])${mark}(?=[^\\s${mark}])([^${mark}\\n]*[^\\s${mark}])${mark}(?![\\p{L}\\p{N}${mark}])`;
    }),
  ].join('|'),
  'u',
);

/** @param {string} s */
const unescaped = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** @param {string} s */
const escaped = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---- Into the box ---------------------------------------------------------------------------------

/** @param {string} text @param {Style} [style] @returns {Piece[]} */
function piecesOf(text, style = {}) {
  const styled = Object.keys(style).length ? { style } : {};
  /** @type {Piece[]} */
  const pieces = [];
  let rest = text;
  while (rest) {
    const m = rest.match(TOKEN);
    const before = m ? rest.slice(0, m.index) : rest;
    if (before) pieces.push({ type: 'text', text: unescaped(before), ...styled });
    if (!m) break;
    const [all, url, words, emoji, ...inner] = m;
    if (url) pieces.push({ type: 'link', url: unescaped(url), ...(words && { text: unescaped(words) }), ...styled });
    else if (emoji) pieces.push({ type: 'emoji', name: emoji });
    else {
      const i = inner.findIndex((s) => s !== undefined);
      pieces.push(...piecesOf(inner[i], { ...style, [MARKS[i][0]]: true }));
    }
    rest = rest.slice(/** @type {number} */ (m.index) + all.length);
  }
  return pieces;
}

/**
 * @param {string} text - As the draft holds it (Slack's mrkdwn).
 * @returns {import('@slack/types').RichTextBlock}
 */
export function toRichText(text) {
  /** @type {any[]} */
  const elements = [];
  /** @type {string[]} */
  let lines = [];
  /** @param {boolean} [beforeList] */
  const endSection = (beforeList = false) => {
    if (!lines.length) return;
    // Slack ends the lines above a list with a line break of their own.
    const pieces = piecesOf(lines.join('\n') + (beforeList ? '\n' : ''));
    if (pieces.length) elements.push({ type: 'rich_text_section', elements: pieces });
    lines = [];
  };
  for (const line of text.split('\n')) {
    const bullet = line.match(BULLET);
    if (!bullet) {
      lines.push(line);
      continue;
    }
    endSection(true);
    const indent = Math.max(Math.round(bullet[1].length / 4), bullet[2] === '•' ? 0 : 1);
    const item = { type: 'rich_text_section', elements: piecesOf(bullet[3]) };
    const list = elements.at(-1);
    if (list?.type === 'rich_text_list' && list.indent === indent) list.elements.push(item);
    else elements.push({ type: 'rich_text_list', style: 'bullet', indent, elements: [item] });
  }
  endSection();
  return /** @type {any} */ ({ type: 'rich_text', elements });
}

// ---- Out of the box -------------------------------------------------------------------------------

/** One piece without its marks. @param {Piece} p @returns {string} */
function plainPiece(p) {
  if (p.type === 'link') {
    const url = String(p.url || '');
    if (!/^(?:https?|mailto):/i.test(url)) return escaped(p.text || url);
    const address = escaped(url).replace(/\|/g, '%7C');
    return p.text && p.text !== url ? `<${address}|${escaped(p.text).replace(/\s+/g, ' ')}>` : `<${address}>`;
  }
  if (p.type === 'emoji') return `:${p.name}:${p.skin_tone ? `:skin-tone-${p.skin_tone}:` : ''}`;
  // Tags are written as tags here, so that whoever takes the text can take them out.
  if (p.type === 'user') return `<@${p.user_id}>`;
  if (p.type === 'usergroup') return `<!subteam^${p.usergroup_id}>`;
  if (p.type === 'broadcast') return `<!${p.range}>`;
  if (p.type === 'channel') return `<#${p.channel_id}>`;
  return escaped(String(p.text ?? p.fallback ?? ''));
}

/** Pieces with their marks, neighbours with the same style under one pair. @param {Piece[]} pieces @param {number} [level] @returns {string} */
function written(pieces, level = 0) {
  if (level === MARKS.length) return pieces.map(plainPiece).join('');
  const [key, mark] = MARKS[level];
  let out = '';
  for (let i = 0; i < pieces.length; ) {
    const on = Boolean(pieces[i].style?.[key]);
    let end = i;
    while (end < pieces.length && Boolean(pieces[end].style?.[key]) === on) end++;
    const inner = written(pieces.slice(i, end), level + 1);
    // A mark has to touch the words it is for, and never runs over a line break.
    out += on ? inner.replace(/[^\n]+/g, (line) => line.replace(/^(\s*)(.*?)(\s*)$/, wrap(mark))) : inner;
    i = end;
  }
  return out;
}

/** @param {string} mark @returns {(all: string, before: string, words: string, after: string) => string} */
const wrap = (mark) => (_, before, words, after) =>
  words ? `${before}${mark}${words}${mark}${after}` : before + after;

/**
 * @param {any} block - What the box held when it was saved.
 * @returns {string} As a draft holds it (Slack's mrkdwn). Tags are still in it.
 */
export function fromRichText(block) {
  let text = '';
  /** @param {string} part */
  const add = (part) => {
    text += (text && !text.endsWith('\n') ? '\n' : '') + part;
  };
  /** Whether the last thing added was a list: what follows it starts on a line of its own. */
  let afterList = false;
  for (const el of block?.elements || []) {
    if (el.type === 'rich_text_list') {
      const indent = el.indent || 0;
      const lines = (el.elements || []).map((/** @type {any} */ item, /** @type {number} */ i) => {
        const mark = el.style === 'ordered' ? `${(el.offset || 0) + i + 1}.` : indent ? '◦' : '•';
        return `${'    '.repeat(indent)}${mark} ${written(item.elements || []).trim()}`;
      });
      add(lines.join('\n'));
      afterList = true;
      continue;
    }
    const body = written(el.elements || []);
    if (el.type === 'rich_text_quote') add(body.replace(/\n$/, '').replace(/^/gm, '> '));
    else if (el.type === 'rich_text_preformatted') add(`\`\`\`${body}\`\`\``);
    else if (afterList) text += `\n${body}`;
    else add(body);
    afterList = false;
  }
  return text
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * A person's own words for a client, as they are, except that nothing in them may ping anyone.
 * @param {string} given
 * @param {(userId: string) => string} nameOf
 * @returns {{ text: string, untagged: boolean }}
 */
export function withoutTags(given, nameOf) {
  const text = given
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id) => nameOf(id))
    .replace(/<![^>]*>/g, '')
    .replace(/(^|\s)@(?:here|channel|everyone)\b/gi, '$1')
    .trim();
  return { text, untagged: text !== given };
}
