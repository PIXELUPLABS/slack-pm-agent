import { query } from '@anthropic-ai/claude-agent-sdk';

import { readOnboardingReply } from '../agent/card-edit.js';
import { exactText, readReply } from '../agent/draft-edit.js';
import { createPeople, whoAmI } from '../schedules/draft-pipeline.js';
import { escapeMrkdwn } from './card-builder.js';
import { answerInThread, asLines, inTurn, newReplies, readThread } from './card-replies.js';
import { canEdit, submitForm, suggestKey, welcomeFor } from './onboarding.js';
import { hostOf } from './onboarding-match.js';
import {
  approveLabel,
  assertCardChannel,
  channelNames,
  dismissLabel,
  isCardPlace,
  loadCard,
  onboardingSettings,
  recentCards,
} from './onboarding-record.js';

/**
 * Changing a new client's card by replying in its thread.
 *
 * A reply does what the Edit form does, through the same checks, and never more: it cannot approve, create or invite
 * anything. Only approvers' replies count, as with the form. An email address has to be written in the thread, because
 * someone will be invited with it. The welcome message is changed the way every client draft is: only what they ask
 * for, and "use this:" takes their text as it is.
 */

/** @typedef {import('@slack/web-api').WebClient} WebClient */
/** @typedef {import('../config/index.js').Conventions} Conventions */
/** @typedef {import('./onboarding-record.js').Onboarding} Onboarding */
/** @typedef {import('../agent/card-edit.js').OnboardingChanges} OnboardingChanges */
/** @typedef {import('../schedules/draft-pipeline.js').People} People */

/** What approving does, in the words the model uses. @type {Record<string, Onboarding['just']>} */
const SETUPS = { full: '', channels: 'both', internal: 'internal', client: 'client' };
/** @type {Record<Onboarding['just'], string>} */
const SETUP_TEXT = {
  '': 'it is the full setup',
  both: 'it only makes the channels',
  internal: 'it only makes the team channel',
  client: 'it only makes the client channel',
};

/** @param {string[]} items */
const listed = (items) => items.join(', ').replace(/, ([^,]*)$/, ' and $1');

/** The card in words. @param {Onboarding} r @param {(id: string) => Promise<string>} nameOf */
async function inWords(r, nameOf) {
  const setup = Object.entries(SETUPS).find(([, just]) => just === r.just)?.[0];
  /** @type {Partial<Record<Onboarding['status'], string>>} */
  const state = {
    existing: `a payment from a client we already have (${r.note}). Nothing gets set up unless they say it should be`,
    dismissed: 'put aside as not a new client. Nothing gets set up unless they say it should be',
  };
  const designers = await Promise.all(r.designers.map(async (id) => `${await nameOf(id)} (${id})`));
  return [
    `State: ${state[r.status] || 'waiting for approval'}`,
    `Name: ${r.name || 'missing'}`,
    `Website: ${r.website || 'none'}`,
    `Contact email: ${r.email || 'none'}`,
    `Channel short name: ${r.key || 'missing'}`,
    `Designers: ${designers.join(', ') || 'none picked'}`,
    `Setup: ${setup}`,
    r.title && `${r.paid_at ? 'Paid for' : 'Payment link, not paid yet'}: ${r.title}`,
    r.payer && `Paid by: ${r.payer}`,
    r.note && `Note: ${r.note}`,
    r.welcome && `The welcome message the client gets:\n${r.welcome}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * What changed, for the person who asked.
 * @param {Onboarding} before
 * @param {Onboarding} after
 * @param {(id: string) => Promise<string>} nameOf
 */
async function differences(before, after, nameOf) {
  const designers = await Promise.all(after.designers.map(nameOf));
  return [
    before.name !== after.name && `the name is ${after.name}`,
    before.website !== after.website && (after.website ? `the website is ${after.website}` : 'there is no website'),
    before.email !== after.email && (after.email ? `the contact is ${after.email}` : 'there is no contact email'),
    before.key !== after.key && `the channels are named after \`${after.key}\` (#${channelNames(after.key).internal})`,
    before.designers.join() !== after.designers.join() &&
      (designers.length ? `the designers are ${listed(designers)}` : 'no designers are picked'),
    before.just !== after.just && SETUP_TEXT[after.just],
    after.welcome_own && before.welcome !== after.welcome && 'the welcome message is the new one',
  ].filter((d) => typeof d === 'string');
}

