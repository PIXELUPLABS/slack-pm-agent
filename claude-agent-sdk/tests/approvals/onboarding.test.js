import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

import { findSent, sendWelcome } from '../../approvals/client-send.js';
import {
  addPayment,
  approveOnboarding,
  askForChannels,
  dismissOnboarding,
  LOCK_REACTION,
  onboardedProjects,
  submitForm,
  surroundings,
  welcomeFor,
} from '../../approvals/onboarding.js';
import {
  fieldProblems,
  loadCard,
  newRecord,
  onboardingSettings,
  postCard,
  saveCard,
} from '../../approvals/onboarding-record.js';
import { welcomeAfter, welcomeMessage } from '../../approvals/onboarding-welcome.js';
import { resetResolverCache } from '../../config/resolver.js';
import { listChannels } from '../../schedules/draft-pipeline.js';
import {
  BOT,
  CONTACT,
  conventionsOf,
  DESIGNER,
  fakeSlack,
  ist,
  setWelcomeLinks,
  slackError,
  TEAM,
  TEST_CHANNEL,
} from '../fixtures/fake-slack.js';

const LEAD = 'U0LEADLEAD';
const OPS = 'U0OPSOPS01';
const SALES = 'C0SALESTEAM';
const NOW = ist('2027-01-05 12:00');
const quiet = { info: () => {}, error: () => {} };
/** Lee's direct message with the bot, where cards go when `cards_to` is Lee. */
const DM = `D0${LEAD}`;

/** @param {Record<string, any>} [over] @returns {any} */
const conv = (over = {}) => ({
  ...conventionsOf(),
  meeting_transcripts: { internal_email_domains: ['ours.example'] },
  onboarding: {
    enabled: true,
    dry_run: false,
    channel: SALES,
    approvers: [LEAD],
    team: [LEAD, OPS],
    welcome_sender: LEAD,
    dashboard_owner: OPS,
    payments_since: '2027-01-01',
    ...over,
  },
});

function workspace() {
  const slack = fakeSlack({ [SALES]: [] });
  slack.clock.now = NOW;
  slack.channels.push({ id: SALES, name: 'sales', is_member: true });
  slack.users[LEAD] = { id: LEAD, team_id: TEAM, profile: { real_name: 'Lee Lead' } };
  slack.users[OPS] = { id: OPS, team_id: TEAM, profile: { real_name: 'Olu Ops' } };
  return slack;
}

/** @param {ReturnType<typeof workspace>} slack @param {any} [fields] @param {any} [conventions] */
async function cardFor(slack, fields = {}, conventions = conv()) {
  const record = newRecord({
    name: 'Zeta',
    website: 'zeta.example',
    email: 'jo@zeta.example',
    key: 'zeta',
    designers: [DESIGNER],
    paid_at: NOW,
    title: 'Brand sprint',
    test: conventions.onboarding.dry_run !== false,
    ...fields,
  });
  Object.assign(
    record,
    surroundings({ conventions, channels: await listChannels(slack.client), record }),
    await welcomeFor({ client: slack.client, conventions, before: record, after: record }),
    fields.note && { note: fields.note },
  );
  return postCard({ client: slack.client, conventions, record });
}

/** @param {ReturnType<typeof workspace>} slack @param {any} card @param {any} [over] */
const approve = async (slack, card, over = {}) => {
  const now = await loadCard({ client: slack.client, channelId: card.channelId, ts: card.ts, botUserId: BOT });
  return approveOnboarding({
    client: slack.client,
    sender: slack.client,
    conventions: conv(),
    channelId: card.channelId,
    ts: card.ts,
    rev: /** @type {any} */ (now).record.rev,
    userId: LEAD,
    logger: quiet,
    now: () => slack.clock.now,
    ...over,
  });
};

/** @param {ReturnType<typeof workspace>} slack @param {any} card */
const recordNow = async (slack, card) =>
  /** @type {any} */ (await loadCard({ client: slack.client, channelId: card.channelId, ts: card.ts, botUserId: BOT }))
    .record;

/** @param {any} fn */
const callsOf = (fn) => fn.mock.calls.map((/** @type {any} */ c) => c.arguments[0]);
/** @param {ReturnType<typeof workspace>} slack @param {any} card */
const shown = (slack, card) =>
  JSON.stringify(slack.store[card.channelId].find((/** @type {any} */ m) => m.ts === card.ts).blocks);

beforeEach(() => {
  resetResolverCache();
  setWelcomeLinks();
});

