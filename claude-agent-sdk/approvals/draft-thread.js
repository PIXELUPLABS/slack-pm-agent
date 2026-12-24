import { query } from '@anthropic-ai/claude-agent-sdk';

import { writeDailyFromLine } from '../agent/daily-draft.js';
import { updateTitle } from '../agent/draft-dates.js';
import { exactText, readReply, reviseForNews, warningsFor } from '../agent/draft-edit.js';
import { dateNote } from '../agent/draft-rules.js';
import { loadConventions } from '../config/index.js';
import { zonedParts } from '../schedules/client-updates.js';
import {
  clientNames,
  createPeople,
  DAILY_EVENT,
  DRAFT_EVENT,
  findOwnPosts,
  listChannels,
  plainNames,
  postToTeam,
  RECAP_EVENT,
  SILENCE_EVENT,
  silenceSettings,
  UPDATE_EVENT,
  updateTeamPost,
  whoAmI,
} from '../schedules/draft-pipeline.js';
import { nextUpdateDay } from '../schedules/progress-updates.js';
import { escapeMrkdwn } from './card-builder.js';
import { DRAFT_LIFE_MS, findSent, LOCK_REACTION, sendApprovedDraft, sendTarget } from './client-send.js';
import {
  approversFor,
  deadlines,
  draftBlocks,
  gapsIn,
  isHandSent,
  loadDraft,
  MAX_TEXT_CHARS,
  sendSettings,
} from './draft-record.js';
import { withoutTags } from './draft-richtext.js';
import { CHANGED_MEANWHILE, catchUpOnHandReplies, handDraftToEdit, saveHandEdit, tooLong } from './hand-sent.js';

/**
 * A draft's life in its thread: posted, changed by replies, approved or rejected, reminded about, expired.
 *
 *  - Only the people in `approversFor` can change or approve it. Anyone else's reply is ignored.
 *  - Every change, by reply or with Edit, is a new version with new buttons; the old one loses its buttons. The
 *    buttons are the only way to approve: a reply saying "looks good" sends nothing.
 *  - Sending is `sendApprovedDraft`'s (`approvals/client-send.js`). Nothing here posts to a client.
 *  - All state is in Slack (`approvals/draft-record.js`). `sweepDrafts` runs every few minutes and picks up what
 *    was missed while the bot was down: replies, reminders, expiry, and a send that was cut short.
 */

/** A send still unconfirmed after this long did not happen, unless its message is found. */
const STUCK_MS = 3 * 60 * 1000;
const MAX_QUOTES = 3;
const MAX_QUOTE_CHARS = 220;
const MAX_EARLIER = 12;

/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('../schedules/draft-pipeline.js').Logger} Logger */
/** @typedef {import('./draft-record.js').DraftThread} DraftThread */
/** @typedef {import('./draft-record.js').DraftVersion} DraftVersion */
/** @typedef {import('./draft-record.js').DraftFields} DraftFields */
/** @typedef {Awaited<ReturnType<typeof openDrafts>>} Drafts */
/** @typedef {{ channelId: string, rootTs: string, messageTs: string, userId: string }} Tap */

/**
 * What everything below needs to know about the workspace.
 * @param {{ client: WebClient, conventions?: Conventions, logger?: Logger, now?: () => number, query?: typeof query, sender?: WebClient }} args - `sender`: tests only.
 */
export async function openDrafts({
  client,
  conventions = loadConventions(),
  logger = console,
  now = Date.now,
  query: queryFn = query,
  sender,
}) {
  const { teamId, botUserId } = await whoAmI(client);
  /** @type {ReturnType<typeof listChannels> | null} */
  let channels = null;
  return {
    client,
    conventions,
    settings: silenceSettings(conventions),
    sends: sendSettings(conventions),
    people: createPeople({ client, conventions, teamId, botUserId }),
    botUserId,
    channels: () => {
      channels ??= listChannels(client);
      return channels;
    },
    logger,
    now,
    query: queryFn,
    sender,
  };
}

/** One thing at a time per thread, so two replies or two taps never work from the same version. */
/** @type {Map<string, Promise<unknown>>} */
const queues = new Map();

/** @template T @param {string} rootTs @param {() => Promise<T>} work @returns {Promise<T>} */
function inTurn(rootTs, work) {
  const turn = (queues.get(rootTs) || Promise.resolve()).then(work, work);
  const settled = turn.catch(() => {});
  queues.set(rootTs, settled);
  settled.then(() => {
    if (queues.get(rootTs) === settled) queues.delete(rootTs);
  });
  return turn;
}

