/**
 * Replies in the thread of a card that waits for approval: which ones are new, and answering them.
 *
 * What a reply does to a card is in `onboarding-thread.js` (new clients), `dashboard-thread.js` (dashboards) and
 * `hand-sent.js` (Tuesday and Friday updates, silence drafts). Drafts with an Approve button have their own version of
 * this in `draft-thread.js`.
 */

/** On each answer of the bot in a card's thread: the last reply it had read by then. */
export const CARD_REPLY_EVENT = 'card_reply';
/** How much of a long thread the model gets to see. */
const MAX_EARLIER = 12;

/** @typedef {import('@slack/web-api').WebClient} WebClient */

/** The last piece of work per thread. @type {Map<string, Promise<any>>} */
const turns = new Map();

/**
 * One at a time per thread, so two quick replies never change the same version of a card.
 * @template T
 * @param {string} thread
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
export function inTurn(thread, work) {
  const turn = (turns.get(thread) || Promise.resolve()).then(work, work);
  const settled = turn.catch(() => {});
  turns.set(thread, settled);
  settled.then(() => {
    if (turns.get(thread) === settled) turns.delete(thread);
  });
  return turn;
}

/**
 * A thread with its hidden metadata, oldest first, the card itself included.
 * @param {{ client: WebClient, channelId: string, rootTs: string }} args
 * @returns {Promise<any[]>}
 */
export async function readThread({ client, channelId, rootTs }) {
  /** @type {any[]} */
  const messages = [];
  /** @type {string | undefined} */
  let cursor;
  do {
    const res = await client.conversations.replies({
      channel: channelId,
      ts: rootTs,
      limit: 200,
      include_all_metadata: true,
      ...(cursor && { cursor }),
    });
    messages.push(...(res.messages || []));
    cursor = res.has_more ? res.response_metadata?.next_cursor || undefined : undefined;
  } while (cursor);
  return messages;
}

/**
 * What people wrote since the bot last answered, and what came before it.
 * @param {{ messages: any[], rootTs: string, botUserId: string, allowed: (userId: string) => boolean, since?: number }} args - `since`: replies up to here were read, whatever the thread says.
 * @returns {{ fresh: any[], earlier: any[], seen: string }} `fresh`: only from people who may change the card.
 */
export function newReplies({ messages, rootTs, botUserId, allowed, since = 0 }) {
  const replies = messages.filter((m) => m.ts !== rootTs);
  const read = replies
    .filter((m) => m.user === botUserId && m.metadata?.event_type === CARD_REPLY_EVENT)
    .map((m) => Number(m.metadata.event_payload?.seen) || 0);
  const lastRead = Math.max(since, ...read);
  const fresh = replies.filter(
    (m) =>
      m.user !== botUserId &&
      allowed(m.user) &&
      (!m.subtype || ['file_share', 'thread_broadcast'].includes(m.subtype)) &&
      Number(m.ts) > lastRead,
  );
  const first = fresh[0]?.ts || '';
  const earlier = replies.filter((m) => m.text && Number(m.ts) < Number(first)).slice(-MAX_EARLIER);
  return { fresh, earlier, seen: fresh.at(-1)?.ts || '' };
}

/**
 * Replies as the model reads them: "Daksh: use the other email". The bot's own are marked as ours.
 * @param {{ messages: any[], botUserId: string, people: import('../schedules/draft-pipeline.js').People }} args
 * @returns {Promise<string[]>}
 */
export async function asLines({ messages, botUserId, people }) {
  /** @type {string[]} */
  const lines = [];
  for (const m of messages) {
    if (!m.text?.trim()) continue;
    const name = m.user === botUserId ? 'You' : (await people.get(m.user)).name || 'Someone';
    lines.push(`${name}: ${m.text}`);
  }
  return lines;
}

/** @param {string} seen */
export const readUpTo = (seen) => ({ event_type: CARD_REPLY_EVENT, event_payload: { seen } });

/**
 * Answer in a card's thread. The caller has checked that the channel is ours.
 * @param {{ client: WebClient, channelId: string, rootTs: string, text: string, seen: string }} args
 */
export async function answerInThread({ client, channelId, rootTs, text, seen }) {
  await client.chat.postMessage({
    channel: channelId,
    thread_ts: rootTs,
    text,
    link_names: false,
    unfurl_links: false,
    unfurl_media: false,
    metadata: readUpTo(seen),
  });
}