describe('approving a new client', () => {
  it('creates both channels, adds the team, sends the welcome on the card, then invites the client', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    /** @type {string[]} */
    const order = [];
    const { chat, conversations } = slack.client;
    const [post, share] = [chat.postMessage, conversations.inviteShared];
    chat.postMessage = mock.fn(async (/** @type {any} */ a) => {
      if (a.channel === 'C0NEWZETAPIXELUP') order.push('welcome');
      return post(a);
    });
    conversations.inviteShared = mock.fn(async (/** @type {any} */ a) => {
      order.push('invite');
      return share(a);
    });
    assert.strictEqual(await approve(slack, card), '');

    const { create, invite, inviteShared } = slack.client.conversations;
    assert.deepStrictEqual(callsOf(create), [
      { name: 'zeta-internal', is_private: false },
      { name: 'zeta-pixelup', is_private: true },
    ]);
    const invited = callsOf(invite);
    assert.strictEqual(invited.length, 6);
    assert.deepStrictEqual([...new Set(invited.map((/** @type {any} */ i) => i.users))], [LEAD, OPS, DESIGNER]);
    assert.deepStrictEqual(callsOf(inviteShared), [
      { channel: 'C0NEWZETAPIXELUP', emails: ['jo@zeta.example'], external_limited: false },
    ]);

    const r = await recordNow(slack, card);
    assert.strictEqual(r.status, 'done');
    assert.deepStrictEqual(r.steps, {
      internal: 'C0NEWZETAINTERNAL',
      client: 'C0NEWZETAPIXELUP',
      team: true,
      invite: 'sent',
      dashboard: 'by_hand',
      intro: true,
      welcome: 'sent',
    });
    const inside = slack.store.C0NEWZETAINTERNAL;
    assert.strictEqual(inside.length, 1);
    assert.match(inside[0].text, new RegExp(`<@${OPS}> please make the dashboard, with \`zeta\``));
    assert.match(inside[0].text, /with the welcome message in it/);
    assert.deepStrictEqual(order, ['welcome', 'invite'], 'it is there when they join');
    const theirs = slack.store.C0NEWZETAPIXELUP;
    assert.deepStrictEqual(
      theirs.map((/** @type {any} */ m) => m.text),
      [card.record.welcome],
      'word for word what was on the card, and nothing else',
    );
    assert.match(theirs[0].text, /^Welcome to our slack![\s\S]*feel free to tag Lee and drop/);
    assert.ok(!JSON.stringify(theirs[0].metadata).includes(card.ts), 'the client’s side can read this');
  });

  it('sends the text as the approver changed it', async () => {
    const slack = workspace();
    const card = await cardFor(slack, { welcome: 'Hi Zeta!\n*See you Monday*', welcome_own: true });
    await approve(slack, card);
    assert.strictEqual(slack.store.C0NEWZETAPIXELUP[0].text, 'Hi Zeta!\n*See you Monday*');
  });

  it('sends the welcome once, whatever Slack says and however often it is tried', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    const { inviteShared } = slack.client.conversations;
    // Posted, but the answer got lost.
    const lost = mock.fn(async (/** @type {any} */ a) => {
      await slack.client.chat.postMessage(a);
      throw new Error('socket hang up');
    });
    await approve(slack, card, { sender: { chat: { postMessage: lost }, conversations: { inviteShared } } });
    assert.strictEqual((await recordNow(slack, card)).steps.welcome, 'sent');
    assert.strictEqual(slack.store.C0NEWZETAPIXELUP.length, 1);

    // The card forgot, because a restart came before it was saved.
    const now = /** @type {any} */ (
      await loadCard({ client: slack.client, channelId: SALES, ts: card.ts, botUserId: BOT })
    );
    const steps = { ...now.record.steps, welcome: 'sending' };
    await saveCard({ client: slack.client, conventions: conv(), card: now, patch: { status: 'partly', steps } });
    await approve(slack, card);
    assert.strictEqual((await recordNow(slack, card)).steps.welcome, 'sent');
    assert.strictEqual(slack.store.C0NEWZETAPIXELUP.length, 1);
  });

  it('says when the welcome didn’t go out, still does the rest, and Try again sends it', async () => {
    for (const [error, said] of /** @type {const} */ ([
      [new Error('timeout'), /Slack didn’t confirm it/],
      [slackError('restricted_action'), /workspace’s settings/],
    ])) {
      const slack = workspace();
      const card = await cardFor(slack);
      const { inviteShared } = slack.client.conversations;
      const postMessage = mock.fn(async () => {
        throw error;
      });
      await approve(slack, card, { sender: { chat: { postMessage }, conversations: { inviteShared } } });
      const r = await recordNow(slack, card);
      assert.strictEqual(r.status, 'partly');
      assert.match(r.problems.join(' '), said);
      assert.match(slack.store.C0NEWZETAINTERNAL[0].text, /The welcome message isn’t in/);
      assert.strictEqual(postMessage.mock.callCount(), 1);
      await approve(slack, card);
      assert.strictEqual((await recordNow(slack, card)).status, 'done');
      assert.strictEqual(slack.store.C0NEWZETAPIXELUP.length, 1);
    }
  });

  it('can’t be approved while the welcome has a gap or no text', async () => {
    delete process.env.WELCOME_KICKOFF_URL;
    const slack = workspace();
    const card = await cardFor(slack);
    assert.ok(!shown(slack, card).includes('onboarding_approve'));
    assert.match(await approve(slack, card), /isn’t complete yet: \[add the kickoff call link\]/);
    const bare = await cardFor(slack, { key: 'yotta', name: 'Yotta' });
    await saveCard({ client: slack.client, conventions: conv(), card: bare, patch: { welcome: '' } });
    assert.match(await approve(slack, bare), /welcome message is missing/);
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 0);
  });

  it('refuses everyone who is not an approver, and any version the person did not see', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    assert.match(await approve(slack, card, { userId: OPS }), /Only an approver/);
    assert.match(await approve(slack, card, { rev: 99 }), /changed since you opened it/);
    assert.match(await approve(slack, card, { conventions: conv({ enabled: false }) }), /switched off/);
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 0);
  });

  it('does nothing for a card the bot did not post', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    slack.store[SALES][0].user = LEAD;
    const answer = await approveOnboarding({
      client: slack.client,
      conventions: conv(),
      channelId: SALES,
      ts: card.ts,
      rev: 1,
      userId: LEAD,
      logger: quiet,
    });
    assert.match(answer, /can’t find that card/);
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 0);
  });

  it('runs once when two people tap at the same moment, and once more taps do nothing', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    const answers = await Promise.all([approve(slack, card), approve(slack, card)]);
    assert.ok(answers.includes(''));
    assert.ok(answers.some((a) => /already being set up/.test(a)));
    assert.match(await approve(slack, card), /closed/);
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 2);
    assert.strictEqual(slack.client.conversations.inviteShared.mock.callCount(), 1);
  });

  it('leaves another run alone until it is ten minutes old, then takes over', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    await saveCard({
      client: slack.client,
      conventions: conv(),
      card,
      patch: { status: 'running', running_since: NOW, approved_at: NOW },
    });
    await slack.client.reactions.add({ channel: SALES, timestamp: card.ts, name: LOCK_REACTION });
    assert.match(await approve(slack, card), /already being set up/);
    slack.clock.now = NOW + 11 * 60_000;
    assert.strictEqual(await approve(slack, card), '');
    assert.strictEqual((await recordNow(slack, card)).status, 'done');
    assert.deepStrictEqual(slack.store[SALES][0].reactions, [], 'the lock is off again');
  });

  it('says what failed, and Try again only does the rest', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    const { create } = slack.client.conversations;
    const real = create.mock.calls.length;
    assert.strictEqual(real, 0);
    const works = slack.client.conversations.create;
    slack.client.conversations.create = mock.fn(async (/** @type {any} */ a) => {
      if (a.is_private) throw slackError('restricted_action');
      return works(a);
    });
    await approve(slack, card);
    let r = await recordNow(slack, card);
    assert.strictEqual(r.status, 'partly');
    assert.match(r.problems.join(' '), /#zeta-pixelup: the workspace’s settings don’t let the bot do this/);
    assert.strictEqual(slack.client.conversations.inviteShared.mock.callCount(), 0);
    assert.deepStrictEqual(slack.store.C0NEWZETAINTERNAL, [], 'nothing is said before there is a client channel');

    slack.client.conversations.create = works;
    await approve(slack, card);
    r = await recordNow(slack, card);
    assert.strictEqual(r.status, 'done');
    assert.deepStrictEqual(
      callsOf(works).map((/** @type {any} */ c) => c.name),
      ['zeta-internal', 'zeta-pixelup'],
    );
    assert.strictEqual(slack.store.C0NEWZETAINTERNAL.length, 1);
    assert.strictEqual(slack.store.C0NEWZETAPIXELUP.length, 1);
  });

  it('does not send a second invite by itself when Slack never confirmed the first', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    const send = mock.fn(async () => {
      throw new Error('socket hang up');
    });
    const sender = { chat: slack.client.chat, conversations: { inviteShared: send } };
    await approve(slack, card, { sender });
    const r = await recordNow(slack, card);
    assert.strictEqual(r.steps.invite, 'unsure');
    assert.strictEqual(r.status, 'partly');
    assert.match(r.problems.join(' '), /didn’t confirm/);
    assert.strictEqual(send.mock.callCount(), 1);
    await approve(slack, card);
    assert.strictEqual((await recordNow(slack, card)).steps.invite, 'sent');
  });

  it('asks a person first when a restart cut the invite off', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    await approve(slack, card, {
      sender: {
        chat: slack.client.chat,
        conversations: {
          inviteShared: async () => {
            throw new Error('x');
          },
        },
      },
    });
    const now = await loadCard({ client: slack.client, channelId: SALES, ts: card.ts, botUserId: BOT });
    const steps = { .../** @type {any} */ (now).record.steps, invite: 'sending' };
    await saveCard({ client: slack.client, conventions: conv(), card: /** @type {any} */ (now), patch: { steps } });
    await approve(slack, card);
    assert.strictEqual(slack.client.conversations.inviteShared.mock.callCount(), 0);
    assert.strictEqual((await recordNow(slack, card)).steps.invite, 'unsure');
  });

  it('invites no client while nobody from the team is in the channel', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    slack.client.conversations.invite = mock.fn(async () => {
      throw slackError('cant_invite');
    });
    await approve(slack, card);
    const r = await recordNow(slack, card);
    assert.strictEqual(slack.client.conversations.inviteShared.mock.callCount(), 0);
    assert.match(r.problems.join(' '), /I held the invite/);
  });

  it('goes back to the card when a channel with the name turned up after it was shown', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    slack.channels.push({
      id: 'C0SOMEONES',
      name: 'zeta-pixelup',
      is_member: true,
      creator: LEAD,
      created: NOW / 1000,
    });
    assert.match(await approve(slack, card), /#zeta-pixelup now exists/);
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 0);
    assert.strictEqual(slack.client.conversations.inviteShared.mock.callCount(), 0);
    const r = await recordNow(slack, card);
    assert.strictEqual(r.found_client, 'C0SOMEONES');
    assert.match(shown(slack, card), /already exists/);
    assert.match(r.welcome, /^Welcome to our slack!/);
    // Seen and approved again: now it is used.
    slack.store.C0SOMEONES = [];
    await approve(slack, card);
    assert.strictEqual((await recordNow(slack, card)).steps.client, 'C0SOMEONES');
  });

  it('will not use an existing channel it is not in', async () => {
    const slack = workspace();
    slack.channels.push({ id: 'C0PRIVATEX', name: 'zeta-internal', is_member: false });
    const card = await cardFor(slack);
    await approve(slack, card);
    const r = await recordNow(slack, card);
    assert.strictEqual(r.steps.internal, undefined);
    assert.match(r.problems.join(' '), /Invite me, then try again/);
  });

  it('creates and sends nothing in a test run, and says what it would have done', async () => {
    const slack = workspace();
    const conventions = conv({ dry_run: true });
    const card = await cardFor(slack, {}, conventions);
    assert.strictEqual(card.channelId, TEST_CHANNEL);
    assert.match(shown(slack, card), /test run\. Approving shows/);
    assert.ok(!shown(slack, card).includes('Approving makes'));
    assert.strictEqual(await approve(slack, card, { conventions }), '');
    const { create, invite, inviteShared } = slack.client.conversations;
    for (const fn of [create, invite, inviteShared]) assert.strictEqual(fn.mock.callCount(), 0);
    assert.match(shown(slack, card), /Nothing was created[\s\S]*Posted the welcome message in #zeta-pixelup/);
    assert.strictEqual(slack.store[TEST_CHANNEL].length, 1);
  });

  it('never turns a test card into a real one', async () => {
    const slack = workspace();
    const card = await cardFor(slack, {}, conv({ dry_run: true }));
    assert.match(await approve(slack, card), /test run was switched/);
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 0);
  });

  it('has the dashboard made when that is on, and asks a person when the dashboard can’t', async () => {
    for (const [answer, expected] of /** @type {const} */ ([
      [true, 'made'],
      [false, 'by_hand'],
    ])) {
      const slack = workspace();
      const card = await cardFor(slack);
      const makeDashboard = mock.fn(async () => answer);
      await approve(slack, card, { conventions: conv({ create_dashboard: true }), makeDashboard });
      assert.strictEqual(makeDashboard.mock.callCount(), 1);
      assert.strictEqual((await recordNow(slack, card)).steps.dashboard, expected);
    }
  });
});