/**
 * Answer what is new in the thread of a new client's card.
 * @param {{ client: WebClient, conventions: Conventions, channelId: string, rootTs: string, logger?: { error: Function }, query?: typeof query }} args
 * @returns {Promise<boolean>} Whether this thread belongs to such a card.
 */
export async function answerOnboardingReplies({
  client,
  conventions,
  channelId,
  rootTs,
  logger = console,
  query: queryFn = query,
}) {
  const settings = onboardingSettings(conventions);
  if (!settings.enabled || !(await isCardPlace({ client, settings, channelId }))) return false;
  const { teamId, botUserId } = await whoAmI(client);

  return inTurn(`${channelId}:${rootTs}`, async () => {
    const card = await loadCard({ client, channelId, ts: rootTs, botUserId });
    if (!card) return false;
    const { record } = card;
    if (!canEdit(record) || record.test !== settings.dryRun) return true;
    const messages = await readThread({ client, channelId, rootTs });
    const allowed = (/** @type {string} */ id) => settings.approvers.includes(id);
    const { fresh, earlier, seen } = newReplies({ messages, rootTs, botUserId, allowed });
    if (!fresh.length) return true;

    await assertCardChannel({ client, conventions, channelId });
    const say = (/** @type {string} */ text) => answerInThread({ client, channelId, rootTs, text, seen });
    const people = createPeople({ client, conventions, teamId, botUserId });
    const nameOf = async (/** @type {string} */ id) => (await people.get(id)).first || id;
    try {
      const replies = await asLines({ messages: fresh, botUserId, people });
      if (!replies.length) {
        await say('I can only read text here. What should change?');
        return true;
      }
      const last = fresh[fresh.length - 1];
      for (const [, id] of (last.text || '').matchAll(/<@([A-Z0-9]+)/g)) await people.get(id);
      const exact = exactText(last.text, people.nameOf);
      if (exact && record.just) {
        await say('This card only makes channels, so there is no welcome message to change.');
        return true;
      }
      /** @type {import('../agent/card-edit.js').OnboardingAnswer} */
      const answer = exact
        ? { action: 'edit', changes: {} }
        : await readOnboardingReply({
            card: await inWords(record, nameOf),
            roster: await rosterFor({ conventions, people }),
            earlier: await asLines({ messages: earlier, botUserId, people }),
            replies,
            query: queryFn,
          });
      if (answer.action === 'none') return true;
      if (answer.action === 'approve') {
        await say(`I only start from the button. Tap *${approveLabel(record)}* on the card and I’ll do it.`);
        return true;
      }
      if (answer.action === 'dismiss') {
        await say(
          record.status === 'waiting'
            ? `Tap *${dismissLabel(record)}* on the card to put it aside.`
            : 'Then nothing changes.',
        );
        return true;
      }
      if (answer.action === 'question') {
        await say(escapeMrkdwn(answer.question));
        return true;
      }

      const said = [...earlier, ...fresh].map((m) => m.text || '').join('\n');
      const { typed, question } = await apply({ record, changes: answer.changes, said, people });
      if (question) {
        await say(question);
        return true;
      }
      let flag = '';
      if (exact) typed.welcome = exact.text;
      else if (answer.changes.welcome && !typed.just) {
        // With the other changes already in it, so that a new name is in there too.
        const { welcome } = await welcomeFor({ client, conventions, before: record, after: { ...record, ...typed } });
        const edit = await readReply({
          clientName: typed.name || 'not known yet',
          text: welcome,
          earlier: await asLines({ messages: [...earlier, ...fresh], botUserId, people }),
          replies: [answer.changes.welcome],
          nameOf: people.nameOf,
          query: queryFn,
        });
        if (edit.action !== 'edit') {
          await say(edit.action === 'question' ? edit.question : 'What should be different in the welcome message?');
          return true;
        }
        typed.welcome = edit.text;
        flag = edit.flag;
      }
      const result = await submitForm({
        client,
        conventions,
        userId: last.user,
        typed,
        channelId,
        ts: rootTs,
        rev: record.rev,
      });
      if ('problems' in result) {
        await say(`I didn’t change the card. ${[...new Set(Object.values(result.problems))].join(' ')}`);
        return true;
      }
      const changed = await differences(record, result.card.record, nameOf);
      if (!changed.length && record.status === 'waiting') {
        await say('The card already says that. What should be different?');
        return true;
      }
      const what = changed.length
        ? `I changed the card: ${escapeMrkdwn(listed(changed))}.`
        : 'OK, it’s up for approval.';
      const watch = flag ? ` Is the client meant to read this? ${escapeMrkdwn(flag)}.` : '';
      await say(`${what}${watch} Check it, then tap *${approveLabel(result.card.record)}*.`);
    } catch (e) {
      logger.error(`New client card ${rootTs}: could not work out a reply: ${/** @type {Error} */ (e).message}`);
      await say('I couldn’t work that one out. Say it another way, or tap *Edit* on the card.');
    }
    return true;
  });
}

