import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

import { loadCard, newRecord, postCard } from '../../approvals/onboarding-record.js';
import { answerOnboardingReplies, catchUpOnReplies } from '../../approvals/onboarding-thread.js';
import { welcomeMessage } from '../../approvals/onboarding-welcome.js';
import { resetResolverCache } from '../../config/resolver.js';
import {
  BOT,
  CONTACT,
  conventionsOf,
  DESIGNER,
  fakeSlack,
  ist,
  setWelcomeLinks,
  TEAM,
  tsOf,
} from '../fixtures/fake-slack.js';

const LEAD = 'U0LEADLEAD';
const OPS = 'U0OPSOPS01';
const SALES = 'C0SALESTEAM';
const NOW = ist('2027-01-05 12:00');
const quiet = { error: mock.fn() };

/** @returns {any} */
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

/** A card for Zeta that waits, and ways to reply under it. @param {any} [fields] */
async function setUp(fields = {}, conventions = conv()) {
  setWelcomeLinks();
  const slack = fakeSlack({ [SALES]: [] });
  slack.clock.now = NOW;
  slack.channels.push({ id: SALES, name: 'sales', is_member: true });
  slack.users[LEAD] = { id: LEAD, team_id: TEAM, profile: { real_name: 'Lee Lead' } };
  slack.users[OPS] = { id: OPS, team_id: TEAM, profile: { real_name: 'Olu Ops' } };
  const record = newRecord({
    name: 'Zeta',
    website: 'zeta.example',
    key: 'zeta',
    paid_at: NOW,
    test: false,
    welcome: welcomeMessage({ name: 'Zeta', website: 'zeta.example', contact: 'Lee' }),
    ...fields,
  });
  const card = await postCard({ client: slack.client, conventions, record });
  const { channelId } = card;
  let at = NOW + 60_000;
  /** Write in the thread. @param {string} text @param {string} [user] */
  const write = (text, user = LEAD) => {
    at += 60_000;
    slack.clock.now = at + 1000;
    slack.store[channelId].push({ type: 'message', user, text, ts: tsOf(at), thread_ts: card.ts });
  };
  /** Write, and let the bot answer. @param {string} text @param {any[]} answers - What the model says, turn by turn. */
  const reply = async (text, ...answers) => {
    write(text);
    const query = model(...answers);
    const args = { client: slack.client, conventions, channelId, rootTs: card.ts, logger: quiet, query };
    const handled = await answerOnboardingReplies(args);
    return { query, handled };
  };
  const now = async () =>
    /** @type {any} */ (await loadCard({ client: slack.client, channelId, ts: card.ts, botUserId: BOT })).record;
  const answers = () => slack.store[channelId].filter((m) => m.user === BOT && m.thread_ts).map((m) => m.text);
  return { slack, card, write, reply, now, answers };
}

/** @param {any[]} answers - One for each turn, the last one again after that. @returns {any} */
const model = (...answers) => {
  let turn = 0;
  return mock.fn(async function* () {
    const answer = answers[Math.min(turn++, answers.length - 1)];
    yield { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(answer) }] } };
  });
};
const edit = (/** @type {any} */ changes) => ({ action: 'edit', changes });

beforeEach(() => {
  resetResolverCache();
  quiet.error.mock.resetCalls();
});

