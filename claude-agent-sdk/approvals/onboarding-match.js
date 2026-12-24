import { isPlaceholderId } from '../config/resolver.js';

/**
 * Is this someone we already work with? Follow-up sprints and monthly retainers are paid with new links, and
 * must not get new channels.
 *
 *  - Sure: the payer's email or website belongs to a known client, or their company has a known client's name. Or the
 *    payment names no company, and the same person paid for a known client's work before.
 *  - Maybe: only the title of what they paid for mentions a client. That is said on the card, and a person decides.
 */

/** Anyone can have one of these, so it says nothing about which company someone is from. */
const PERSONAL_DOMAINS = new Set(
  'gmail.com googlemail.com outlook.com hotmail.com live.com msn.com yahoo.com icloud.com me.com mac.com proton.me protonmail.com pm.me aol.com hey.com fastmail.com zoho.com gmx.com yandex.com qq.com 163.com'.split(
    ' ',
  ),
);
/** Second-level parts that belong to the country code, as in acme.co.uk. */
const COUNTRY_PARTS = new Set(['co', 'com', 'org', 'net', 'ac', 'gov']);
/** Too common in a title to mean the client. "Final invoice" is not about Final. */
const COMMON_WORDS = new Set(['final', 'marker', 'replay', 'ultra', 'induction', 'fuse', 'pogo', 'bland', 'demo']);

/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {{ name: string, labels: Set<string>, domains: Set<string>, internal: string, client: string }} KnownClient */
/** @typedef {{ id: string, name: string, isMember: boolean, isShared: boolean }} Channel */

/** @param {string} s */
export const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The host of a website as typed: "https://www.acme.ai/about" → "acme.ai". '' when it isn't one.
 * @param {string} site
 */
export function hostOf(site) {
  const typed = site.trim().toLowerCase();
  if (!typed) return '';
  try {
    const { hostname } = new URL(/^https?:\/\//.test(typed) ? typed : `https://${typed}`);
    const host = hostname.replace(/^www\./, '');
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : '';
  } catch {
    return '';
  }
}

/** The company behind an email address, or '' for a personal one. @param {string} email */
export function companyDomain(email) {
  const domain = email.split('@')[1]?.toLowerCase() || '';
  return PERSONAL_DOMAINS.has(domain) ? '' : domain;
}

/** "app.acme.co.uk" → "acme". @param {string} host */
export function domainName(host) {
  const parts = host.split('.');
  if (parts.length < 2) return '';
  const last = parts.length - 2;
  return parts.length > 2 && COUNTRY_PARTS.has(parts[last]) && parts[last + 1].length === 2
    ? parts[last - 1]
    : parts[last];
}

/**
 * Every client we know of: both lists in config, and every `{x}-pixelup` / `{x}-internal` channel.
 * @param {Conventions} conventions
 * @param {Iterable<Channel>} channels
 * @returns {KnownClient[]}
 */
export function knownClients(conventions, channels) {
  /** @type {KnownClient[]} */
  const known = [];
  /** @param {{ name: string, labels: string[], domains?: string[], internal?: string, client?: string }} c */
  const add = ({ name, labels, domains = [], internal = '', client = '' }) => {
    const keys = labels.map(squash).filter(Boolean);
    const same = known.find((k) => keys.some((l) => k.labels.has(l)) || (client && k.client === client));
    const into = same || { name, labels: new Set(), domains: new Set(), internal, client };
    for (const l of keys) into.labels.add(l);
    for (const d of domains) into.domains.add(d.toLowerCase());
    into.internal ||= internal;
    into.client ||= client;
    if (!same) known.push(into);
  };
  const id = (/** @type {string | undefined} */ v) => (isPlaceholderId(v) ? '' : v || '');
  for (const [key, c] of Object.entries(conventions.silence_alerts?.clients || {})) {
    add({
      name: c.name,
      labels: [key, c.name, ...(c.aliases || [])],
      domains: c.email_domains,
      internal: c.internal_channel,
      client: c.client_channel,
    });
  }
  for (const [key, c] of Object.entries(conventions.clients || {})) {
    add({
      name: c.display_name,
      labels: [key, c.display_name, ...(c.aliases || [])],
      domains: c.email_domains,
      internal: id(c.internal_channel_id),
      client: id(c.channel_id),
    });
  }
  for (const ch of channels) {
    const [, key, kind] = ch.name.match(/^(.+)-(pixelup|internal)$/) || [];
    if (!key || key === 'pixelup') continue;
    add({ name: key, labels: [key], ...(kind === 'pixelup' ? { client: ch.id } : { internal: ch.id }) });
  }
  return known;
}

/**
 * @param {{ company?: string, payer?: string, email?: string, website?: string, title?: string, earlier?: string[] }} who
 * @param {KnownClient[]} known
 * @returns {{ client: KnownClient, sure: boolean, why: string } | null}
 */
export function matchClient({ company = '', payer = '', email = '', website = '', title = '', earlier = [] }, known) {
  const hosts = [companyDomain(email), hostOf(website)].filter(Boolean);
  for (const host of hosts) {
    const client = known.find((k) => [...k.domains].some((d) => host === d || host.endsWith(`.${d}`)));
    if (client) return { client, sure: true, why: `they use ${host}` };
  }
  const names = [company, payer, ...hosts.map(domainName)].map(squash).filter((n) => n.length > 2);
  for (const name of names) {
    const client = known.find((k) => k.labels.has(name));
    if (client) return { client, sure: true, why: 'the name is the same' };
  }
  const mentionedIn = (/** @type {string} */ text) => {
    const words = ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
    return known.find((k) =>
      [...k.labels].some((l) => l.length > 2 && !COMMON_WORDS.has(l) && words.includes(` ${l} `)),
    );
  };
  // Someone can pay for a second company of theirs. Then the payment names it, or their email does.
  for (const before of company || hosts.length ? [] : earlier) {
    const client = mentionedIn(before);
    if (client) return { client, sure: true, why: `the same person paid for “${before}” before` };
  }
  const mentioned = mentionedIn(title);
  return mentioned ? { client: mentioned, sure: false, why: 'the title mentions them' } : null;
}

/**
 * What to call a new client until someone says otherwise: their company, or their email's domain. Not the payer's
 * own name, which is a person's.
 * @param {{ company?: string, email?: string, website?: string }} who
 */
export function suggestName({ company = '', email = '', website = '' }) {
  if (company.trim()) return company.trim();
  const host = hostOf(website) || companyDomain(email);
  const name = host ? domainName(host) : '';
  return name ? name[0].toUpperCase() + name.slice(1) : '';
}