describe('the card', () => {
  it('names the team without pinging them, warns about what is missing, and never shows an amount', async () => {
    const slack = workspace();
    const card = await cardFor(slack, { designers: [], email: '' });
    const blocks = shown(slack, card);
    assert.match(blocks, /Lee and Olu/);
    assert.ok(!blocks.includes(`<@${OPS}>`));
    assert.match(blocks, /No designers picked yet/);
    assert.match(blocks, /nobody from the client would be invited/);
    assert.match(blocks, /onboarding_approve/);
  });

  it('has no Approve button until there is a name', async () => {
    const slack = workspace();
    const card = await cardFor(slack, { name: '', key: '' });
    assert.ok(!shown(slack, card).includes('onboarding_approve'));
    assert.match(await approve(slack, card), /Add the client’s name/);
  });

  it('is only posted in a channel of our own', async () => {
    const slack = workspace();
    slack.channels.find((c) => c.id === SALES).is_ext_shared = true;
    await assert.rejects(cardFor(slack), /people outside Pixelup can read it/);
    assert.strictEqual(slack.store[SALES].length, 0);
  });

  it('warns when the client looks like one we have', async () => {
    const slack = workspace();
    const card = await cardFor(slack, { name: 'Acme', key: 'acme' });
    assert.match(shown(slack, card), /This looks like Acme/);
    assert.match(shown(slack, card), /already exist/);
  });

  it('shows the whole welcome message, however long, and what approving does', async () => {
    const slack = workspace();
    const long = Array.from({ length: 60 }, (_, i) => `Line ${i}: ${'x'.repeat(50)}`).join('\n');
    const card = await cardFor(slack, { welcome: long, welcome_own: true });
    const { blocks } = slack.store[SALES][0];
    const texts = blocks.map((/** @type {any} */ b) => b.text?.text || '');
    assert.ok(texts.every((/** @type {string} */ t) => t.length <= 3000));
    assert.ok(texts.join('\n').includes(long));
    assert.match(shown(slack, card), /as the client gets it in #zeta-pixelup/);
    assert.match(shown(slack, card), /posts the welcome message above and sends a Slack Connect invite to \*jo@zeta/);
  });

  it('says a link was made and isn’t paid, and that the name is a guess', async () => {
    const slack = workspace();
    const card = await cardFor(slack, { paid_at: 0, link_at: NOW, links: ['s1'], guessed: true });
    assert.match(
      shown(slack, card),
      /The payment link “Brand sprint” was created on Contra, 5 Jan\. It isn’t paid yet/,
    );
    assert.match(shown(slack, card), /took the name from the link’s title/);
  });

  it('goes to one person as a direct message, and everything works from there', async () => {
    const slack = workspace();
    const conventions = conv({ cards_to: LEAD });
    const card = await cardFor(slack, {}, conventions);
    assert.strictEqual(card.channelId, DM);
    assert.strictEqual(slack.store[SALES].length, 0);
    assert.ok(!shown(slack, card).includes(`<@${LEAD}>`), 'they are the only one there');
    const args = { client: slack.client, conventions, channelId: DM, ts: card.ts, rev: 1 };
    assert.match(await dismissOnboarding({ ...args, userId: OPS }), /Only an approver/);
    assert.strictEqual(await approve(slack, card, { conventions }), '');
    assert.strictEqual((await recordNow(slack, card)).status, 'done');
    assert.strictEqual(slack.store.C0NEWZETAPIXELUP.length, 1);
  });

  it('is not posted when Slack opens something else than that person’s direct message', async () => {
    const slack = workspace();
    slack.client.conversations.open = mock.fn(async () => ({ channel: { id: 'G0GROUP', is_mpim: true } }));
    await assert.rejects(cardFor(slack, {}, conv({ cards_to: LEAD })), /didn’t open the direct message/);
  });

  it('remembers everything with the longest welcome message, when every step fails', async () => {
    const slack = workspace();
    const text = Array.from(
      { length: 34 },
      (_, i) => `${i}. *<https://forms.example/${i * 7919}|Form ${i}>:* “Yes” • ok `,
    );
    const welcome = text.join('\n').slice(0, 3000);
    const card = await cardFor(slack);
    const saved = /** @type {any} */ (
      await submitForm({
        client: slack.client,
        conventions: conv(),
        userId: LEAD,
        channelId: SALES,
        ts: card.ts,
        rev: 1,
        typed: { name: 'Zeta', website: 'zeta.example', email: 'jo@zeta.example', key: 'zeta', designers: [], welcome },
      })
    );
    assert.ok(saved.card, JSON.stringify(saved));
    const problems = Array.from({ length: 5 }, (_, i) => `Step ${i} ${'went wrong because of this '.repeat(20)}`);
    await saveCard({ client: slack.client, conventions: conv(), card: saved.card, patch: { problems } });
    const r = await recordNow(slack, card);
    assert.strictEqual(r.welcome, saved.card.record.welcome);
    assert.strictEqual(r.problems.length, 5);
  });

  it('is never saved with more than Slack can keep', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    const noise = Array.from({ length: 900 }, (_, i) =>
      Math.sin(i + 1)
        .toString(36)
        .slice(3, 9),
    ).join('');
    await assert.rejects(
      saveCard({ client: slack.client, conventions: conv(), card, patch: { welcome: noise } }),
      /more on this card than Slack can keep/,
    );
    assert.strictEqual((await recordNow(slack, card)).rev, 1, 'what was there stays');
  });

  it('can still be read when it was made before the data was packed', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    const { id, status } = card.record;
    slack.store[SALES][0].metadata.event_payload = { id, status, data: JSON.stringify(card.record) };
    assert.strictEqual((await recordNow(slack, card)).name, 'Zeta');
  });

  it('can be put aside, by an approver only', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    const args = { client: slack.client, conventions: conv(), channelId: SALES, ts: card.ts, rev: 1 };
    assert.match(await dismissOnboarding({ ...args, userId: OPS }), /Only an approver/);
    assert.strictEqual(await dismissOnboarding({ ...args, userId: LEAD }), '');
    assert.strictEqual((await recordNow(slack, card)).status, 'dismissed');
    assert.match(await approve(slack, card), /closed/);
  });
});

