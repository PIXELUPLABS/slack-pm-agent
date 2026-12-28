import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

import { loadConventions, validateConventions } from '../../config/index.js';
import {
  assertPostTarget,
  createPeople,
  SILENCE_EVENT as EVENT_TYPE,
  postToTeam,
  silenceSettings,
} from '../../schedules/draft-pipeline.js';
import {
  alertConventions,
  countedMs,
  dueCheck,
  findLastMessages,
  resetSilenceAlertMemory,
  runSilenceCheck,
  silenceCoverage,
} from '../../schedules/silence-alert.js';
import { draftModel, written } from '../fixtures/draft-model.js';
import {
  BOT,
  CLIENT_CHANNEL,
  CONTACT,
  conventionsOf,
  DAILY,
  DESIGNER,
  fakeSlack,
  HOUR,
  INTERNAL,
  ist,
  OTHER_BOT,
  said,
  TEAM,
  TEST_CHANNEL,
} from '../fixtures/fake-slack.js';

const quiet = { info() {}, error() {} };
/** @param {string} working - What we are working on. @param {(prompt: string) => void} [during] - Runs while the draft is being written. */
const modelSays = (working, during = () => {}) =>
  draftModel({
    write: (/** @type {string} */ prompt) => {
      during(prompt);
      return written({ now: working });
    },
  });
const HELLO = said(CONTACT, '2026-12-01 12:00', 'Hello!');
const LOGO = "We've been working on the logo";
const DRAFT = `Hey team, quick update from our side, things are coming together well. ${LOGO}.\n\nWe'll be back with a comprehensive update on everything on Friday.`;
/** Something to write from. */
const NOTE = said(DESIGNER, '2026-12-21 14:00', 'First version of the logo is drawn');

/** @param {ReturnType<typeof fakeSlack>} slack @param {string} when @param {Record<string, any>} [over] */
function checkAt(slack, when, over = {}) {
  slack.clock.now = ist(when);
  return runSilenceCheck({
    client: slack.client,
    logger: quiet,
    conventions: conventionsOf(),
    now: () => slack.clock.now,
    query: /** @type {any} */ (modelSays(LOGO)),
    classify: async () => 'NO_RESPONSE_NEEDED',
    getView: async () => {
      throw new Error('no dashboard');
    },
    ...over,
  });
}
/** @param {ReturnType<typeof fakeSlack>} slack */
const posts = (slack) => slack.client.chat.postMessage.mock.calls.map((/** @type {any} */ c) => c.arguments[0]);

beforeEach(() => resetSilenceAlertMemory());

describe('the silence clock', () => {
  const clock = { timezone: 'Asia/Kolkata', pauseDates: new Set(['2026-12-25']) };
  /** @param {string} from @param {string} to */
  const hours = (from, to) => countedMs(ist(from), ist(to), clock) / HOUR;

  it('leaves out Saturday, Sunday and pause dates', () => {
    assert.strictEqual(hours('2026-12-22 13:00', '2026-12-23 13:00'), 24);
    assert.strictEqual(hours('2026-12-18 17:00', '2026-12-21 13:00'), 7 + 13, 'Friday evening to Monday');
    assert.strictEqual(hours('2026-12-19 09:00', '2026-12-20 21:00'), 0, 'inside a weekend');
    assert.strictEqual(hours('2026-12-24 12:00', '2026-12-28 12:00'), 12 + 12, 'over Christmas and a weekend');
  });

  it('is due once an hour, 12 PM to 9 PM IST on weekdays, never on a pause date', () => {
    const settings = silenceSettings(conventionsOf({ pause_dates: ['2026-12-25'] }));
    /** @param {string} weekday @param {number} hour @param {number} [minute] @param {string} [dateKey] */
    const due = (weekday, hour, minute = 0, dateKey = '2026-12-23') =>
      dueCheck({ weekday, hour, minute, dateKey }, settings, null);
    assert.ok(due('wednesday', 12));
    assert.ok(due('wednesday', 21));
    assert.strictEqual(due('wednesday', 11), null);
    assert.strictEqual(due('wednesday', 22), null);
    assert.strictEqual(due('saturday', 13), null);
    assert.strictEqual(due('friday', 13, 0, '2026-12-25'), null);
    const key = due('wednesday', 13);
    assert.strictEqual(
      dueCheck({ weekday: 'wednesday', hour: 13, minute: 1, dateKey: '2026-12-23' }, settings, key),
      null,
    );
  });
});

