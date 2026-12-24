import { addPayment, suggestKey, surroundings, welcomeFor } from '../approvals/onboarding.js';
import {
  companyDomain,
  hostOf,
  knownClients,
  matchClient,
  squash,
  suggestName,
} from '../approvals/onboarding-match.js';
import { assertOurs, newRecord, onboardingSettings, postCard, recentCards } from '../approvals/onboarding-record.js';
import { catchUpOnReplies } from '../approvals/onboarding-thread.js';
import { loadConventions } from '../config/index.js';
import { contraAccount, LINKS_TOOL, PAYMENTS_TOOL, readContra, withContra } from '../integrations/contra.js';
import { ContraAuthError, contraStatus, saveContraAccount } from '../integrations/contra-signin.js';
import { DAY_MS, findOwnPosts, listChannels } from './draft-pipeline.js';

/**
 * Watches Contra for new clients. Contra can't tell the bot about one, so it looks every few minutes.
 *
 *  - A new payment link gets a card to approve (`approvals/onboarding-record.js`), unless it is for a client we have.
 *    A link only has a title, so when that says nothing about who it is for, the card asks. Nothing is created here.
 *  - A payment through a link that has a card adds who paid to that card. Any other payment from someone new gets a
 *    card of its own, and one from a client we have gets a line saying so. That line also catches a link that was
 *    wrongly taken for a client we have.
 *  - Every card lists the links and payments it covers, so what was already handled is read back from Slack. A restart
 *    changes nothing, and no storage is needed.
 *  - Nothing from before `payments_since` is looked at, so switching this on doesn't bring up old clients.
 *  - If the sign-in runs out, or Contra's answers stop making sense, it says so in Slack once a day. Otherwise a new
 *    client could be missed and nobody would know.
 */

export const CONNECTION_EVENT = 'contra_connection';
const TICK_MS = 60 * 1000;
const LOOKBACK_MS = 14 * DAY_MS;
/** A burst is more likely a mistake than a very good day. The rest follow at the next check. */
const MAX_CARDS_PER_CHECK = 5;
/** This many failed checks in a row are worth telling someone about. */
const FAILURES_BEFORE_ALERT = 12;

/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('../integrations/contra-payments.js').Payment} Payment */
/** @typedef {import('../integrations/contra-payments.js').PaymentLink} PaymentLink */
/** @typedef {Pick<Payment, 'company' | 'website' | 'email' | 'payer' | 'title' | 'earlier'>} Payer */
/** @typedef {import('../approvals/onboarding-record.js').Card} Card */
/** @typedef {{ info: Function, error: Function }} Logger */
/** @typedef {Awaited<ReturnType<typeof readContra>>} ContraReading */

/** @param {{ ownDomains: string[], since: number }} options @returns {Promise<ContraReading>} */
const readNow = (options) => withContra((session) => readContra(session, options));

/**
 * The list is gone or failed, or it has recent entries of a kind this doesn't know. Those could be new clients.
 * @param {ContraReading} reading
 * @returns {string} What is wrong, or ''.
 */
export function readingProblem({ sources }) {
  const has = (/** @type {string} */ tool) => sources.some((s) => s.tool === tool);
  if (!has(LINKS_TOOL)) return 'the list of payment links I read is not there any more';
  if (!has(PAYMENTS_TOOL)) return 'the list of payments I read is not there any more';
  const failed = sources.find((s) => s.error);
  if (failed) return failed.error;
  const [unread] = sources.flatMap((s) => s.unreadable);
  return unread ? `I don’t understand some of the entries it lists (${unread})` : '';
}

/** Why a payer who already has a card needs no other one. @type {Record<string, string>} */
const HAS_CARD = {
  waiting: 'their card is still waiting for approval',
  running: 'they are being set up right now',
  partly: 'they are being set up on an earlier card',
  done: 'they were set up on an earlier card',
  dismissed: 'someone put their last card aside, as not a new client',
};

/**
 * Who a link is for, as far as its title says. A name like "Acme.com" is also their website.
 * @param {PaymentLink} link
 * @returns {Payer}
 */
