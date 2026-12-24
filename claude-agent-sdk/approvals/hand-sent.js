import { exactText, readReply, warningsFor } from '../agent/draft-edit.js';
import { dateNote, gapsIn } from '../agent/draft-rules.js';
import { clientNames, postToTeam, updateTeamPost } from '../schedules/draft-pipeline.js';
import { escapeMrkdwn } from './card-builder.js';
import { asLines, CARD_REPLY_EVENT, inTurn, newReplies, readThread } from './card-replies.js';
import { approversFor, isHandSent } from './draft-record.js';
import { fits, pack, unpack } from './hidden-data.js';

/**
 * Drafts the designer sends by hand: the Tuesday and Friday updates, and what a silence alert drafts.
 *
 * Each is two messages in the team channel: a note with an Edit button, and under it the draft alone, ready to copy.
 * Edit, or a reply under either message, changes the draft where it stands, so the message to copy is always the
 * right one. There is no Approve button: the bot never sends these (decided 2026-12-23).
 *
 * All state is in Slack: the draft is its own record, and hidden metadata holds the text before the last change.
 */

/** Slack refuses to change a message whose text is longer. As blocks it can be longer, up to this much per block. */
const MAX_PLAIN_CHARS = 4000;
const MAX_BLOCK_CHARS = 2900;
/** Far more than an update needs. */
export const MAX_HAND_CHARS = 10_000;
/** The draft is posted right after its note. */
const DRAFT_WITHIN_S = 10 * 60;
const UNDO = /^\s*(?:<@[A-Z0-9]+>[\s,:]*)*(?:please\s+)?undo\b[^\n]{0,30}$/i;

/** @typedef {import('./draft-thread.js').Drafts} Drafts */
/** @typedef {import('../config/index.js').SilenceClientConfig} SilenceClientConfig */
/**
 * @typedef {Object} HandDraft
 * @property {string} key
 * @property {SilenceClientConfig} cfg
 * @property {string} channelId
 * @property {any} root - The message people reply under: the note, or the draft itself.
 * @property {any} draft - The message with the draft.
 * @property {string} text
 * @property {any[]} messages - The thread under `root`, oldest first.
 */

// ---- Posting --------------------------------------------------------------------------------------

/** @param {string} text */
const section = (text) => ({ type: 'section', expand: true, text: { type: 'mrkdwn', text } });

/**
 * A draft as one message that can still be changed later: plain text, or blocks when it is too long for that.
 * @param {string} text
 * @returns {{ text: string, blocks?: any[] }}
 */
export function asMessage(text) {
  if (text.length <= MAX_PLAIN_CHARS) return { text };
  /** @type {string[]} */
  const parts = [];
  for (const line of text.split('\n')) {
    const last = parts.at(-1);
    if (last !== undefined && last.length + line.length < MAX_BLOCK_CHARS) parts[parts.length - 1] = `${last}\n${line}`;
    else parts.push(line);
  }
  return { text: `${text.slice(0, 200)}…`, blocks: parts.map(section) };
}

/** @param {any} m @returns {string} */
const textOf = (m) => {
  // Slack adds a "rich_text" block of its own to plain messages. Ours are sections.
  const ours = (m.blocks || []).filter((/** @type {any} */ b) => b.type === 'section');
  return ours.length ? ours.map((/** @type {any} */ b) => b.text.text).join('\n') : m.text || '';
};

/**
 * Post the note above a draft, with the button to change it. The draft goes right after it, as a message of its own.
 * @param {Parameters<typeof postToTeam>[0]} post
 */
export async function postNote(post) {
  return postToTeam({
    ...post,
    payload: { ...post.payload, has_draft: true },
    blocks: [
      section(post.text),
      {
        type: 'actions',
        elements: [{ type: 'button', action_id: 'draft_edit', text: { type: 'plain_text', text: 'Edit' } }],
      },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: 'To change the draft below, tap Edit or reply here with what to change.' }],
      },
    ],
  });
}

// ---- Reading back ---------------------------------------------------------------------------------

/**
 * The draft that a message or its thread is about. Null when it is not one of these.
 * @param {Drafts} d
 * @param {{ channelId: string, rootTs: string }} args
 * @returns {Promise<HandDraft | null>}
 */
async function loadHandDraft(d, { channelId, rootTs }) {
  const messages = await readThread({ client: d.client, channelId, rootTs });
  const root = messages.find((m) => m.ts === rootTs);
  if (root?.user !== d.botUserId || !isHandSent(root)) return null;
  const { event_type: type, event_payload: about } = root.metadata;
  const cfg = d.settings.clients[about.client];
  if (!cfg) return null;
  let draft = root;
  if (about.kind !== 'draft') {
    const res = await d.client.conversations.history({
      channel: channelId,
      oldest: rootTs,
      latest: (Number(rootTs) + DRAFT_WITHIN_S).toFixed(6),
      limit: 100,
      include_all_metadata: true,
    });
    draft = /** @type {any[]} */ (res.messages || [])
      .filter((m) => m.user === d.botUserId && m.metadata?.event_type === type)
      .filter(({ metadata: { event_payload: p } }) => p.kind === 'draft' && p.client === about.client)
      .sort((a, b) => Number(a.ts) - Number(b.ts))[0];
  }
  return draft ? { key: about.client, cfg, channelId, root, draft, text: textOf(draft), messages } : null;
}

