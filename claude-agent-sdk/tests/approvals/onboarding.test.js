import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

import {
  approveOnboarding,
  askForChannels,
  dismissOnboarding,
  LOCK_REACTION,
  onboardedProjects,
  submitForm,
  surroundings,
} from '../../approvals/onboarding.js';
import {
  fieldProblems,
  loadCard,
  newRecord,
  onboardingSettings,
  postCard,
  saveCard,
} from '../../approvals/onboarding-record.js';
import { welcomeMessage } from '../../approvals/onboarding-welcome.js';
import { resetResolverCache } from '../../config/resolver.js';
import { listChannels } from '../../schedules/draft-pipeline.js';
import {
  BOT,
  CONTACT,
  conventionsOf,
  DESIGNER,
  fakeSlack,
  ist,
  slackError,
  TEAM,
  TEST_CHANNEL,
} from '../fixtures/fake-slack.js';

const LEAD = 'U0LEADLEAD';
const OPS = 'U0OPSOPS01';
const SALES = 'C0SALESTEAM';
const NOW = ist('2027-01-05 12:00');
const quiet = { info: () => {}, error: () => {} };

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

beforeEach(() => resetResolverCache());

describe('approving a new client', () => {
  it('creates both channels, invites the team, then the client, and drafts the welcome for a person', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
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
      welcome: true,
    });
    const inside = slack.store.C0NEWZETAINTERNAL;
    assert.strictEqual(inside.length, 2);
    assert.match(inside[0].text, new RegExp(`<@${OPS}> please make the dashboard, with \`zeta\``));
    assert.match(inside[1].text, /^Welcome to our slack!/);
    assert.deepStrictEqual(slack.store.C0NEWZETAPIXELUP, [], 'the bot says nothing in the client channel');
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
    assert.deepStrictEqual(slack.store.C0NEWZETAINTERNAL, [], 'no welcome before there is a client channel');

    slack.client.conversations.create = works;
    await approve(slack, card);
    r = await recordNow(slack, card);
    assert.strictEqual(r.status, 'done');
    assert.deepStrictEqual(
      callsOf(works).map((/** @type {any} */ c) => c.name),
      ['zeta-internal', 'zeta-pixelup'],
    );
    assert.strictEqual(slack.store.C0NEWZETAINTERNAL.length, 2);
  });

  it('does not send a second invite by itself when Slack never confirmed the first', async () => {
    const slack = workspace();
    const card = await cardFor(slack);
    const send = mock.fn(async () => {
      throw new Error('socket hang up');
    });
    const sender = { conversations: { inviteShared: send } };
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
    // Seen and approved again: now it is used.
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

  it('creates nothing in a test run, and shows the welcome in the thread', async () => {
    const slack = workspace();
    const conventions = conv({ dry_run: true });
    const card = await cardFor(slack, {}, conventions);
    assert.strictEqual(card.channelId, TEST_CHANNEL);
    assert.match(shown(slack, card), /test run\. Approving shows/);
    assert.ok(!shown(slack, card).includes('Approving creates'));
    assert.strictEqual(await approve(slack, card, { conventions }), '');
    const { create, invite, inviteShared } = slack.client.conversations;
    for (const fn of [create, invite, inviteShared]) assert.strictEqual(fn.mock.callCount(), 0);
    assert.match(shown(slack, card), /Nothing was created/);
    const reply = slack.store[TEST_CHANNEL].find((/** @type {any} */ m) => m.thread_ts === card.ts);
    assert.match(reply.text, /Welcome to our slack/);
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
    assert.match(text, /<https:\/\/forms\.example\/f\?a=Zeta%20%26%20Co&b=zeta\.example\|Onboarding form>/);
    assert.match(text, /Kickoff call \[add the kickoff call link\]/);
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