describe('when to alert', () => {
  it('does not count a weekend: silent since Friday 5 PM alerts on Monday after 5 PM', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [HELLO, said(DESIGNER, '2026-12-18 17:00', 'Sent the logo')] });
    const early = await checkAt(slack, '2026-12-21 16:00');
    assert.deepStrictEqual(early.skipped, [{ key: 'acme', reason: 'silent for 23 counted hours' }]);
    assert.strictEqual(posts(slack).length, 0);

    const later = await checkAt(slack, '2026-12-21 18:00');
    assert.strictEqual(later.alerts[0].hours, 25);
    assert.strictEqual(posts(slack).length, 2);
  });

  it('a thread reply resets the clock, even on an old thread', async () => {
    const parent = said(CONTACT, '2026-11-30 15:00', 'Logo feedback');
    const slack = fakeSlack({
      [CLIENT_CHANNEL]: [
        parent,
        said(DESIGNER, '2026-12-15 15:00', 'Sent the logo'),
        said(DESIGNER, '2026-12-23 11:00', 'On it', { thread_ts: parent.ts }),
      ],
    });
    const result = await checkAt(slack, '2026-12-23 13:00');
    assert.deepStrictEqual(result.skipped, [{ key: 'acme', reason: 'silent for 2 counted hours' }]);
    assert.strictEqual(posts(slack).length, 0);
  });

  it('counts from our last message: the client writing does not stop the clock', async () => {
    const slack = fakeSlack({
      [CLIENT_CHANNEL]: [
        said(DESIGNER, '2026-12-21 12:00', 'Sent the logo'),
        said(CONTACT, '2026-12-22 18:00', 'Nice'),
        said(CONTACT, '2026-12-23 12:30', 'Are you there?'),
      ],
    });
    assert.strictEqual((await checkAt(slack, '2026-12-23 13:00')).alerts[0].hours, 49);
  });

  it('counts from the first message when we never wrote, and an approved update from the bot is ours', async () => {
    const hello = said(CONTACT, '2026-12-21 12:00', 'Hello!');
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [hello, said(CONTACT, '2026-12-22 18:00', 'Anyone?')] });
    const people = createPeople({ client: slack.client, conventions: conventionsOf(), teamId: TEAM, botUserId: BOT });
    const look = () =>
      findLastMessages({ client: slack.client, channelId: CLIENT_CHANNEL, nowMs: ist('2026-12-23 13:00'), people });
    assert.strictEqual((await look())?.ours.ts, hello.ts);
    const sent = said(BOT, '2026-12-22 21:00', 'Acme update', { bot_id: 'B1' });
    slack.store[CLIENT_CHANNEL].push(sent);
    assert.strictEqual((await look())?.ours.ts, sent.ts);
  });

  it('ignores joins, Slackbot and bots, but counts a teammate posting through an app', async () => {
    const noise = [
      said(CONTACT, '2026-12-23 09:00', 'joined', { subtype: 'channel_join' }),
      said('USLACKBOT', '2026-12-23 09:05', 'Reminder'),
      said(OTHER_BOT, '2026-12-23 09:10', 'I am a bot', { bot_id: 'B1' }),
    ];
    const old = said(DESIGNER, '2026-12-21 12:00', 'Sent the logo');
    const silent = fakeSlack({ [CLIENT_CHANNEL]: [old, ...noise] });
    assert.strictEqual((await checkAt(silent, '2026-12-23 13:00')).alerts[0].hours, 49);

    const viaApp = said(DESIGNER, '2026-12-23 09:20', 'Update, sent using Claude', { bot_id: 'B2', app_id: 'A2' });
    const spoken = fakeSlack({ [CLIENT_CHANNEL]: [old, ...noise, viaApp] });
    assert.strictEqual((await checkAt(spoken, '2026-12-23 13:00')).alerts.length, 0);
  });

  it('skips inactive clients and channels with nothing real in 28 days', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [said(DESIGNER, '2026-11-20 12:00', 'Bye')] });
    assert.deepStrictEqual((await checkAt(slack, '2026-12-23 13:00')).skipped, [
      { key: 'acme', reason: 'no real message in the last 28 days' },
    ]);
    const conventions = conventionsOf();
    conventions.silence_alerts.clients.acme.active = false;
    assert.deepStrictEqual((await checkAt(slack, '2026-12-23 13:00', { conventions })).skipped, [
      { key: 'acme', reason: 'marked inactive' },
    ]);
    assert.strictEqual(posts(slack).length, 0);
  });
});