describe('replying to a new client’s card', () => {
  it('changes only what was asked, on the card itself, and says what changed', async () => {
    const { reply, now, answers, slack } = await setUp();
    const before = await now();
    const { query } = await reply(
      'invite jo@zeta.example, and Fahad leads it',
      edit({ email: 'jo@zeta.example', designers: [DESIGNER] }),
    );
    const after = await now();
    assert.strictEqual(after.email, 'jo@zeta.example');
    assert.deepStrictEqual(after.designers, [DESIGNER]);
    assert.strictEqual(after.name, 'Zeta');
    assert.strictEqual(after.status, 'waiting');
    assert.ok(after.rev > before.rev, 'older buttons stop working');
    assert.match(
      answers()[0],
      /the contact is jo@zeta\.example and the designers are Fahad\. Check it, then tap \*Approve/,
    );
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 0);
    const { prompt, options } = query.mock.calls[0].arguments[0];
    assert.match(prompt, /Contact email: none/);
    assert.match(prompt, new RegExp(`${DESIGNER} = Fahad Khan`));
    assert.match(prompt, /Lee Lead: invite jo@zeta\.example/);
    assert.deepStrictEqual(options.allowedTools ?? [], []);
  });

  it('never takes an email address nobody wrote', async () => {
    const { reply, now, answers } = await setUp();
    await reply('invite Jo', edit({ email: 'jo@zeta.example' }));
    assert.strictEqual((await now()).email, '');
    assert.match(answers()[0], /Which email address\?/);
  });

  it('asks for a tag when a designer can’t be found', async () => {
    const { reply, now, answers } = await setUp();
    await reply('Sam leads it', edit({ designers: ['U0NOBODY00'] }));
    assert.deepStrictEqual((await now()).designers, []);
    assert.match(answers()[0], /Tag them with @/);
  });

  it('keeps the form’s checks: a guest can’t be a designer', async () => {
    const { reply, now, answers } = await setUp();
    await reply(`<@${CONTACT}> leads it`, edit({ designers: [CONTACT] }));
    assert.deepStrictEqual((await now()).designers, []);
    assert.match(answers()[0], /^I didn’t change the card\./);
  });

  it('lets the channel names follow a new client name, unless they were picked', async () => {
    const first = await setUp();
    await first.reply('they are called Zeta Labs', edit({ name: 'Zeta Labs' }));
    assert.strictEqual((await first.now()).key, 'zetalabs');
    const picked = await setUp({ key: 'zz' });
    await picked.reply('they are called Zeta Labs', edit({ name: 'Zeta Labs' }));
    assert.strictEqual((await picked.now()).key, 'zz');
    await picked.reply('call the channels zeta-labs-internal', edit({ channel: '#zeta-labs-internal' }));
    assert.strictEqual((await picked.now()).key, 'zeta-labs');
  });

  it('can turn the full setup into channels only, and back', async () => {
    const { reply, now, answers } = await setUp();
    await reply('just make the channels', edit({ setup: 'channels' }));
    assert.strictEqual((await now()).just, 'both');
    assert.match(answers()[0], /it only makes the channels\. Check it, then tap \*Approve\*/);
    await reply('no, everything', edit({ setup: 'full' }));
    assert.strictEqual((await now()).just, '');
  });

  it('never approves or dismisses from words', async () => {
    const { reply, now, answers, slack } = await setUp();
    await reply('looks good, go', { action: 'approve' });
    await reply('not a new client', { action: 'dismiss' });
    assert.match(answers()[0], /Tap \*Approve and set up\*/);
    assert.match(answers()[1], /Tap \*Not a new client\*/);
    assert.strictEqual((await now()).status, 'waiting');
    assert.strictEqual(slack.client.conversations.create.mock.callCount(), 0);
  });

  it('listens to approvers only, stays quiet when it isn’t meant, and says so when it fails', async () => {
    const { reply, write, answers, slack, card } = await setUp();
    write('rename it', OPS);
    const query = model(edit({ name: 'X' }));
    const at = { client: slack.client, conventions: conv(), logger: quiet, query };
    assert.strictEqual(await answerOnboardingReplies({ ...at, channelId: SALES, rootTs: card.ts }), true);
    assert.strictEqual(query.mock.callCount(), 0);
    await reply('thanks!', { action: 'none' });
    assert.deepStrictEqual(answers(), []);
    await reply('hm', { action: 'dance' });
    assert.match(answers()[0], /couldn’t work that one out/);
  });

  it('answers each reply once, and picks up what came in while it was down', async () => {
    const { reply, write, now, slack, answers, card } = await setUp();
    await reply('invite jo@zeta.example', edit({ email: 'jo@zeta.example' }));
    const again = model(edit({ email: '' }));
    const at = { client: slack.client, conventions: conv(), logger: quiet };
    await answerOnboardingReplies({ ...at, channelId: SALES, rootTs: card.ts, query: again });
    assert.strictEqual(again.mock.callCount(), 0);
    write('make it al@zeta.example');
    await catchUpOnReplies({ ...at, query: model(edit({ email: 'al@zeta.example' })) });
    assert.strictEqual((await now()).email, 'al@zeta.example');
    assert.strictEqual(answers().length, 2);
  });

  it('leaves other threads, other channels and closed cards alone', async () => {
    const { slack, card, reply } = await setUp({ status: 'done' });
    assert.strictEqual((await reply('change it', edit({ name: 'X' }))).query.mock.callCount(), 0);
    const at = { client: slack.client, conventions: conv(), logger: quiet, query: model({}) };
    assert.strictEqual(await answerOnboardingReplies({ ...at, channelId: 'C0OTHER', rootTs: card.ts }), false);
    slack.store[SALES].push({ type: 'message', user: LEAD, text: 'hello', ts: '1.0' });
    assert.strictEqual(await answerOnboardingReplies({ ...at, channelId: SALES, rootTs: '1.0' }), false);
  });
});