describe('the form', () => {
  const typed = {
    name: ' Zeta  Labs ',
    website: 'https://zeta.example/',
    email: 'Jo@Zeta.example',
    key: '#Zeta-Labs',
    designers: [DESIGNER, LEAD],
  };

  it('posts a card when started by hand, cleaned up', async () => {
    const slack = workspace();
    const result = /** @type {any} */ (
      await submitForm({ client: slack.client, conventions: conv(), userId: LEAD, typed })
    );
    const { record } = result.card;
    assert.deepStrictEqual(
      [record.name, record.email, record.key, record.designers, record.started_by],
      ['Zeta Labs', 'jo@zeta.example', 'zeta-labs', [DESIGNER], LEAD],
    );
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 0);
  });

  it('keeps a changed welcome message, fills in new details, and takes tags out of it', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    const base = { client: slack.client, conventions: conv(), userId: LEAD, channelId: SALES, ts: card.ts };
    /** @param {any} over */
    const save = async (over) => {
      const { rev } = await recordNow(slack, card);
      return /** @type {any} */ (await submitForm({ ...base, rev, typed: { ...typed, ...over } }));
    };
    const { welcome } = await recordNow(slack, card);
    // The form was opened and saved with a new name, and the message as it was.
    let { record } = (await save({ welcome })).card;
    assert.strictEqual(record.welcome_own, false);
    assert.match(record.welcome, /a=Zeta%20Labs&amp;b=zeta\.example/);

    const theirs = record.welcome.replace('Welcome to our slack!', `Hi <@${CONTACT}> <!channel>, good to have you.`);
    ({ record } = (await save({ welcome: theirs })).card);
    assert.strictEqual(record.welcome_own, true);
    assert.match(record.welcome, /^Hi Noah , good to have you\./);

    ({ record } = (await save({ name: 'Zeta Inc' })).card);
    assert.match(record.welcome, /^Hi Noah , good to have you\./, 'their words stay');
    assert.match(record.welcome, /a=Zeta%20Inc&amp;b=zeta\.example/, 'with the new name in the form’s link');

    assert.match((await save({ welcome: ' ' })).problems.welcome, /no text/);
    assert.match((await save({ welcome: 'x'.repeat(4000) })).problems.welcome, /4000 characters/);
  });

  it('changes the card it came from, and an older button then no longer works', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    const args = { client: slack.client, conventions: conv(), userId: LEAD, typed, channelId: SALES, ts: card.ts };
    assert.ok('card' in (await submitForm({ ...args, rev: 1 })));
    assert.strictEqual(slack.store[SALES].length, 1);
    assert.match(await approve(slack, card, { rev: 1 }), /changed since/);
    assert.match(JSON.stringify(await submitForm({ ...args, rev: 1 })), /card changed while this was open/);
  });

  it('turns down guests, clients, our own emails, reserved names and names in use', async () => {
    const slack = workspace();
    await cardFor(slack);
    const args = { client: slack.client, conventions: conv(), userId: LEAD };
    const problems = async (/** @type {any} */ over) =>
      /** @type {any} */ (await submitForm({ ...args, typed: { ...typed, ...over } })).problems;
    assert.ok((await problems({ designers: [CONTACT] })).designers);
    assert.ok((await problems({ designers: [BOT] })).designers);
    assert.match((await problems({ email: 'me@ours.example' })).email, /one of ours/);
    assert.match((await problems({ key: 'zeta' })).key, /Another card/);
    assert.ok((await problems({ key: 'design-engineering' })).key);
    assert.ok((await submitForm({ ...args, userId: OPS, typed })).problems);
    assert.strictEqual(slack.store[SALES].length, 1);
  });

  it('checks each field', () => {
    const settings = onboardingSettings(conv());
    const ok = { name: 'Zeta', website: '', email: '', key: 'zeta' };
    assert.deepStrictEqual(fieldProblems(ok, settings), {});
    for (const [field, value] of [
      ['name', ' '],
      ['website', 'not a site'],
      ['email', 'a@b, c@d'],
      ['key', 'Ze ta'],
      ['key', 'zeta-pixelup'],
      ['key', '-zeta'],
      ['key', 'z'.repeat(61)],
    ]) {
      assert.deepStrictEqual(Object.keys(fieldProblems({ ...ok, [field]: value }, settings)), [field], value);
    }
  });
});