describe('once per silence', () => {
  const silentSince = () =>
    fakeSlack({
      [CLIENT_CHANNEL]: [HELLO, said(DESIGNER, '2026-12-21 12:00', 'Sent the logo')],
      [INTERNAL]: [NOTE],
    });

  it('a restart does not repeat an alert', async () => {
    const slack = silentSince();
    await checkAt(slack, '2026-12-22 13:00');
    assert.strictEqual(posts(slack).length, 2);

    resetSilenceAlertMemory();
    const query = modelSays(LOGO);
    const after = await checkAt(slack, '2026-12-22 14:00', { query });
    assert.match(after.skipped[0].reason, /already alerted/);
    assert.strictEqual(posts(slack).length, 2);
    assert.strictEqual(query.mock.callCount(), 0, 'no draft is written for a silence already alerted');
  });

  it('posts a fresh draft after another 24 counted hours, and only one', async () => {
    const slack = silentSince();
    await checkAt(slack, '2026-12-22 13:00');
    // Enough chatter to push the alerts over several pages of history.
    for (let i = 0; i < 450; i++) slack.store[INTERNAL].push(said(DESIGNER, '2026-12-22 15:00', `note ${i}`));
    resetSilenceAlertMemory();
    assert.strictEqual((await checkAt(slack, '2026-12-23 12:00')).alerts.length, 0);
    assert.strictEqual((await checkAt(slack, '2026-12-23 14:00')).alerts[0].hours, 50);
    resetSilenceAlertMemory();
    assert.strictEqual((await checkAt(slack, '2026-12-23 15:00')).alerts.length, 0);
    assert.strictEqual(posts(slack).length, 4);
  });

  it('a new message from us starts a new silence, and one from the client does not', async () => {
    const slack = silentSince();
    await checkAt(slack, '2026-12-22 13:00');
    slack.store[CLIENT_CHANNEL].push(said(CONTACT, '2026-12-22 13:30', 'Thanks'));
    assert.match((await checkAt(slack, '2026-12-22 14:00')).skipped[0].reason, /already alerted/);
    slack.store[CLIENT_CHANNEL].push(said(DESIGNER, '2026-12-22 14:00', 'Any time'));
    assert.strictEqual((await checkAt(slack, '2026-12-23 13:00')).skipped[0].reason, 'silent for 23 counted hours');
    assert.strictEqual((await checkAt(slack, '2026-12-23 15:00')).alerts[0].hours, 25);
  });

  it('posts nothing when it cannot read what was already posted', async () => {
    const slack = silentSince();
    const { history } = slack.client.conversations;
    slack.client.conversations.history = mock.fn(async (/** @type {any} */ args) => {
      if (args.channel === INTERNAL) throw new Error('ratelimited');
      return history(args);
    });
    const result = await checkAt(slack, '2026-12-22 13:00');
    assert.deepStrictEqual(result.failed, [{ key: 'acme', reason: 'ratelimited' }]);
    assert.strictEqual(posts(slack).length, 0);
  });

  it('stays quiet when someone writes while the draft is being written', async () => {
    const slack = silentSince();
    const query = modelSays(LOGO, () => {
      slack.store[CLIENT_CHANNEL].push(said(CONTACT, '2026-12-22 13:00', 'Any news?'));
    });
    const result = await checkAt(slack, '2026-12-22 13:00', { query });
    assert.deepStrictEqual(result.skipped, [
      { key: 'acme', reason: 'someone wrote while the draft was being written' },
    ]);
    assert.strictEqual(posts(slack).length, 0);
  });
});