// ---- Words ----------------------------------------------------------------------------------------

/** @param {string[]} items */
const listed = (items) => items.join(', ').replace(/, ([^,]*)$/, ' and $1');

/** How the client's channel is named: linked, or as plain text. @param {Drafts} d @param {string} key @param {string} channelId */
async function whereOf(d, key, channelId) {
  const cfg = d.settings.clients[key];
  if (!plainNames(d.settings, channelId)) return `<#${cfg.client_channel}>`;
  return `#${(await d.channels()).get(cfg.client_channel)?.name || cfg.name}`;
}

/** The lead designer: tagged, or only named. @param {Drafts} d @param {string} key @param {string} channelId */
async function designerOf(d, key, channelId) {
  const { lead_designer: id } = d.settings.clients[key];
  if (!plainNames(d.settings, channelId)) return `<@${id}>`;
  return `@${escapeMrkdwn((await d.people.get(id)).first || id)}`;
}

/** @param {string} text @param {boolean} [byHand] - The designer sends it, not the bot. */
const whatNow = (text, byHand = false) => {
  const gaps = gapsIn(text);
  if (gaps.join() === '[add link]') return "It still needs a link: reply with it, or tell me there isn't one.";
  return gaps.length
    ? `It still needs ${listed(gaps)}: reply with what goes there, or tell me to take that line out.${dateNote(gaps)}`
    : byHand
      ? 'Copy it and send it to the client, or reply in this thread with changes.'
      : "Reply in this thread with changes, or approve it and I'll send it.";
};

/** @param {Drafts} d @param {string} key @param {string} channelId @param {string[]} warnings @param {boolean} [byHand] */
async function notesFor(d, key, channelId, warnings, byHand = false) {
  const before = byHand ? 'send' : 'approve';
  const notes = warnings.length ? [`:warning: Check before you ${before}: ${escapeMrkdwn(listed(warnings))}.`] : [];
  if (!byHand && channelId === d.settings.testChannel) {
    notes.push(`Test: once approved, this goes out in this channel, not in ${await whereOf(d, key, channelId)}.`);
  }
  return notes;
}