describe('after onboarding', () => {
  it('gives the daily dashboard sync the pairs of channels the bot made, and no others', async () => {
    const slack = workspace();
    await approve(slack, await cardFor(slack));
    assert.deepStrictEqual(await onboardedProjects({ client: slack.client, conventions: conv() }), {
      zeta: { client_channel: 'C0NEWZETAPIXELUP', internal_channel: 'C0NEWZETAINTERNAL' },
    });
    assert.deepStrictEqual(await onboardedProjects({ client: slack.client, conventions: conv({ dry_run: true }) }), {});
  });
});

describe('the welcome message', () => {
  it('fills in this client’s own details, and says which links are missing', () => {
    const env = { WELCOME_ONBOARDING_FORM_URL: 'https://forms.example/f?a={client}&b={website}' };
    const text = welcomeMessage({ name: 'Zeta & Co', website: 'https://zeta.example/', env });
    assert.match(text, /<https:\/\/forms\.example\/f\?a=Zeta%20%26%20Co&amp;b=zeta\.example\|Onboarding form>/);
    assert.match(text, /Kickoff call \[add the kickoff call link\]/);
    assert.match(text, /feel free to tag any of us/);
  });

  it('follows the client’s details until someone writes their own', () => {
    const before = { name: 'Zeta', website: 'zeta.example' };
    const after = { name: 'Yotta', website: '' };
    const args = { before, after, contact: 'Lee' };
    const welcome = welcomeMessage({ ...before, contact: 'Lee' });
    assert.strictEqual(welcomeAfter({ ...args, welcome, own: false }), welcomeMessage({ ...after, contact: 'Lee' }));
    const own = welcomeAfter({ ...args, welcome: `Hello.\n${welcome}`, own: true });
    assert.match(own, /^Hello\./);
    assert.match(own, /a=Yotta&amp;b=\|/);
  });

  it('only ever goes to the client’s own channel, complete, and tagging nobody', async () => {
    const slack = workspace();
    const send = (/** @type {any} */ over) =>
      sendWelcome({
        client: slack.client,
        sender: slack.client,
        card: { channelId: SALES, ts: '1.0' },
        targetId: 'C0ACMECLNT',
        name: 'acme-pixelup',
        text: 'Hello',
        logger: quiet,
        ...over,
      });
    for (const over of [
      { targetId: 'C0ACMEINTL' },
      { targetId: 'C0ACMEINTL', name: 'acme-internal' },
      { name: 'zeta-pixelup' },
      { text: ' ' },
      { text: 'Hi <!channel>' },
      { text: 'Hi <@U1>' },
      { text: 'Book here: [add the kickoff call link]' },
    ]) {
      assert.strictEqual((await send(over)).status, 'refused', JSON.stringify(over));
    }
    assert.strictEqual(slack.client.chat.postMessage.mock.callCount(), 0);
    const [first, second] = [await send({}), await send({})];
    assert.deepStrictEqual(first, second);
    assert.strictEqual(slack.client.chat.postMessage.mock.callCount(), 1);
    const at = { client: slack.client, targetId: 'C0ACMECLNT', channelId: SALES };
    assert.ok(await findSent({ ...at, rootTs: '1.0' }));
    assert.strictEqual(await findSent({ ...at, rootTs: '2.0' }), null);
  });
});