describe('what is posted', () => {
  const history = [said(CONTACT, '2026-12-17 12:00', 'Welcome!'), said(DESIGNER, '2026-12-21 12:00', 'Sent the logo')];

  it('live: two messages in the internal channel, tagging the designer', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    await checkAt(slack, '2026-12-22 13:00');
    const [alert, draft] = posts(slack);
    assert.strictEqual(alert.channel, INTERNAL);
    assert.strictEqual(
      alert.text,
      `<@${DESIGNER}> we haven't written in <#${CLIENT_CHANNEL}> for 25 hours. Draft update below. Edit it if needed, then send it to the client.`,
    );
    assert.strictEqual(draft.channel, INTERNAL);
    assert.strictEqual(draft.text, DRAFT, 'the draft stands alone, ready to copy');
    assert.strictEqual(draft.blocks, undefined);
    assert.match(JSON.stringify(alert.blocks), /"draft_edit"/, 'the alert has the Edit button');
    assert.strictEqual(alert.metadata.event_type, EVENT_TYPE);
  });

  it('says what to fill in when the answer to the client has a gap', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    const write = written({ now: LOGO, reply: "We're on the export and will share it by [add date]" });
    await checkAt(slack, '2026-12-22 13:00', { query: draftModel({ write }) });
    const [alert, draft] = posts(slack);
    assert.match(alert.text, /Draft update below\. It needs your input first: fill in \[add date\]\./);
    assert.match(draft.text, /^Hey team, quick update from our side\. We're on the export/);
  });

  it('dry run: only the test channel, with names as plain text', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    const conventions = conventionsOf({ dry_run: undefined });
    await checkAt(slack, '2026-12-22 13:00', { conventions });
    assert.deepStrictEqual(
      posts(slack).map((/** @type {any} */ p) => p.channel),
      [TEST_CHANNEL, TEST_CHANNEL],
    );
    assert.match(posts(slack)[0].text, /^@Fahad we haven't written in #acme-pixelup for 25 hours\./);
    for (const p of posts(slack)) assert.ok(!/<[@!#]/.test(p.text), p.text);
  });

  it('stays in the test channel, for the test clients, while the updates and recaps are live', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    await checkAt(slack, '2026-12-22 13:00', { conventions: conventionsOf({ alert_dry_run: true }) });
    assert.deepStrictEqual(
      posts(slack).map((/** @type {any} */ p) => p.channel),
      [TEST_CHANNEL, TEST_CHANNEL],
    );
    resetSilenceAlertMemory();
    const other = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    const conventions = conventionsOf({ alert_dry_run: true, test_clients: ['someone'] });
    assert.strictEqual((await checkAt(other, '2026-12-22 13:00', { conventions })).alerts.length, 0);
    assert.strictEqual(silenceSettings(conventions).dryRun, false, 'only the alerts are held back');
  });

  it('dry run with test_tags: still only the test channel, but people are tagged', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    await checkAt(slack, '2026-12-22 13:00', { conventions: conventionsOf({ dry_run: true, test_tags: true }) });
    const [alert, draft] = posts(slack);
    assert.ok(posts(slack).every((/** @type {any} */ p) => p.channel === TEST_CHANNEL));
    assert.match(alert.text, /^<@U[A-Z0-9]+> we haven't written in <#C[A-Z0-9]+> for 25 hours\./);
    assert.ok(!/<[@!]/.test(draft.text), 'the draft never tags anyone');
  });

  it('says so, with a link, when the client is waiting on us', async () => {
    const question = said(CONTACT, '2026-12-21 12:30', 'Can you send the logo files?');
    const thanks = said(CONTACT, '2026-12-21 12:31', 'Thanks!');
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [...history, question, thanks] });
    const classify = async (/** @type {any} */ { text }) => (text.includes('?') ? 'REQUEST' : 'NO_RESPONSE_NEEDED');
    /** @type {string[]} */
    const prompts = [];
    const query = modelSays(LOGO, (prompt) => prompts.push(prompt));
    const result = await checkAt(slack, '2026-12-22 13:00', { classify, query });
    assert.strictEqual(result.alerts[0].waiting, true);
    assert.match(
      posts(slack)[0].text,
      new RegExp(`for 25 hours, and Noah is waiting on us: <https://slack.example/p${question.ts}\\|`),
    );
    assert.match(prompts[0], /has not answered[\s\S]*Can you send the logo files\?/);
  });

  it('does not say the client is waiting when we spoke last', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    const classify = mock.fn(async () => 'QUESTION');
    const result = await checkAt(slack, '2026-12-22 13:00', { classify });
    assert.strictEqual(result.alerts[0].waiting, false);
    assert.strictEqual(classify.mock.callCount(), 0);
  });

  it('still alerts when no draft passes the checks, and says why', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    await checkAt(slack, '2026-12-22 13:00', { query: modelSays('The $500 logo is final') });
    assert.strictEqual(posts(slack).length, 1);
    assert.match(posts(slack)[0].text, /couldn't write a safe draft this time: it mentions money/);
  });

  it('still alerts, with a draft, when it cannot tell which earlier messages were updates', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    let asked = 0;
    const query = draftModel({
      write: written({ now: LOGO }),
      updates: () => {
        asked++;
        throw new Error('overloaded');
      },
    });
    await checkAt(slack, '2026-12-22 13:00', { query });
    assert.ok(asked > 0);
    assert.strictEqual(posts(slack).length, 2);
  });

  it('gives the model this client only: standup lines are filtered, and its own old alerts left out', async () => {
    const slack = fakeSlack({
      [CLIENT_CHANNEL]: history,
      [DAILY]: [said(DESIGNER, '2026-12-22 12:00', 'Items | Acme\n• Logo grid\nItems | Zenith\n• Secret rebrand')],
      [INTERNAL]: [
        said(DESIGNER, '2026-12-21 14:00', 'Logo is nearly there'),
        said(BOT, '2026-12-16 14:00', 'Hey Noah, an old draft', {
          metadata: { event_type: EVENT_TYPE, event_payload: {} },
        }),
      ],
    });
    slack.channels.push({ id: 'C0ZENITH01', name: 'zenith-internal', is_member: true });
    /** @type {string[]} */
    const prompts = [];
    const query = modelSays(LOGO, (prompt) => prompts.push(prompt));
    await checkAt(slack, '2026-12-22 13:00', { query });
    assert.match(prompts[0], /Logo grid/);
    assert.match(prompts[0], /Logo is nearly there/);
    assert.ok(!/Zenith|Secret rebrand|an old draft/.test(prompts[0]), prompts[0]);
  });

  it('asks the designer for one line when the sources show no work', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    await checkAt(slack, '2026-12-22 13:00', { query: draftModel({ write: written({}) }) });
    const [question, ...rest] = posts(slack);
    assert.strictEqual(rest.length, 0);
    assert.strictEqual(
      question.text,
      `<@${DESIGNER}> we haven't written in <#${CLIENT_CHANNEL}> for 25 hours. I found nothing for Acme today. What did you work on? One line is enough.`,
    );
    assert.strictEqual(question.metadata.event_payload.status, 'asking', 'a reply becomes a draft');
    assert.strictEqual(question.metadata.event_payload.by_hand, true, 'which the designer sends, never the bot');
  });

  it('sends nothing without deliver', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: history, [INTERNAL]: [NOTE] });
    const result = await checkAt(slack, '2026-12-22 13:00', { deliver: false });
    assert.strictEqual(result.alerts[0].draft, DRAFT);
    assert.strictEqual(posts(slack).length, 0);
  });
});