describe('replying about the welcome message', () => {
  const draftEdit = (/** @type {string} */ text) => ({ action: 'edit', text });

  it('takes "use this:" word for word, without a model turn', async () => {
    const { reply, now, answers } = await setUp();
    const { query } = await reply('use this: Hi Zeta, *welcome*!\n• First, the form');
    assert.strictEqual(query.mock.callCount(), 0);
    const { welcome, welcome_own } = await now();
    assert.strictEqual(welcome, 'Hi Zeta, *welcome*!\n• First, the form');
    assert.strictEqual(welcome_own, true);
    assert.match(answers()[0], /the welcome message is the new one/);
  });

  it('changes only what was asked, with the other changes of the same reply already in it', async () => {
    const { reply, now, answers } = await setUp();
    const before = (await now()).welcome;
    const { query } = await reply(
      'they are called Yotta, and say we start on Monday',
      edit({ name: 'Yotta', welcome: 'say we start on Monday' }),
      draftEdit('Welcome, we start on Monday!'),
    );
    const { prompt } = query.mock.calls[1].arguments[0];
    assert.match(prompt, /say we start on Monday/);
    assert.match(prompt, /a=Yotta/, 'the text to change has the new name in its link');
    const after = await now();
    assert.notStrictEqual(after.welcome, before);
    assert.match(after.welcome, /we start on Monday/);
    assert.strictEqual(after.name, 'Yotta');
    assert.match(answers()[0], /Yotta.*and the welcome message is the new one/);
  });

  it('asks when the change isn’t clear, and changes nothing', async () => {
    const { reply, now, answers } = await setUp();
    const before = await now();
    await reply('fix the link', edit({ welcome: 'fix the link' }), {
      action: 'question',
      question: 'Which link should it be?',
    });
    assert.deepStrictEqual(await now(), before);
    assert.match(answers()[0], /Which link should it be\?/);
  });

  it('fills in a link that was missing, so the card can be approved', async () => {
    const text = 'Book the kickoff call: [add the kickoff call link]';
    const { reply, now, slack, card } = await setUp({ welcome: text, welcome_own: true, email: 'jo@zeta.example' });
    const blocks = () => JSON.stringify(slack.store[SALES].find((m) => m.ts === card.ts)?.blocks);
    assert.ok(!blocks().includes('onboarding_approve'));
    await reply(
      'the kickoff link is https://cal.example/k',
      edit({ welcome: 'the kickoff link is https://cal.example/k' }),
      draftEdit('Book the kickoff call: https://cal.example/k'),
    );
    assert.match((await now()).welcome, /https:\/\/cal\.example\/k/);
    assert.match(blocks(), /onboarding_approve/);
  });

  it('works the same in a direct message', async () => {
    const { card, reply, now, answers } = await setUp({}, conv({ cards_to: LEAD }));
    assert.strictEqual(card.channelId, `D0${LEAD}`);
    const { handled } = await reply('use this: Hello Zeta');
    assert.strictEqual(handled, true);
    assert.strictEqual((await now()).welcome, 'Hello Zeta');
    assert.strictEqual(answers().length, 1);
  });
});