/** Something a client or a teammate wrote, on one line, naming people without tagging them. @param {Drafts} d @param {string} text */
async function onOneLine(d, text) {
  for (const [, id] of text.matchAll(/<@([A-Z0-9]+)/g)) await d.people.get(id);
  const line = text
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id) => d.people.nameOf(id) || 'someone')
    .replace(/<![^>]*>/g, '')
    .replace(/<#[A-Z0-9]+(?:\|([^>]*))?>/g, (_, name) => (name ? `#${name}` : 'a channel'))
    .replace(/<([^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<([^>]+)>/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > MAX_QUOTE_CHARS ? `${line.slice(0, MAX_QUOTE_CHARS)}…` : line;
}

// ---- Writing to the thread ------------------------------------------------------------------------

/**
 * Say something in a draft's thread. `seen` marks the reply it answers, so that reply is never dealt with again.
 * @param {Drafts} d
 * @param {DraftThread} draft
 * @param {string} text
 * @param {{ kind: string, seen?: string }} args
 */
async function say(d, draft, text, { kind, seen }) {
  const { client, conventions, settings } = d;
  await postToTeam({
    client,
    conventions,
    settings,
    channelId: draft.channelId,
    threadTs: draft.rootTs,
    text,
    eventType: DRAFT_EVENT,
    payload: { kind, client: draft.root.fields.client, ...(seen && { seen }) },
  });
}

/**
 * Change one version: what it shows, and its record.
 * @param {Drafts} d
 * @param {DraftThread} draft
 * @param {DraftVersion} version
 * @param {{ intro: string, text: string, changes: Record<string, any> }} args
 */
async function rewrite(d, draft, version, { intro, text, changes }) {
  const { client, conventions, settings } = d;
  await updateTeamPost({
    client,
    conventions,
    settings,
    channelId: draft.channelId,
    ts: version.ts,
    text: intro,
    blocks: draftBlocks({ intro, text }),
    eventType: version.eventType,
    payload: { ...version.payload, ...changes },
  });
}

/**
 * Post the first version of a draft in the team channel, or, without a text, ask the designer for a line.
 * @param {Drafts} d
 * @param {{ feature: DraftFields['feature'], key: string, channelId: string, date: string, text: string, lead: string, extra?: Record<string, any> }} args - `lead`: the line on top.
 * @returns {Promise<string>} Its ts.
 */
export async function postDraft(d, { feature, key, channelId, date, text, lead, extra = {} }) {
  const { client, conventions, settings, sends } = d;
  if (text.length > MAX_TEXT_CHARS) throw new Error(`the draft is longer than ${MAX_TEXT_CHARS} characters`);
  const intro = text ? `${lead} ${whatNow(text)}` : lead;
  /** @type {Record<string, any>} */
  const payload = {
    ...extra,
    feature,
    client: key,
    date,
    version: text ? 1 : 0,
    status: text ? 'waiting' : 'asking',
    text,
    seen: '',
    open: true,
    ...deadlines(d.now(), { settings, sends }),
  };
  return postToTeam({
    client,
    conventions,
    settings,
    channelId,
    text: intro,
    blocks: draftBlocks({
      intro,
      text,
      notes: text ? await notesFor(d, key, channelId, []) : [],
      buttons: text ? { approve: !gapsIn(text).length } : null,
    }),
    eventType: feature === 'daily' ? DAILY_EVENT : RECAP_EVENT,
    payload,
  });
}

/**
 * Post a new version in the thread, then take the buttons off the one before it.
 * @param {Drafts} d
 * @param {DraftThread} draft
 * @param {{ text: string, lead?: string, warnings?: string[], seen?: string }} args
 */
async function postVersion(d, draft, { text, lead, warnings = [], seen = draft.seen }) {
  const { client, conventions, settings } = d;
  const { channelId, rootTs, latest } = draft;
  const { feature, client: key, date, remind_at, expires_at, by_hand: byHand } = draft.root.fields;
  if (text.length > MAX_TEXT_CHARS) {
    const tooLong = `That comes to ${text.length} characters, and I can post at most ${MAX_TEXT_CHARS}. Can you shorten it?`;
    await say(d, draft, tooLong, { kind: 'question', seen });
    return;
  }
  const version = latest.fields.version + 1;
  const intro = `${lead || `Version ${version}.`} ${whatNow(text, byHand)}`;
  const buttons = { approve: !byHand && !gapsIn(text).length };
  await postToTeam({
    client,
    conventions,
    settings,
    channelId,
    threadTs: rootTs,
    text: intro,
    blocks: draftBlocks({ intro, text, notes: await notesFor(d, key, channelId, warnings, byHand), buttons }),
    eventType: DRAFT_EVENT,
    payload: {
      ...{ feature, client: key, date, version, status: 'waiting', text, seen, remind_at, expires_at },
      ...(byHand && { by_hand: true }),
    },
  });
  await rewrite(d, draft, latest, {
    intro: latest.fields.text ? '_Replaced by the newer version below._' : '_Thanks, drafted below._',
    text: latest.fields.text,
    changes: { status: 'replaced' },
  });
}

/**
 * Nothing more happens to this draft. The first message says so too, because that is the one people see.
 * @param {Drafts} d
 * @param {DraftThread} draft
 * @param {{ status: DraftFields['status'], line: string, changes?: Record<string, any> }} args
 */
async function close(d, draft, { status, line, changes = {} }) {
  const { root, latest } = draft;
  const { text } = latest.fields;
  if (latest !== root) await rewrite(d, draft, latest, { intro: line, text, changes: { status } });
  await rewrite(d, draft, root, { intro: line, text, changes: { ...changes, status, open: false } });
}

/** @param {Drafts} d @param {DraftThread} draft @param {{ ts: string, targetId: string, approvedBy: string }} args */
async function closeSent(d, draft, { ts, targetId, approvedBy }) {
  const name = escapeMrkdwn((await d.people.get(approvedBy)).name || 'someone');
  /** @type {string | undefined} */
  let link;
  try {
    link = (await d.client.chat.getPermalink({ channel: targetId, message_ts: ts })).permalink;
  } catch {
    // The message is out either way; the line just has no link.
  }
  const line = `:white_check_mark: Sent, approved by ${name}.${link ? ` <${link}|See the message>` : ''}`;
  await close(d, draft, { status: 'sent', line, changes: { sent_ts: ts, sent_channel: targetId } });
}

/** @param {Drafts} d @param {DraftThread} draft */
async function closeExpired(d, draft) {
  const at = new Intl.DateTimeFormat('en-US', { timeZone: d.settings.timezone, hour: 'numeric', hour12: true });
  const time = at.format(new Date(draft.root.fields.expires_at));
  const line = draft.root.fields.by_hand
    ? `:hourglass: Closed at ${time}. I don't send this one, so check that the client got it.`
    : `:hourglass: Expired: nobody approved it by ${time}, so nothing was sent.`;
  await close(d, draft, { status: 'expired', line });
}

// ---- The buttons ----------------------------------------------------------------------------------

/**
 * Someone tapped Approve.
 * @param {Drafts} d
 * @param {Tap} tap
 * @returns {Promise<string>} What to tell only them, or ''.
 */
export function approveDraft(d, tap) {
  const { client, conventions, logger, now, sender } = d;
  const { channelId, rootTs } = tap;
  const load = () => loadDraft({ client, channelId, rootTs, botUserId: d.botUserId });
  return inTurn(rootTs, async () => {
    /** @type {import('./client-send.js').SendResult} */
    let result;
    try {
      result = await sendApprovedDraft({ client, conventions, logger, now, ...(sender && { sender }), ...tap });
    } catch (e) {
      // Only a problem before the message was posted ends up here.
      logger.error(`Approving a draft failed: ${/** @type {Error} */ (e).message}`);
      const draft = await load();
      if (draft && isLocked(d, draft)) await tryAgain(d, draft, 'Something went wrong before I could send this');
      return "Something went wrong, so I haven't sent it. Please try again.";
    }
    const draft = await load();
    if (!draft) return 'reason' in result ? result.reason : '';
    const where = await whereOf(d, draft.root.fields.client, channelId);
    if (result.status === 'sent') {
      await closeSent(d, draft, { ts: result.ts, targetId: result.targetId, approvedBy: tap.userId });
    } else if (result.status === 'held') {
      await hold(d, draft, result.messages);
    } else if (result.status === 'failed') {
      await tryAgain(d, draft, `I couldn't post this in ${where} (Slack said ${escapeMrkdwn(result.reason)})`);
    } else if (result.status === 'unknown') {
      const text = `Slack didn't answer, so I can't tell yet whether this went out in ${where}. I'll check and tell you here in a few minutes.`;
      await say(d, draft, text, { kind: 'unsure' });
    } else {
      const { status, expires_at } = draft.latest.fields;
      if (status === 'waiting' && now() >= expires_at) await closeExpired(d, draft);
      return result.reason;
    }
    return '';
  });
}

/** The same text again with fresh buttons, after a send that did not happen. @param {Drafts} d @param {DraftThread} draft @param {string} why */
async function tryAgain(d, draft, why) {
  const { text } = draft.latest.fields;
  await postVersion(d, draft, { text, lead: `${why}. Nothing was sent.`, warnings: await warningsIn(d, draft, text) });
}

/** Has a send of the latest version begun? @param {Drafts} d @param {DraftThread} draft */
function isLocked(d, draft) {
  const message = draft.messages.find((m) => m.ts === draft.latest.ts);
  return (message?.reactions || []).some(
    (/** @type {any} */ r) => r.name === LOCK_REACTION && r.users?.includes(d.botUserId),
  );
}

/** @param {Drafts} d @param {DraftThread} draft @param {string} text */
async function warningsIn(d, draft, text) {
  return warningsFor(text, await otherNamesFor(d, draft.root.fields.client));
}

/** @param {Drafts} d @param {string} key */
async function otherNamesFor(d, key) {
  const { conventions, settings } = d;
  return clientNames({ key, conventions, settings, channels: await d.channels() }).otherNames;
}

/**
 * Someone wrote in the client channel after the draft: show it, and ask again.
 * @param {Drafts} d
 * @param {DraftThread} draft
 * @param {any[]} messages
 */
async function hold(d, draft, messages) {
  const { client: key } = draft.root.fields;
  const cfg = d.settings.clients[key];
  const { text } = draft.latest.fields;
  /** @type {string[]} */
  const news = [];
  /** @type {string[]} */
  const quotes = [];
  for (const m of messages) {
    const name = (await d.people.get(m.user)).name || 'Someone';
    const side = (await d.people.sideOf(m)) === 'team' ? 'the agency' : 'the client';
    news.push(`${name} (${side}): ${m.text || '(a file, with no text)'}`);
    if (messages.length - news.length >= MAX_QUOTES) continue;
    const { permalink } = await d.client.chat.getPermalink({ channel: cfg.client_channel, message_ts: m.ts });
    const said = (await onOneLine(d, m.text || '')) || 'a file';
    quotes.push(`> *${escapeMrkdwn(name)}:* ${said} <${permalink}|View>`);
  }
  let revised = text;
  try {
    const otherNames = await otherNamesFor(d, key);
    const { nameOf } = d.people;
    revised = await reviseForNews({
      clientName: cfg.name,
      text,
      news: news.join('\n\n'),
      otherNames,
      nameOf,
      query: d.query,
    });
  } catch (e) {
    d.logger.error(`Draft for ${key}: could not check it against the new message: ${/** @type {Error} */ (e).message}`);
  }
  const lead = [
    `New in ${await whereOf(d, key, draft.channelId)} since this draft, so I haven't sent it:`,
    ...quotes,
    `${revised === text ? 'I left the draft as it was.' : 'I changed the draft to match.'} Please look at it again.`,
  ].join('\n');
  await postVersion(d, draft, { text: revised, lead, warnings: await warningsIn(d, draft, revised) });
}

/**
 * Someone tapped Reject.
 * @param {Drafts} d
 * @param {Tap} tap
 * @returns {Promise<string>} What to tell only them, or ''.
 */
export function rejectDraft(d, { channelId, rootTs, messageTs, userId }) {
  return inTurn(rootTs, async () => {
    const draft = await loadDraft({ client: d.client, channelId, rootTs, botUserId: d.botUserId });
    const { client: key, feature } = draft?.root.fields || {};
    const cfg = key && d.settings.clients[key];
    if (!draft || !cfg || !feature) return "I can't find that draft any more.";
    const isTest = channelId === d.settings.testChannel;
    if (!approversFor({ feature, cfg, sends: d.sends, isTest }).includes(userId)) {
      return "You can't approve or reject this one.";
    }
    if (draft.latest.ts !== messageTs) return "There's a newer version below. Use the buttons on that one.";
    if (draft.latest.fields.status !== 'waiting') return 'This draft is already closed.';
    const name = escapeMrkdwn((await d.people.get(userId)).name || 'someone');
    await close(d, draft, { status: 'rejected', line: `:x: Rejected by ${name}. Nothing was sent.` });
    return '';
  });
}

// ---- The Edit form ---------------------------------------------------------------------------------

/**
 * Why this person can't change this version by hand right now, or ''.
 * @param {Drafts} d
 * @param {DraftThread} draft
 * @param {Pick<Tap, 'messageTs' | 'userId'>} tap
 * @returns {string}
 */
function whyNoEdit(d, draft, { messageTs, userId }) {
  const { client: key, feature, expires_at } = draft.root.fields;
  const cfg = d.settings.clients[key];
  if (!cfg) return "I can't find that draft any more.";
  const isTest = draft.channelId === d.settings.testChannel;
  if (!approversFor({ feature, cfg, sends: d.sends, isTest }).includes(userId)) return "You can't change this one.";
  if (draft.latest.ts !== messageTs) return CHANGED_MEANWHILE;
  if (draft.latest.fields.status !== 'waiting' || isLocked(d, draft) || d.now() >= expires_at) {
    return 'This draft is already closed.';
  }
  return '';
}

/**
 * Someone tapped Edit: what the form starts from, or why there is none. `sends`: the bot sends it once approved.
 * @param {Drafts} d
 * @param {Tap} tap
 * @returns {Promise<{ reason: string } | { text: string, rev: string, sends: boolean }>}
 */
export async function draftToEdit(d, tap) {
  const { channelId, rootTs } = tap;
  const draft = await loadDraft({ client: d.client, channelId, rootTs, botUserId: d.botUserId });
  if (!draft) {
    const hand = await handDraftToEdit(d, tap);
    if (!hand) return { reason: "I can't find that draft any more." };
    return 'reason' in hand ? hand : { ...hand, sends: false };
  }
  const reason = whyNoEdit(d, draft, tap);
  return reason ? { reason } : { text: draft.latest.fields.text, rev: '', sends: !draft.root.fields.by_hand };
}

/**
 * Save what someone wrote in the Edit form. Everything is checked again: the form may have been open for an hour.
 * @param {Drafts} d
 * @param {Tap & { rev: string, was: string, text: string }} edit - `was`: the text the form started with, as the form writes it.
 * @returns {Promise<string>} Why it was not saved, or ''.
 */
export async function saveEdit(d, { rev, was, text: given, ...tap }) {
  const { channelId, rootTs, userId } = tap;
  for (const [, id] of given.matchAll(/<@([A-Z0-9]+)/g)) await d.people.get(id);
  const { text, untagged } = withoutTags(given, d.people.nameOf);
  if (!text) return 'There is nothing in it.';
  if (text === was) return '';
  const found = await inTurn(rootTs, async () => {
    const draft = await loadDraft({ client: d.client, channelId, rootTs, botUserId: d.botUserId });
    if (!draft) return null;
    const reason = whyNoEdit(d, draft, tap);
    if (reason) return reason;
    if (text.length > MAX_TEXT_CHARS) return tooLong(text, MAX_TEXT_CHARS);
    const warnings = await warningsIn(d, draft, text);
    if (untagged) warnings.push('I took out the tags, because nobody gets tagged in a client channel');
    const name = escapeMrkdwn((await d.people.get(userId)).name || 'someone');
    await postVersion(d, draft, {
      text,
      lead: `Version ${draft.latest.fields.version + 1}, edited by ${name}.`,
      warnings,
    });
    return '';
  });
  return (
    found ?? (await saveHandEdit(d, { channelId, rootTs, userId, rev, text })) ?? "I can't find that draft any more."
  );
}

// ---- Replies --------------------------------------------------------------------------------------

/**
 * Deal with the replies in a draft's thread that nobody dealt with yet. Safe to call at any time.
 * @param {Drafts} d
 * @param {{ channelId: string, rootTs: string, event?: any }} args - `event`: a reply Slack just told us about, in case the thread does not show it yet.
 * @returns {Promise<void>}
 */
export function handleReplies(d, { channelId, rootTs, event }) {
  return inTurn(rootTs, async () => {
    const draft = await loadDraft({ client: d.client, channelId, rootTs, botUserId: d.botUserId });
    if (!draft) return;
    if (event && !draft.messages.some((m) => m.ts === event.ts)) draft.messages.push(event);
    await answerReplies(d, draft);
  });
}

/** @param {Drafts} d @param {DraftThread} draft */
async function answerReplies(d, draft) {
  const { feature, client: key, expires_at } = draft.root.fields;
  const { status } = draft.latest.fields;
  const cfg = d.settings.clients[key];
  if (!cfg || !['waiting', 'asking'].includes(status) || d.now() >= expires_at) return;
  const isTest = draft.channelId === d.settings.testChannel;
  const allowed = approversFor({ feature, cfg, sends: d.sends, isTest });
  const fromApprovers = draft.messages.filter(
    (m) =>
      m.ts !== draft.rootTs &&
      allowed.includes(m.user) &&
      (!m.subtype || ['file_share', 'thread_broadcast'].includes(m.subtype)),
  );
  const fresh = fromApprovers.filter((m) => Number(m.ts) > Number(draft.seen || 0));
  if (!fresh.length) return;
  const seen = fresh[fresh.length - 1].ts;

  for (const [, id] of fromApprovers
    .map((m) => m.text || '')
    .join('\n')
    .matchAll(/<@([A-Z0-9]+)/g)) {
    await d.people.get(id);
  }
  const { nameOf } = d.people;
  const { name: clientName } = cfg;
  const otherNames = await otherNamesFor(d, key);
  let { text } = draft.latest.fields;
  /** @type {string[]} */
  const warnings = [];
  if (fresh.some((m) => m.files?.length))
    warnings.push("I can only send text, so the file you attached won't go with it");

  try {
    // "use this:" replaces everything before it. Replies after it are changes to that text.
    const exactAt = fresh.findLastIndex((m) => exactText(m.text, nameOf));
    const exact = exactAt >= 0 ? exactText(fresh[exactAt].text, nameOf) : null;
    if (exact && !exact.text) {
      await say(d, draft, 'What should it say? Put the text after "use this:".', { kind: 'question', seen });
      return;
    }
    if (exact) {
      text = exact.text;
      if (exact.untagged) warnings.push('I took out the tags, because nobody gets tagged in a client channel');
    }
    const rest = fresh.slice(exactAt + 1).filter((m) => m.text?.trim());
    const replies = rest.map((m) => `${nameOf(m.user) || 'Approver'}: ${m.text}`);

    if (!exact && !replies.length) {
      const text = 'I can only work with text. What should change?';
      await say(d, draft, text, { kind: 'question', seen });
      return;
    }
    if (!exact && status === 'asking') {
      const written = await writeDailyFromLine({
        clientName,
        line: rest.map((m) => m.text).join('\n'),
        today: zonedParts(new Date(d.now()), d.settings.timezone).dateKey,
        title: updateTitle(clientName, draft.root.fields.date),
        nextUpdate: nextUpdateDay(d.now(), d.conventions),
        voice: d.conventions.agency.voice,
        otherNames,
        nameOf,
        query: d.query,
      });
      if (!written.text) {
        const why = written.empty
          ? "I couldn't find anything in that to tell the client"
          : `That one didn't work: ${listed(written.problems)}`;
        const ask = `${escapeMrkdwn(why)}. Say it another way, or reply with "use this:" and the exact text. If there's nothing to send today, just leave this.`;
        await say(d, draft, ask, { kind: 'question', seen });
        return;
      }
      ({ text } = written);
    } else if (replies.length) {
      const earlier = draft.messages
        .filter((m) => Number(m.ts) < Number(fresh[0].ts))
        .filter((m) => fromApprovers.includes(m) || m.metadata?.event_payload?.kind === 'question')
        .slice(-MAX_EARLIER)
        .map((m) => `${m.user === d.botUserId ? 'You asked' : nameOf(m.user) || 'Approver'}: ${m.text}`);
      const answer = await readReply({ clientName, text, earlier, replies, nameOf, query: d.query });
      if (answer.action === 'question') {
        await say(d, draft, answer.question, { kind: 'question', seen });
        return;
      }
      if (answer.action === 'edit') {
        ({ text } = answer);
        if (answer.flag) warnings.push(answer.flag);
      } else if (!exact) {
        const byHand = draft.root.fields.by_hand;
        const hint = byHand
          ? "I don't send this one: copy the draft and send it to the client."
          : gapsIn(text).length
            ? whatNow(text)
            : "Tap *Approve and send* on the latest version and I'll send it.";
        if (answer.action === 'approve') await say(d, draft, hint, { kind: 'hint', seen });
        else await markSeen(d, draft, seen);
        return;
      }
    }
  } catch (e) {
    d.logger.error(`Draft for ${key}: could not work out a reply: ${/** @type {Error} */ (e).message}`);
    const text = 'I couldn\'t work that one out. Say it another way, or reply with "use this:" and the exact text.';
    await say(d, draft, text, { kind: 'question', seen });
    return;
  }
  await postVersion(d, draft, { text, seen, warnings: [...warningsFor(text, otherNames), ...warnings] });
}

/** A reply that asked for nothing: remember it, and say nothing. @param {Drafts} d @param {DraftThread} draft @param {string} seen */
async function markSeen(d, draft, seen) {
  const { client, conventions, settings } = d;
  const { ts, eventType, payload } = draft.latest;
  const { text, blocks } = draft.messages.find((m) => m.ts === ts);
  await updateTeamPost({
    client,
    conventions,
    settings,
    channelId: draft.channelId,
    ts,
    text,
    blocks,
    eventType,
    payload: { ...payload, seen },
  });
}

// ---- What happens on its own ----------------------------------------------------------------------

/**
 * The drafts in a channel that something can still happen to: the ones to approve, and the ones sent by hand.
 * @param {Drafts} d
 * @param {string} channelId
 */
async function openRoots(d, channelId) {
  const isOpen = (/** @type {any} */ payload) => payload.open === true && Boolean(payload.status);
  const posts = await findOwnPosts({
    client: d.client,
    channelId,
    oldestTs: ((d.now() - DRAFT_LIFE_MS) / 1000).toFixed(6),
    eventType: [DAILY_EVENT, RECAP_EVENT, UPDATE_EVENT, SILENCE_EVENT],
    match: () => true,
  });
  return {
    toApprove: posts.filter((p) => [DAILY_EVENT, RECAP_EVENT].includes(p.eventType) && isOpen(p.payload)),
    byHand: posts.filter((p) => isHandSent({ metadata: { event_type: p.eventType, event_payload: p.payload } })),
  };
}

/**
 * Look after one draft.
 * @param {Drafts} d
 * @param {DraftThread} draft
 */
async function tend(d, draft) {
  const { channelId, rootTs, latest, root } = draft;
  const { client: key, remind_at, expires_at } = root.fields;
  const { status } = latest.fields;
  if (!d.settings.clients[key]?.active) return;

  if (status === 'sending' || (status === 'waiting' && isLocked(d, draft))) {
    // A send that was cut short. Its message says whether it happened.
    const targetId = await sendTarget({ client: d.client, conventions: d.conventions, channelId, key });
    const ts = await findSent({ client: d.client, targetId, channelId, rootTs });
    if (ts) await closeSent(d, draft, { ts, targetId, approvedBy: latest.fields.approved_by || '' });
    else if (d.now() - (Date.parse(latest.payload.approved_at || '') || 0) > STUCK_MS) {
      await tryAgain(d, draft, "The last try didn't go through");
    }
    return;
  }
  if (!['waiting', 'asking'].includes(status)) {
    // The bot stopped between the two messages it closes.
    const intro = draft.messages.find((m) => m.ts === latest.ts)?.text || '_Closed._';
    if (latest !== root)
      await rewrite(d, draft, root, { intro, text: latest.fields.text, changes: { status, open: false } });
    return;
  }
  if (d.now() >= expires_at) {
    await closeExpired(d, draft);
    return;
  }
  await answerReplies(d, draft);
  if (!d.sends.reminder) return;
  const reminded = draft.messages.some((m) => m.metadata?.event_payload?.kind === 'reminder');
  if (d.now() < remind_at || reminded) return;
  await say(d, draft, await reminderText(d, draft, ''), { kind: 'reminder' });
}

/** @param {Drafts} d @param {DraftThread} draft @param {string} why */
async function reminderText(d, draft, why) {
  const { client: key, expires_at, feature, by_hand: byHand } = draft.root.fields;
  const at = new Intl.DateTimeFormat('en-US', { timeZone: d.settings.timezone, hour: 'numeric', hour12: true });
  const what = feature === 'daily' ? 'update' : 'recap';
  const todo =
    draft.latest.fields.status === 'asking'
      ? `I still need a line from you to draft the ${what}.`
      : byHand
        ? `this ${what} is still open here. If the client doesn't have it yet, send them the latest version.`
        : `this ${what} is still waiting. Approve the latest version, or reply with changes.`;
  if (byHand && draft.latest.fields.status !== 'asking')
    return `${await designerOf(d, key, draft.channelId)} ${why}${todo}`;
  return `${await designerOf(d, key, draft.channelId)} ${why}${todo} It expires at ${at.format(new Date(expires_at))}.`;
}

/**
 * Look after every open draft: replies missed while the bot was down, reminders, expiry, and sends that were
 * cut short.
 * @param {Drafts} d
 * @returns {Promise<{ open: number, failed: number }>}
 */
export async function sweepDrafts(d) {
  const { settings } = d;
  const channels = new Set([
    settings.testChannel,
    ...(settings.dryRun
      ? []
      : Object.values(settings.clients)
          .filter((c) => c.active)
          .map((c) => c.internal_channel)),
  ]);
  const result = { open: 0, failed: 0 };
  for (const channelId of channels) {
    try {
      const { toApprove, byHand } = await openRoots(d, channelId);
      result.failed += await catchUpOnHandReplies(d, channelId, byHand);
      for (const { ts: rootTs } of toApprove) {
        result.open++;
        await inTurn(rootTs, async () => {
          const draft = await loadDraft({ client: d.client, channelId, rootTs, botUserId: d.botUserId });
          if (draft) await tend(d, draft);
        }).catch((e) => {
          result.failed++;
          d.logger.error(`Draft ${channelId}/${rootTs}: ${e.message}`);
        });
      }
    } catch (e) {
      result.failed++;
      d.logger.error(`Drafts in ${channelId}: ${/** @type {Error} */ (e).message}`);
    }
  }
  return result;
}

/**
 * The silence alert's reminder: when a draft for this client is already waiting in this channel, its designer is
 * reminded there, once per draft, instead of getting a second draft.
 * @param {Drafts} d
 * @param {{ channelId: string, key: string, hours: number }} args
 * @returns {Promise<'none' | 'reminded' | 'already'>}
 */
export async function remindWaitingDraft(d, { channelId, key, hours }) {
  const roots = (await openRoots(d, channelId)).toApprove.filter((r) => r.payload.client === key);
  for (const { ts: rootTs } of roots) {
    const draft = await loadDraft({ client: d.client, channelId, rootTs, botUserId: d.botUserId });
    if (
      !draft ||
      !['waiting', 'asking'].includes(draft.latest.fields.status) ||
      d.now() >= draft.root.fields.expires_at
    ) {
      continue;
    }
    if (draft.messages.some((m) => m.metadata?.event_payload?.kind === 'silence')) return 'already';
    const why = `we haven't written in ${await whereOf(d, key, channelId)} for ${hours} hours, and `;
    await say(d, draft, await reminderText(d, draft, why), { kind: 'silence' });
    return 'reminded';
  }
  return 'none';
}

/**
 * Is this a channel drafts are posted in? By name, and cheap: most messages are elsewhere.
 * @param {Conventions} conventions
 * @param {string} channelId
 * @returns {boolean}
 */
export function holdsDrafts(conventions, channelId) {
  const settings = silenceSettings(conventions);
  return (
    channelId === settings.testChannel ||
    (!settings.dryRun && Object.values(settings.clients).some((c) => c.active && c.internal_channel === channelId))
  );
}