function onLink({ company, title }) {
  const website = hostOf(company);
  return { company: website ? '' : company, website, email: '', payer: '', title, earlier: [] };
}

/** The card this payer already has. @param {Payer} p @param {Card[]} cards */
function cardFor(p, cards) {
  const domain = companyDomain(p.email) || hostOf(p.website);
  const name = squash(suggestName(p));
  const payer = squash(p.payer);
  // The same person can pay for two companies, so their name only counts while no two companies are named.
  const other = (/** @type {Card['record']} */ r) => name && r.name && squash(r.name) !== name;
  return cards.find(
    ({ record: r }) =>
      HAS_CARD[r.status] &&
      ((p.email && r.email === p.email) ||
        (domain && (companyDomain(r.email) === domain || hostOf(r.website) === domain)) ||
        (payer && squash(r.payer) === payer && !other(r)) ||
        (name && (squash(r.name) === name || r.key === name))),
  );
}

/**
 * Look once, and post what is new.
 * @param {{ client: WebClient, conventions?: Conventions, logger?: Logger, now?: number, read?: typeof readNow }} args
 * @returns {Promise<{ cards: number, known: number, problem: string }>}
 */
export async function checkContra({
  client,
  conventions = loadConventions(),
  logger = console,
  now = Date.now(),
  read = readNow,
}) {
  const settings = onboardingSettings(conventions);
  const since = Math.max(settings.paymentsSince, now - LOOKBACK_MS);
  const reading = await read({ ownDomains: settings.ownDomains, since });
  const problem = readingProblem(reading);
  for (const s of reading.sources) {
    if (s.error) logger.error(`Contra ${s.tool}: ${s.error}`);
    else if (s.unreadable.length) logger.error(`Contra ${s.tool}: ${s.unreadable.length} of ${s.rows} not understood.`);
  }

  const payments = reading.payments.filter((p) => p.paidAt >= since);
  // The oldest first: when a client has two, the first one is what started it.
  const links = reading.links.filter((l) => l.createdAt >= since).sort((x, y) => x.createdAt - y.createdAt);
  if (!payments.length && !links.length) return { cards: 0, known: 0, problem };
  const cards = await recentCards({ client, settings, now });
  const covered = new Set(cards.flatMap((c) => c.record.links));
  const handled = new Set(cards.flatMap((c) => c.record.payments));
  const newLinks = links.filter((l) => !covered.has(l.slug));
  const newPayments = payments.filter((p) => !p.ids.some((id) => handled.has(id)));
  if (!newLinks.length && !newPayments.length) return { cards: 0, known: 0, problem };

  const channels = await listChannels(client);
  const clients = knownClients(conventions, channels.values());
  let made = 0;
  let known = 0;
  /** @param {Payer} p @param {Partial<Card['record']>} found */
  const cardAbout = async (p, found) => {
    const name = suggestName(p);
    const record = newRecord({
      name,
      website: hostOf(p.website) || companyDomain(p.email),
      email: p.email,
      key: suggestKey(name),
      title: p.title,
      payer: p.payer,
      paid_before: p.earlier[0] || '',
      test: settings.dryRun,
      ...found,
    });
    if (record.status === 'waiting') {
      Object.assign(
        record,
        surroundings({ conventions, channels, record }),
        await welcomeFor({ client, conventions, before: record, after: record }),
      );
    }
    cards.push(await postCard({ client, conventions, record }));
  };

  for (const l of newLinks) {
    const who = onLink(l);
    // Most links are for the next part of a project we have. Saying so each time would only be noise.
    if (cardFor(who, cards) || matchClient(who, clients)?.sure) continue;
    if (made >= MAX_CARDS_PER_CHECK) break;
    await cardAbout(who, { links: [l.slug], link_at: l.createdAt, guessed: l.guessed });
    made++;
  }

  for (const p of newPayments) {
    // A line about a client we have covers one payment, not the next one through the same link.
    const covers = (/** @type {Card['record']} */ r) => r.status !== 'existing' && r.links.includes(p.link);
    const its = p.link ? cards.findIndex((c) => covers(c.record)) : -1;
    if (its >= 0) {
      // Null: the card is in use, and the next check tries again.
      cards[its] = (await addPayment({ client, conventions, card: cards[its], payment: p })) || cards[its];
      continue;
    }
    if (made + known >= MAX_CARDS_PER_CHECK) break;
    const found = { payments: p.ids, paid_at: p.paidAt, links: p.link ? [p.link] : [] };
    const open = cardFor(p, cards);
    const match = matchClient(p, clients);
    if (open || match?.sure) {
      const name = open ? open.record.name || p.payer : /** @type {NonNullable<typeof match>} */ (match).client.name;
      const note = open ? HAS_CARD[open.record.status] : `we already work with them (${match?.why})`;
      await cardAbout(p, { ...found, name, status: 'existing', note });
      known++;
      continue;
    }
    await cardAbout(p, found);
    made++;
  }
  return { cards: made, known, problem };
}