describe('never in a client channel', () => {
  /** @param {any} conventions @param {string} channelId @param {ReturnType<typeof fakeSlack>} [slack] */
  const post = (conventions, channelId, slack = fakeSlack({})) =>
    postToTeam({
      client: slack.client,
      conventions,
      settings: silenceSettings(conventions),
      channelId,
      text: 'hi',
      eventType: EVENT_TYPE,
      payload: {},
    }).then(
      () => ({ sent: posts(slack).length, error: '' }),
      (e) => ({ sent: posts(slack).length, error: e.message }),
    );

  it('blocks a post to a client channel, live or dry run', async () => {
    for (const dry_run of [true, false]) {
      const result = await post(conventionsOf({ dry_run }), CLIENT_CHANNEL);
      assert.strictEqual(result.sent, 0);
      assert.match(result.error, /it is a client channel/);
    }
  });

  it('blocks a client channel even when config lists it as a place to post', async () => {
    const conventions = conventionsOf();
    conventions.silence_alerts.clients.acme.client_channel = 'C0SOMEOTHR';
    conventions.silence_alerts.clients.acme.internal_channel = CLIENT_CHANNEL;
    assert.match((await post(conventions, CLIENT_CHANNEL)).error, /client-facing channel/);
    assert.match((await post(conventionsOf({ test_channel: CLIENT_CHANNEL }), CLIENT_CHANNEL)).error, /client channel/);
  });

  it('blocks channels that are unlisted, shared outside, renamed or unknown', async () => {
    assert.match((await post(conventionsOf(), DAILY)).error, /not a listed internal channel/);
    assert.match((await post(conventionsOf(), '')).error, /no channel/);

    const shared = fakeSlack({});
    shared.channels[1].is_ext_shared = true;
    assert.match((await post(conventionsOf(), INTERNAL, shared)).error, /shared outside/);

    const renamed = fakeSlack({});
    renamed.channels[1].name = 'acme-pixelup';
    assert.match((await post(conventionsOf(), INTERNAL, renamed)).error, /client-facing/);

    const gone = fakeSlack({});
    gone.channels.splice(1, 1);
    assert.match((await post(conventionsOf(), INTERNAL, gone)).error, /could not look it up/);
  });

  it('a dry run may only use the test channel', async () => {
    assert.match((await post(conventionsOf({ dry_run: true }), INTERNAL)).error, /dry run is on/);
    assert.deepStrictEqual(await post(conventionsOf({ dry_run: true }), TEST_CHANNEL), { sent: 1, error: '' });
    assert.deepStrictEqual(await post(conventionsOf(), INTERNAL), { sent: 1, error: '' });
  });

  it('checks the channel before writing a draft', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [said(DESIGNER, '2026-12-21 12:00', 'Sent the logo')] });
    slack.channels[1].is_ext_shared = true;
    const query = modelSays(LOGO);
    const result = await checkAt(slack, '2026-12-22 13:00', { query });
    assert.match(result.failed[0].reason, /shared outside/);
    assert.strictEqual(query.mock.callCount(), 0);
    await assert.rejects(
      assertPostTarget({
        client: slack.client,
        conventions: conventionsOf(),
        settings: silenceSettings(conventionsOf()),
        channelId: INTERNAL,
      }),
    );
  });
});