describe('asking for channels only', () => {
  const typed = { name: 'Zeta Labs', website: '', email: '', key: '', designers: [] };
  const ask = (/** @type {any} */ slack, /** @type {any} */ over = {}, userId = DESIGNER, conventions = conv()) =>
    askForChannels({ client: slack.client, conventions, userId, typed: { ...typed, just: 'both', ...over } });

  it('makes a card anyone on the team can ask for, named our way, that only an approver can approve', async () => {
    const slack = workspace();
    const result = /** @type {any} */ (await ask(slack));
    const text = shown(slack, result.card);
    assert.match(text, /Channels for Zeta Labs/);
    assert.match(text, /makes #zetalabs-internal and #zetalabs-pixelup and adds the team/);
    assert.doesNotMatch(text, /No contact email|Website/);
    assert.match(await approve(slack, result.card, { userId: DESIGNER }), /Only an approver/);
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 0);
  });

  it('once approved, makes the channels, adds the team, and stops there', async () => {
    const slack = workspace();
    const { card } = /** @type {any} */ (await ask(slack, { email: 'jo@zeta.example' }));
    assert.strictEqual(await approve(slack, card), '');
    assert.deepStrictEqual(callsOf(slack.client.conversations.create), [
      { name: 'zetalabs-internal', is_private: false },
      { name: 'zetalabs-pixelup', is_private: true },
    ]);
    assert.strictEqual(slack.client.conversations.inviteShared.mock.callCount(), 0);
    assert.strictEqual(slack.client.conversations.invite.mock.callCount(), 4);
    assert.deepStrictEqual(slack.store.C0NEWZETALABSINTERNAL, [], 'no dashboard request and no welcome');
    assert.strictEqual((await recordNow(slack, card)).status, 'done');
    assert.match(shown(slack, card), /The channels for Zeta Labs are ready/);
    assert.doesNotMatch(shown(slack, card), /Slack Connect|dashboard|welcome/i);
  });

  it('can make just one of the two', async () => {
    const slack = workspace();
    const { card } = /** @type {any} */ (await ask(slack, { just: 'internal' }));
    await approve(slack, card);
    assert.deepStrictEqual(
      callsOf(slack.client.conversations.create).map((/** @type {any} */ c) => c.name),
      ['zetalabs-internal'],
    );
    assert.strictEqual((await recordNow(slack, card)).status, 'done');
  });

  it('turns down clients, bots, names in use, and everyone while it is switched off', async () => {
    const slack = workspace();
    assert.match(JSON.stringify(await ask(slack, {}, CONTACT)), /Only someone on our team/);
    assert.match(JSON.stringify(await ask(slack, {}, BOT)), /Only someone on our team/);
    assert.match(JSON.stringify(await ask(slack, {}, DESIGNER, conv({ enabled: false }))), /switched off/);
    await ask(slack);
    assert.match(JSON.stringify(await ask(slack)), /Another card already has this name/);
    assert.strictEqual(slack.store[SALES].length, 1);
  });
});