// ---- Telling people about the connection ----------------------------------------------------------

/** @typedef {'connected' | 'signed_out' | 'unreadable'} ConnectionState */

/**
 * Say something about the connection in the onboarding channel. The same thing is said once a day at most.
 * @param {{ client: WebClient, conventions: Conventions, state: ConnectionState, text: string, now?: number }} args
 * @returns {Promise<boolean>} Whether it was posted.
 */
async function postConnection({ client, conventions, state, text, now = Date.now() }) {
  const { channel } = onboardingSettings(conventions);
  await assertOurs({ client, conventions, channelId: channel });
  if (state !== 'connected') {
    const last = await lastConnection({ client, conventions, sinceMs: now - DAY_MS });
    if (last === state) return false;
  }
  /** @type {any[]} */
  const blocks = [{ type: 'section', expand: true, text: { type: 'mrkdwn', text } }];
  if (state === 'signed_out') {
    const label = { type: 'plain_text', text: 'Get a sign-in link' };
    blocks.push({ type: 'actions', elements: [{ type: 'button', action_id: 'contra_connect', text: label }] });
  }
  await client.chat.postMessage({
    channel,
    text,
    blocks,
    unfurl_links: false,
    metadata: { event_type: CONNECTION_EVENT, event_payload: { state } },
  });
  return true;
}

/**
 * @param {{ client: WebClient, conventions: Conventions, sinceMs: number }} args
 * @returns {Promise<string>} The last state that was posted, or ''.
 */
async function lastConnection({ client, conventions, sinceMs }) {
  const posts = await findOwnPosts({
    client,
    channelId: onboardingSettings(conventions).channel,
    oldestTs: (sinceMs / 1000).toFixed(6),
    eventType: CONNECTION_EVENT,
    match: () => true,
  });
  return posts.sort((a, b) => Number(b.ts) - Number(a.ts))[0]?.payload.state || '';
}

/** @param {number} ms */
const dayOf = (ms) =>
  new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(ms);

/**
 * What a new sign-in can see, in words, so a person can check it against what they know.
 * @param {{ account: string, reading: ContraReading, since: number }} args
 * @returns {string}
 */