/** @param {Drafts} d @param {HandDraft} hand @param {string} userId */
const mayChange = (d, { cfg }, userId) =>
  approversFor({ feature: 'daily', cfg, sends: d.sends, isTest: false }).includes(userId);

/** One at a time per channel: a note and its draft have a thread each, but there is one draft. @template T @param {string} channelId @param {() => Promise<T>} work */
const oneAtATime = (channelId, work) => inTurn(`hand-sent:${channelId}`, work);

/** @param {string[]} items */
const listed = (items) => items.join(', ').replace(/, ([^,]*)$/, ' and $1');

// ---- Changing it ----------------------------------------------------------------------------------

/**
 * Put a new text in the draft's message.
 * @param {Drafts} d
 * @param {HandDraft} hand
 * @param {string} text
 */
async function change({ client, conventions, settings }, { channelId, draft, text: was }, text) {
  const { event_type: eventType, event_payload: payload } = draft.metadata;
  const { before: _before, was: _was, ...rest } = payload;
  const about = { ...rest, rev: (payload.rev || 0) + 1 };
  // For "undo". A text too long to keep can't be undone, but the draft still takes changes.
  const withUndo = { ...about, was: pack(was) };
  await updateTeamPost({
    client,
    conventions,
    settings,
    channelId,
    ts: draft.ts,
    ...asMessage(text),
    eventType,
    payload: fits({ event_type: eventType, event_payload: withUndo }) ? withUndo : about,
  });
}

/**
 * What the Edit form starts from.
 * @param {Drafts} d
 * @param {{ channelId: string, rootTs: string, userId: string }} tap
 * @returns {Promise<{ reason: string } | { text: string, rev: string } | null>} Null when this is not such a draft.
 */
export async function handDraftToEdit(d, { channelId, rootTs, userId }) {
  const hand = await loadHandDraft(d, { channelId, rootTs });
  if (!hand) return null;
  if (!mayChange(d, hand, userId)) return { reason: "You can't change this one." };
  return { text: hand.text, rev: String(hand.draft.metadata.event_payload.rev || 0) };
}

/**
 * Save what someone wrote in the form.
 * @param {Drafts} d
 * @param {{ channelId: string, rootTs: string, userId: string, rev: string, text: string }} edit
 * @returns {Promise<string | null>} Why it was not saved, '' when it was, null when this is not such a draft.
 */
export function saveHandEdit(d, { channelId, rootTs, userId, rev, text }) {
  return oneAtATime(channelId, async () => {
    const hand = await loadHandDraft(d, { channelId, rootTs });
    if (!hand) return null;
    if (!mayChange(d, hand, userId)) return "You can't change this one.";
    if (String(hand.draft.metadata.event_payload.rev || 0) !== rev) return CHANGED_MEANWHILE;
    if (text.length > MAX_HAND_CHARS) return tooLong(text, MAX_HAND_CHARS);
    await change(d, hand, text);
    return '';
  });
}

export const CHANGED_MEANWHILE =
  'This draft changed while you were editing. Copy your text, close this, and tap Edit on the newest version.';
/** @param {string} text @param {number} max */
export const tooLong = (text, max) => `That is ${text.length} characters, and I can post at most ${max}. Shorten it.`;

/**
 * Deal with the replies under a note or its draft that nobody dealt with yet. Safe to call at any time.
 * @param {Drafts} d
 * @param {{ channelId: string, rootTs: string, event?: any }} args - `event`: a reply Slack just told us about, in case the thread does not show it yet.
 * @returns {Promise<void>}
 */