/** Everyone the model may pick as a designer. @param {{ conventions: Conventions, people: People }} args */
async function rosterFor({ conventions, people }) {
  const leads = Object.values(conventions.silence_alerts?.clients || {}).map((c) => c.lead_designer);
  const ids = [...new Set([...Object.keys(conventions.users), ...leads])];
  return (await Promise.all(ids.map(async (id) => `${id} = ${(await people.get(id)).name || 'name unknown'}`))).join(
    '\n',
  );
}

/**
 * The form as it would be filled in after these changes, or what still has to be asked.
 * @param {{ record: Onboarding, changes: OnboardingChanges, said: string, people: People }} args - `said`: everything written in the thread.
 * @returns {Promise<{ typed: import('./onboarding.js').Typed, question: string }>}
 */
async function apply({ record, changes, said, people }) {
  const { name, website, email, key, designers, just } = record;
  /** @type {import('./onboarding.js').Typed} */
  const typed = { name, website, email, key, designers, just };
  let question = '';
  if (changes.name) {
    typed.name = changes.name;
    // The channels follow the name, unless someone picked theirs.
    if (!key || key === suggestKey(name)) typed.key = suggestKey(changes.name);
  }
  if (changes.channel)
    typed.key = changes.channel
      .toLowerCase()
      .replace(/^#/, '')
      .replace(/-(?:pixelup|internal)$/, '');
  if (changes.website !== undefined) typed.website = hostOf(changes.website) || changes.website;
  if (changes.email !== undefined) {
    typed.email = changes.email.toLowerCase();
    if (typed.email && typed.email !== email && !said.toLowerCase().includes(typed.email)) {
      question = 'Which email address? Write it out in full, because that’s who gets the invite.';
    }
  }
  if (changes.setup !== undefined && changes.setup in SETUPS) typed.just = SETUPS[changes.setup];
  if (changes.designers) {
    typed.designers = [...new Set(changes.designers)];
    for (const id of typed.designers) {
      if (!/^[UW][A-Z0-9]+$/.test(id) || !(await people.get(id)).name) {
        question = 'I couldn’t find one of those designers. Tag them with @ and I’ll add them.';
      }
    }
  }
  return { typed, question };
}

/**
 * Answer replies that came in while the bot was down.
 * @param {{ client: WebClient, conventions: Conventions, logger?: { error: Function }, query?: typeof query }} args
 */
export async function catchUpOnReplies({ client, conventions, logger = console, query: queryFn = query }) {
  const settings = onboardingSettings(conventions);
  if (!settings.enabled) return;
  for (const { channelId, ts: rootTs, record } of await recentCards({ client, settings })) {
    if (record.status !== 'waiting') continue;
    try {
      await answerOnboardingReplies({ client, conventions, channelId, rootTs, logger, query: queryFn });
    } catch (e) {
      logger.error(`New client card ${rootTs}: ${/** @type {Error} */ (e).message}`);
    }
  }
}