export function describeConnection({ account, reading, since }) {
  const clean = (/** @type {string} */ s) => s.replace(/[<>&*_`~]/g, '');
  const problem = readingProblem(reading);
  const latest = [...reading.payments].sort((a, b) => b.paidAt - a.paidAt).slice(0, 3);
  const newest = [...reading.links].sort((a, b) => b.createdAt - a.createdAt)[0];
  return [
    `:link: *Contra is connected${account ? ` as ${clean(account)}` : ''}.*`,
    problem
      ? `:warning: But I can’t use it yet: ${clean(problem)}.`
      : latest.length
        ? `I can see client payments. Please check that the latest look right:\n${latest
            .map((p) => {
              const who = [suggestName(p), p.payer].filter(Boolean).join(', ') || 'payer not named';
              return `• ${dayOf(p.paidAt)}: ${clean(who)}${p.title ? `, for “${clean(p.title)}”` : ''}${p.email ? '' : ' (no email)'}`;
            })
            .join('\n')}`
        : 'I don’t see any payments in this account. Is it the one that gets the client payments?',
    newest
      ? `The newest payment link is “${clean(newest.title) || 'without a title'}”, from ${dayOf(newest.createdAt)}.`
      : '',
    Number.isFinite(since)
      ? `A payment link made from ${dayOf(since)} on gets a card, unless it’s for a client we have. A project or an invoice counts once it’s paid.`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * After someone signed in: who it is and what it can see.
 * @param {{ client: WebClient, conventions?: Conventions, logger?: Logger }} args
 * @returns {Promise<void>}
 */
export async function announceConnection({ client, conventions = loadConventions(), logger = console }) {
  const settings = onboardingSettings(conventions);
  try {
    const text = await withContra(async (session) => {
      const account = await contraAccount(session);
      saveContraAccount(account);
      const reading = await readContra(session, {
        ownDomains: settings.ownDomains,
        since: settings.paymentsSince,
        latest: 3,
      });
      logger.info(`Contra connected: ${JSON.stringify(reading.sources)}`);
      return describeConnection({ account, reading, since: settings.paymentsSince });
    });
    await postConnection({ client, conventions, state: 'connected', text });
  } catch (e) {
    logger.error(`Contra: signed in, but the first look failed: ${/** @type {Error} */ (e).message}`);
    const text = ':warning: Someone signed in to Contra, but I couldn’t read anything from it. I’ll keep trying.';
    await postConnection({ client, conventions, state: 'connected', text }).catch((err) => logger.error(err.message));
  }
}

/**
 * Start looking. Returns null when it is off.
 * @param {WebClient} client
 * @param {Logger} logger
 * @returns {NodeJS.Timeout | null}
 */
export function startContraWatch(client, logger) {
  const settings = onboardingSettings(loadConventions());
  if (!settings.enabled) {
    logger.info('Contra watch disabled (onboarding.enabled is not true).');
    return null;
  }
  let nextAt = 0;
  let running = false;
  let failures = 0;

  const look = async () => {
    const conventions = loadConventions();
    if (!contraStatus().connected) {
      // Never signed in: nothing to say. Signed in once, and the login is gone (a redeploy without a volume): say so.
      const last = await lastConnection({ client, conventions, sinceMs: Date.now() - 30 * DAY_MS });
      if (last) throw new ContraAuthError('The Contra sign-in is gone.');
      return;
    }
    const { cards, known, problem } = await checkContra({ client, conventions, logger });
    if (cards || known) logger.info(`Contra: ${cards} new client(s), ${known} payment(s) from clients we have.`);
    if (problem) throw new Error(problem);
    failures = 0;
  };

  catchUpOnReplies({ client, conventions: loadConventions(), logger }).catch((e) =>
    logger.error(`Could not look for replies on new client cards: ${e.message}`),
  );
  const handle = setInterval(() => {
    if (running || Date.now() < nextAt) return;
    running = true;
    nextAt = Date.now() + settings.checkMinutes * 60_000;
    look()
      .catch(async (e) => {
        failures++;
        logger.error(`Contra check failed: ${e.message}`);
        const conventions = loadConventions();
        const tag = settings.approvers.map((a) => `<@${a}>`).join(' ');
        if (e instanceof ContraAuthError) {
          const text = `:warning: ${tag} The bot is signed out of Contra, so it can’t see new payment links. Someone needs to sign in again.`;
          await postConnection({ client, conventions, state: 'signed_out', text });
        } else if (failures >= FAILURES_BEFORE_ALERT) {
          const text = `:warning: ${tag} The bot hasn’t been able to read Contra for a while, so check there for new clients. The reason: ${String(e.message).slice(0, 300).replace(/[<>&]/g, '')}`;
          await postConnection({ client, conventions, state: 'unreadable', text });
        }
      })
      .catch((e) => logger.error(`Could not report the Contra problem: ${e.message}`))
      .finally(() => {
        running = false;
      });
  }, TICK_MS);
  handle.unref?.();
  logger.info(`Contra watch started (every ${settings.checkMinutes} minutes${settings.dryRun ? ', test run' : ''}).`);
  return handle;
}