export function answerHandReplies(d, { channelId, rootTs, event }) {
  return oneAtATime(channelId, async () => {
    const hand = await loadHandDraft(d, { channelId, rootTs });
    if (!hand) return;
    if (event && !hand.messages.some((m) => m.ts === event.ts)) hand.messages.push(event);
    const { client, conventions, settings, people, botUserId } = d;
    const { fresh, earlier, seen } = newReplies({
      messages: hand.messages,
      rootTs,
      botUserId,
      allowed: (id) => mayChange(d, hand, id),
      since: Number(hand.root.metadata.event_payload.seen) || 0,
    });
    if (!fresh.length) return;
    /** @param {string} text */
    const say = (text) =>
      postToTeam({
        client,
        conventions,
        settings,
        channelId,
        threadTs: rootTs,
        text,
        eventType: CARD_REPLY_EVENT,
        payload: { seen },
      });

    /** @type {Awaited<ReturnType<typeof workOut>>} */
    let answer;
    try {
      answer = await workOut(d, hand, { fresh, earlier: await asLines({ messages: earlier, botUserId, people }) });
    } catch (e) {
      d.logger.error(`Draft for ${hand.key}: could not work out a reply: ${/** @type {Error} */ (e).message}`);
      await say('I couldn\'t work that one out. Say it another way, or reply with "use this:" and the exact text.');
      return;
    }
    if (answer.text === undefined) {
      if (answer.say) await say(answer.say);
      else await markSeen(d, hand, seen);
      return;
    }
    if (answer.text.length > MAX_HAND_CHARS) {
      await say(tooLong(answer.text, MAX_HAND_CHARS));
      return;
    }
    await change(d, hand, answer.text);
    const gaps = gapsIn(answer.text);
    const { otherNames } = clientNames({ key: hand.key, conventions, settings, channels: await d.channels() });
    const warnings = [...warningsFor(answer.text, otherNames), ...(answer.warnings || [])];
    await say(
      [
        'Changed. The draft in the channel is up to date.',
        gaps.length && `It still needs ${listed(gaps)}.${dateNote(gaps)}`,
        warnings.length && `:warning: Check before you send: ${escapeMrkdwn(listed(warnings))}.`,
      ]
        .filter(Boolean)
        .join(' '),
    );
  });
}

/**
 * What the replies ask for: a new `text`, something to `say`, or neither.
 * @param {Drafts} d
 * @param {HandDraft} hand
 * @param {{ fresh: any[], earlier: string[] }} replies
 * @returns {Promise<{ text?: string, say?: string, warnings?: string[] }>}
 */
async function workOut(d, hand, { fresh, earlier }) {
  const { nameOf } = d.people;
  for (const m of fresh) {
    for (const [, id] of (m.text || '').matchAll(/<@([A-Z0-9]+)/g)) await d.people.get(id);
  }
  const { was, before } = hand.draft.metadata.event_payload;
  if (UNDO.test(fresh.at(-1).text || '')) {
    const earlierText = was ? unpack(was) : before;
    return earlierText ? { text: earlierText } : { say: "There's no earlier version to go back to." };
  }

  /** @type {string[]} */
  const warnings = [];
  if (fresh.some((m) => m.files?.length)) warnings.push("the file you attached isn't in the draft");
  // "use this:" replaces everything before it. Replies after it are changes to that text.
  const exactAt = fresh.findLastIndex((m) => exactText(m.text, nameOf));
  const exact = exactAt >= 0 ? exactText(fresh[exactAt].text, nameOf) : null;
  if (exact && !exact.text) return { say: 'What should it say? Put the text after "use this:".' };
  if (exact?.untagged) warnings.push('I took out the tags, because nobody gets tagged in a client channel');
  const text = exact ? exact.text : hand.text;
  const rest = fresh.slice(exactAt + 1).filter((m) => m.text?.trim());
  if (!rest.length) return exact ? { text, warnings } : { say: 'I can only work with text. What should change?' };

  const replies = await asLines({ messages: rest, botUserId: d.botUserId, people: d.people });
  const answer = await readReply({ clientName: hand.cfg.name, text, earlier, replies, nameOf, query: d.query });
  if (answer.action === 'question') return { say: answer.question };
  if (answer.action === 'edit') {
    return { text: answer.text, warnings: answer.flag ? [...warnings, answer.flag] : warnings };
  }
  if (exact) return { text, warnings };
  return answer.action === 'approve' ? { say: "I don't send this one: copy the draft and send it to the client." } : {};
}

/** A reply that asked for nothing: remember it, and say nothing. @param {Drafts} d @param {HandDraft} hand @param {string} seen */
async function markSeen({ client, conventions, settings }, { channelId, root }, seen) {
  const { event_type: eventType, event_payload: payload } = root.metadata;
  const isPlain = !(root.blocks || []).some((/** @type {any} */ b) => b.type === 'section');
  await updateTeamPost({
    client,
    conventions,
    settings,
    channelId,
    ts: root.ts,
    text: root.text,
    ...(!isPlain && { blocks: root.blocks }),
    eventType,
    payload: { ...payload, seen },
  });
}

/** The newest reply of each thread the sweep has looked at, so a quiet one is read once. @type {Map<string, string>} */
const looked = new Map();

/**
 * Pick up replies that came in while the bot was down.
 * @param {Drafts} d
 * @param {string} channelId
 * @param {Array<{ ts: string, latestReply: string }>} posts - The bot's notes and drafts in this channel.
 * @returns {Promise<number>} How many could not be looked at.
 */
export async function catchUpOnHandReplies(d, channelId, posts) {
  let failed = 0;
  for (const { ts, latestReply } of posts) {
    const thread = `${channelId}:${ts}`;
    if (!latestReply || looked.get(thread) === latestReply) continue;
    try {
      await answerHandReplies(d, { channelId, rootTs: ts });
      looked.set(thread, latestReply);
    } catch (e) {
      failed++;
      d.logger.error(`Draft ${channelId}/${ts}: ${/** @type {Error} */ (e).message}`);
    }
  }
  return failed;
}
