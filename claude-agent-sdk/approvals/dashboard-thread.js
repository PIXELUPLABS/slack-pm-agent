import { query } from '@anthropic-ai/claude-agent-sdk';

import { readDashboardReply } from '../agent/card-edit.js';
import { getDashboardView } from '../integrations/dashboard.js';
import {
  assertTeamChannel,
  changeRules,
  checkChanges,
  dashboardCardText,
  describeDashboard,
  drawDashboardCard,
  readSummary,
} from '../schedules/dashboard-sync.js';
import { createPeople, whoAmI } from '../schedules/draft-pipeline.js';
import { escapeMrkdwn } from './card-builder.js';
import { answerInThread, asLines, inTurn, newReplies, readThread, readUpTo } from './card-replies.js';
import { canChange, postNewVersion } from './proposal-versions.js';
import { proposalStore } from './store.js';

/**
 * Changing a dashboard card, or a client channel summary, by replying in its thread.
 *
 * The changed card is a new version in the thread. Changes nobody mentioned are copied over by code, and everything
 * goes through the same checks as in the daily sync. Only a lead can approve it, as before.
 */

/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('../config/index.js').Conventions} Conventions */

/** @param {string[]} dropped - "add_link: why". */
const reasons = (dropped) => escapeMrkdwn(dropped.map((d) => d.replace(/^\w+: /, '')).join('; '));

/** Whether two lists would do the same to the dashboard. @param {any[]} a @param {any[]} b */
const sameChanges = (a, b) =>
  JSON.stringify(a.map((c) => [c.action, c.fields])) === JSON.stringify(b.map((c) => [c.action, c.fields]));

/** The card as the model reads it, changes numbered. @param {any} payload */
function inWords({ summary, changes }) {
  const listed = changes.map(
    (/** @type {import('../schedules/dashboard-sync.js').SyncChange} */ c, /** @type {number} */ i) =>
      `${i + 1}. ${JSON.stringify({ action: c.action, ...c.fields, reason: c.reason })}`,
  );
  return `Summary:\n${summary || '(none)'}\n\nProposed changes:\n${listed.join('\n') || '(none)'}`;
}

/**
 * Answer what is new in the thread of a dashboard card.
 * @param {{ client: WebClient, conventions: Conventions, channelId: string, rootTs: string, logger?: { error: Function }, query?: typeof query, getView?: typeof getDashboardView }} args
 * @returns {Promise<boolean>} Whether a dashboard card is waiting in this thread.
 */
export async function answerDashboardReplies({
  client,
  conventions,
  channelId,
  rootTs,
  logger = console,
  query: queryFn = query,
  getView = getDashboardView,
}) {
  const waiting = () => proposalStore.waitingIn(channelId, rootTs).find((p) => p.type === 'dashboard_sync');
  if (!waiting()) return false;
  const { teamId, botUserId } = await whoAmI(client);

  return inTurn(`${channelId}:${rootTs}`, async () => {
    // Read here, because the reply before this one may have changed the card.
    const card = waiting();
    if (!card) return true;
    const { payload } = card;
    const messages = await readThread({ client, channelId, rootTs });
    const allowed = (/** @type {string} */ id) => canChange(card, id, conventions);
    const { fresh, earlier, seen } = newReplies({ messages, rootTs, botUserId, allowed });
    if (!fresh.length) return true;

    const post = { id: payload.postChannelId, name: payload.postChannelName };
    await assertTeamChannel({ client, conventions, post, readChannelId: payload.channelId });
    const say = (/** @type {string} */ text) => answerInThread({ client, channelId, rootTs, text, seen });
    const people = createPeople({ client, conventions, teamId, botUserId });
    try {
      const replies = await asLines({ messages: fresh, botUserId, people });
      if (!replies.length) {
        await say('I can only read text here. What should change?');
        return true;
      }
      const view = await getView(payload.slug);
      const answer = await readDashboardReply({
        dashboard: describeDashboard(view),
        activity: await people.named(payload.activity),
        card: inWords(payload),
        earlier: await asLines({ messages: earlier, botUserId, people }),
        replies,
        changeRules: changeRules(conventions.agency.voice),
        query: queryFn,
      });
      if (answer.action === 'none') return true;
      if (answer.action === 'approve') {
        if (payload.changes.length)
          await say('I only start from the button. A lead can tap *Approve* on the latest card.');
        return true;
      }
      if (answer.action === 'question') {
        await say(escapeMrkdwn(answer.question));
        return true;
      }

      const who = (await people.get(fresh[fresh.length - 1].user)).first || 'The team';
      const kept = payload.changes.filter((/** @type {any} */ _, /** @type {number} */ i) =>
        answer.keep.includes(i + 1),
      );
      const proposed = [
        ...kept.map((/** @type {any} */ c) => ({ action: c.action, ...c.fields, reason: c.reason })),
        ...answer.changes.map((c) => ({ ...c, reason: c?.reason || `${who} asked for it in this thread` })),
      ];
      // A link may also come from the thread. Slack writes "&" as "&amp;" there.
      const said = [...earlier, ...fresh].map((m) => m.text || '').join('\n');
      const evidence = [payload.activity, said, said.replace(/&amp;/g, '&')].join('\n');
      const { changes, dropped } = checkChanges({ changes: proposed }, view, evidence);
      const summary = readSummary({ summary: answer.summary }) || payload.summary;

      if (summary === payload.summary && sameChanges(changes, payload.changes)) {
        await say(
          dropped.length
            ? `I can’t make that change: ${reasons(dropped)}.`
            : 'I couldn’t tell what to change. Which one, and to what?',
        );
        return true;
      }
      const next = { ...payload, summary, changes, dropped };
      const posted = await postNewVersion({
        client,
        old: card,
        payload: next,
        text: dashboardCardText(next),
        draw: drawDashboardCard,
        metadata: readUpTo(seen),
      });
      if (!posted) await say('Someone approved or rejected that card while I was changing it, so I left it as it was.');
      else if (dropped.length) await say(`I left something out: ${reasons(dropped)}.`);
    } catch (e) {
      logger.error(
        `Dashboard card for ${payload.slug}: could not work out a reply: ${/** @type {Error} */ (e).message}`,
      );
      await say('I couldn’t work that one out. Say it another way, or make the change on the dashboard itself.');
    }
    return true;
  });
}