describe('a payment for a link that has a card', () => {
  const paid = (/** @type {any} */ over = {}) => ({
    ids: ['list_contractor_transactions:1'],
    paidAt: NOW,
    payer: 'Jo Doe',
    company: '',
    email: 'jo@zeta.example',
    website: '',
    title: 'Brand sprint',
    earlier: [],
    link: 's1',
    ...over,
  });
  const LINK = { paid_at: 0, link_at: NOW, links: ['s1'], email: '', website: '' };
  const add = (/** @type {any} */ slack, /** @type {any} */ card, /** @type {any} */ over = {}) =>
    addPayment({ client: slack.client, conventions: conv(), card, payment: paid(over) });

  it('adds who to invite, and says so in the thread', async () => {
    const slack = workspace();
    const card = await cardFor(slack, LINK);
    await add(slack, card);
    const r = await recordNow(slack, card);
    assert.deepStrictEqual(
      [r.email, r.website, r.payer, r.status, r.payments.length, r.rev],
      ['jo@zeta.example', 'zeta.example', 'Jo Doe', 'waiting', 1, 2],
    );
    assert.match(r.welcome, /b=zeta\.example/);
    assert.match(shown(slack, card), /was paid on Contra by Jo Doe/);
    assert.match(slack.store[SALES][1].text, /I added their email, jo@zeta\.example/);
    assert.strictEqual(slack.store[SALES][1].thread_ts, card.ts);
    assert.match(await approve(slack, card, { rev: 1 }), /changed since/, 'nobody approves an invite they did not see');
  });

  it('never replaces a contact someone typed', async () => {
    const slack = workspace();
    const card = await cardFor(slack, { ...LINK, email: 'al@zeta.example' });
    await add(slack, card);
    assert.strictEqual((await recordNow(slack, card)).email, 'al@zeta.example');
  });

  it('waits while the card is being set up, and helps with the invite when it is done', async () => {
    const slack = workspace();
    const card = await cardFor(slack, LINK);
    const running = await saveCard({
      client: slack.client,
      conventions: conv(),
      card,
      patch: { status: 'running', running_since: NOW },
    });
    assert.strictEqual(await add(slack, running), null);
    await saveCard({ client: slack.client, conventions: conv(), card: running, patch: { status: 'waiting' } });
    await approve(slack, card);
    await add(slack, card);
    const r = await recordNow(slack, card);
    assert.deepStrictEqual([r.status, r.email, r.payments.length], ['done', '', 1]);
    assert.match(slack.store[SALES].at(-1)?.text, /Nobody from the client was invited yet/);
  });
});