describe('setup', () => {
  it('reports listed channels the bot is not in, and Slack Connect channels nobody listed', async () => {
    const slack = fakeSlack({});
    slack.channels[1].is_member = false;
    slack.channels.push(
      { id: 'C0NEWCLNT1', name: 'newco-pixelup', is_member: true, is_ext_shared: true },
      { id: 'C0NOTAMEMB', name: 'other-pixelup', is_member: false, is_ext_shared: true },
    );
    assert.deepStrictEqual(await silenceCoverage({ client: slack.client, conventions: conventionsOf() }), {
      missing: [{ id: INTERNAL, label: "Acme's internal channel" }],
      unlisted: [{ id: 'C0NEWCLNT1', name: 'newco-pixelup' }],
    });
  });

  it('skips a client whose channel the bot is not in', async () => {
    const slack = fakeSlack({});
    slack.channels[0].is_member = false;
    assert.deepStrictEqual((await checkAt(slack, '2026-12-23 13:00')).skipped, [
      { key: 'acme', reason: 'the bot is not in #acme-pixelup' },
    ]);
  });

  it('the shipped config is valid, sends these alerts to the internal channels, and lists the clients', () => {
    const conventions = loadConventions({ path: './config/conventions.json', force: true });
    const settings = silenceSettings(conventions);
    assert.strictEqual(silenceSettings(alertConventions(conventions)).dryRun, false);
    assert.strictEqual(settings.testChannel, 'C0BH8R0NY1X');
    assert.deepStrictEqual(
      Object.values(settings.clients).map((c) => [c.name, c.client_channel, c.internal_channel, c.lead_designer]),
      [
        ['Greptile', 'C0A78HG8GUF', 'C0869LPU5QD', 'U0AFB7QV8S0'],
        ['Replay', 'C0BKTL02NEN', 'C0BKMCYLSSF', 'U0C4FAYV42J'],
        ['Reo', 'C0BLH4PK669', 'C0B6MVBRNQN', 'U09RW8P7M9T'],
        ['Autoresearch', 'C0C59HD9BAL', 'C0CFY4X07HN', 'U09EDJSU2F4'],
        ['Ultra', 'C0C9WUNR92Q', 'C0CBQTD6DFS', 'U0AFB7QV8S0'],
        ['Cypen', 'C0CD1HASQAH', 'C0CEXBZJV9N', 'U0A5CBCQWSY'],
        ['PvX', 'C0CGMU0Q1NJ', 'C0CFZLV4J3Z', 'U09RW8P7M9T'],
        ['Final', 'C0CJTL2GYGY', 'C0CL4CFDFDL', 'U0A5CBCQWSY'],
        ['Fuse', 'C0BK4EF712N', 'C0BKJHRFXPC', 'U0C4FAYV42J'],
        ['Shadeform', 'C0CMP0XU942', 'C0CN4GLQVPV', 'U0760QB4EGZ'],
        ['Abundant', 'C0CPM6DTLQN', 'C0CQVF6CWU9', 'U0AFB7QV8S0'],
        ['Chatbase', 'C0CTRRHHFUG', 'C0D0JABQ1DW', 'U0AFB7QV8S0'],
        ['Runware', 'C0CKW973PME', 'C0CK3F2DW4C', 'U09EDJSU2F4'],
      ],
    );
    // On pause (Arjun, 2026-12-24). Greptile's subscription is a passive one.
    const paused = Object.keys(settings.clients).filter((key) => !settings.clients[key].active);
    assert.deepStrictEqual(paused, ['greptile', 'fuse', 'shadeform']);
    loadConventions({ force: true });
  });

  it('only an exact false turns dry run off', () => {
    for (const dry_run of [undefined, true, null, 0, 'false']) {
      assert.strictEqual(silenceSettings(conventionsOf({ dry_run })).dryRun, true, String(dry_run));
    }
    assert.strictEqual(silenceSettings(conventionsOf({ dry_run: false })).dryRun, false);
  });

  it('config validation stops mistakes at startup', () => {
    /** @param {(sa: any) => void} change */
    const problemsWith = (change) => {
      const data = structuredClone(loadConventions());
      data.silence_alerts = conventionsOf().silence_alerts;
      data.client_sends = { ...data.client_sends, live_clients: [] }; // It names the shipped clients.
      change(data.silence_alerts);
      try {
        validateConventions(data);
        return '';
      } catch (e) {
        return /** @type {Error} */ (e).message;
      }
    };
    assert.strictEqual(
      problemsWith(() => {}),
      '',
    );
    assert.match(
      problemsWith((sa) => {
        sa.clients.acme.internal_channel = CLIENT_CHANNEL;
      }),
      /internal_channel is a client channel/,
    );
    assert.match(
      problemsWith((sa) => {
        sa.test_channel = CLIENT_CHANNEL;
      }),
      /test_channel is a client channel/,
    );
    assert.match(
      problemsWith((sa) => {
        sa.pause_dates = ['25-12-2026'];
      }),
      /invalid date/,
    );
    assert.match(
      problemsWith((sa) => {
        sa.dry_run = 'no';
        sa.alert_dry_run = 'yes';
        sa.test_tags = 'yes';
      }),
      /\.dry_run must be a boolean[\s\S]*alert_dry_run must be a boolean[\s\S]*test_tags must be a boolean/,
    );
    assert.match(
      problemsWith((sa) => {
        delete sa.clients.acme.lead_designer;
      }),
      /lead_designer must be a Slack user ID/,
    );
  });
});
