import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

import { loadConventions, validateConventions } from '../../config/index.js';
import {
  coveredPeriod,
  duePhase,
  runProgressUpdates,
  runUpdateReminders,
  updateSettings,
  weekOrPeriod,
} from '../../schedules/progress-updates.js';
import { resetSilenceAlertMemory, runSilenceCheck } from '../../schedules/silence-alert.js';
import { isLastCheck } from '../fixtures/draft-model.js';
import {
  BOT,
  CLIENT_CHANNEL,
  CONTACT,
  conventionsOf,
  DAILY,
  DESIGNER,
  fakeSlack,
  INTERNAL,
  ist,
  OTHER_BOT,
  said,
  TEST_CHANNEL,
} from '../fixtures/fake-slack.js';

const quiet = { info() {}, error() {} };
const ON = { enabled: true };
const FILES = 'https://drive.example/logo';
const PROOF = 'Fahad (PIXELUP), standup: ticked';
const LOGO = {
  work: 'Logo',
  proof: PROOF,
  who: 'pixelup',
  state: 'done',
  text: 'Final files exported',
  links: [{ words: 'final files', url: FILES }],
};
const ANSWER = {
  items: [
    LOGO,
    { work: 'Homepage', proof: PROOF, who: 'pixelup', state: 'done', text: 'Hero finished' },
    {
      work: 'Pricing page',
      proof: PROOF,
      who: 'pixelup',
      state: 'next',
      text: 'Pricing page once the hero is approved.',
    },
  ],
};
const FRIDAY_UPDATE = said(DESIGNER, '2026-12-18 18:00', `UPDATE: brand guide shared, logo next. <${FILES}|Files>`);

/**
 * A model that calls a message a progress update when it says "UPDATE", and always writes the same draft.
 * @param {() => void} [during] - Runs while the draft is being written.
 */
const model = (during = () => {}) =>
  mock.fn(async function* (/** @type {any} */ { prompt, options }) {
    /** @type {unknown} */
    let answer = ANSWER;
    if (options.systemPrompt.includes('Say which of them are')) {
      const listed = [...prompt.matchAll(/Message (\d+):\n(.*)/g)];
      answer = { updates: listed.filter((m) => m[2].includes('UPDATE')).map((m) => Number(m[1])) };
    } else if (isLastCheck(options)) answer = { fixes: [] };
    else during();
    yield { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(answer) }] } };
  });
/** The prompt the draft was written from. @param {ReturnType<typeof model>} query */
const draftPrompt = (query) =>
  query.mock.calls
    .map((c) => c.arguments[0])
    .filter(({ options }) => !options.systemPrompt.includes('Say which of them are') && !isLastCheck(options))
    .at(-1)?.prompt || '';

/** @param {ReturnType<typeof fakeSlack>} slack @param {string} when @param {Record<string, any>} [over] */
function draftAt(slack, when, over = {}) {
  slack.clock.now = ist(when);
  return runProgressUpdates({
    client: slack.client,
    logger: quiet,
    conventions: conventionsOf({}, ON),
    now: () => slack.clock.now,
    query: /** @type {any} */ (model()),
    getView: async () => {
      throw new Error('no dashboard');
    },
    ...over,
  });
}
/** @param {ReturnType<typeof fakeSlack>} slack @param {string} when @param {Record<string, any>} [over] */
function remindAt(slack, when, over = {}) {
  slack.clock.now = ist(when);
  return runUpdateReminders({
    client: slack.client,
    logger: quiet,
    conventions: conventionsOf({}, ON),
    now: () => slack.clock.now,
    query: /** @type {any} */ (model()),
    ...over,
  });
}
/** @param {ReturnType<typeof fakeSlack>} slack */
const posts = (slack) => slack.client.chat.postMessage.mock.calls.map((/** @type {any} */ c) => c.arguments[0]);

beforeEach(() => resetSilenceAlertMemory());

describe('when updates go out', () => {
  const settings = { timezone: 'Asia/Kolkata', pauseDates: new Set(['2026-12-25']) };
  const schedule = updateSettings(conventionsOf({}, ON));
  /** @param {string} when */
  const due = (when) => duePhase(ist(when), schedule, settings);

  it('drafts from 9 PM on Tuesday and Friday, and catches up until midnight', () => {
    assert.strictEqual(due('2026-12-22 20:59'), null);
    assert.deepStrictEqual(due('2026-12-22 21:00'), { phase: 'drafts', dateKey: '2026-12-22' });
    assert.strictEqual(due('2026-12-18 23:59')?.phase, 'drafts');
    assert.strictEqual(due('2026-12-23 21:00'), null, 'a Wednesday');
    assert.strictEqual(due('2026-12-25 21:00'), null, 'pause date');
  });

  it('follows up from midnight, about the day that just ended, and not all night', () => {
    assert.deepStrictEqual(due('2026-12-23 00:00'), { phase: 'reminder', dateKey: '2026-12-22' });
    assert.deepStrictEqual(due('2026-12-19 01:59'), { phase: 'reminder', dateKey: '2026-12-18' });
    assert.strictEqual(due('2026-12-23 02:00'), null);
    assert.strictEqual(due('2026-12-22 00:00'), null, 'Monday had no update');
    assert.strictEqual(due('2026-12-26 00:00'), null, 'nothing went out on the pause date');
  });

  it('has nothing due at midnight when the follow-up is off, and still drafts until then', () => {
    const off = updateSettings(conventionsOf({}, { ...ON, reminder: false }));
    assert.strictEqual(duePhase(ist('2026-12-22 23:59'), off, settings)?.phase, 'drafts');
    for (const when of ['2026-12-23 00:00', '2026-12-23 01:59']) {
      assert.strictEqual(duePhase(ist(when), off, settings), null, when);
    }
  });

  it('does nothing unless switched on', () => {
    const off = updateSettings(conventionsOf({}, { enabled: false }));
    assert.strictEqual(duePhase(ist('2026-12-22 21:00'), off, settings), null);
  });
});

describe('what an update covers', () => {
  const schedule = updateSettings(conventionsOf({}, ON));
  /** @param {string} now @param {string[] | null} sent @param {string[]} [paused] */
  const since = (now, sent, paused = []) =>
    coveredPeriod({
      nowMs: ist(now),
      updates: sent?.map((when) => said(DESIGNER, when, 'UPDATE')),
      settings: { timezone: 'Asia/Kolkata', pauseDates: new Set(paused) },
      schedule,
    });

  it('is the last update day, by name, even when that update went out after midnight', () => {
    assert.strictEqual(since('2026-12-22 21:00', ['2026-12-18 18:00']).label, 'Friday');
    assert.strictEqual(since('2026-12-22 21:00', ['2026-12-19 02:30']).label, 'Friday');
    assert.strictEqual(since('2026-12-25 21:00', ['2026-12-23 02:15']).label, 'Tuesday');
    assert.strictEqual(since('2026-12-22 21:00', ['2026-12-18 18:00']).sinceMs, ist('2026-12-18 18:00'));
  });

  it('gives the real date when that update was missed', () => {
    assert.strictEqual(since('2026-12-22 21:00', ['2026-12-15 21:41']).label, 'Tue Dec 15');
    assert.strictEqual(since('2026-12-22 21:00', ['2026-12-15 21:41', '2026-12-21 23:53']).label, 'Mon Dec 21');
  });

  it('gives a date when the day before was a pause date, since the weekday would be ambiguous', () => {
    assert.strictEqual(since('2026-12-29 21:00', ['2026-12-22 18:00'], ['2026-12-25']).label, 'Tue Dec 22');
  });

  it('falls back to the last update day when updates could not be told apart', () => {
    const period = since('2026-12-22 21:00', null);
    assert.deepStrictEqual([period.label, period.sinceMs, period.last], ['Friday', ist('2026-12-18 00:00'), null]);
  });
});

describe("Friday's look back", () => {
  /** @param {string} now @param {string} from */
  const covers = (now, from) => {
    const period = { sinceMs: ist(from), label: 'Tuesday', last: null };
    const { sinceMs, label, week } = weekOrPeriod({ nowMs: ist(now), period, timezone: 'Asia/Kolkata' });
    return [sinceMs, label, week];
  };

  it('reads from Monday on, also when an update went out on Tuesday', () => {
    assert.deepStrictEqual(covers('2026-12-25 21:00', '2026-12-22 21:40'), [ist('2026-12-21 00:00'), 'Monday', true]);
  });

  it('reads from the last update when that is older, and any other day stays as it is', () => {
    assert.deepStrictEqual(covers('2026-12-25 21:00', '2026-12-18 21:40'), [ist('2026-12-18 21:40'), 'Tuesday', true]);
    assert.deepStrictEqual(covers('2026-12-25 21:00', '2026-12-21 01:00')[0], ist('2026-12-21 01:00'), 'sent late');
    assert.deepStrictEqual(covers('2026-12-22 21:00', '2026-12-21 21:40'), [ist('2026-12-21 21:40'), 'Tuesday', false]);
  });

  it('is told as the week', async () => {
    const slack = fakeSlack({
      [CLIENT_CHANNEL]: [said(DESIGNER, '2026-12-22 21:30', `UPDATE: logo sent. <${FILES}|Files>`)],
      [INTERNAL]: [
        said(DESIGNER, '2026-12-20 11:00', 'weekend note'),
        said(DESIGNER, '2026-12-21 11:00', 'hero is finished'),
      ],
    });
    const query = model();
    const { drafts } = await draftAt(slack, '2026-12-25 21:00', { query });
    assert.match(drafts[0].draft, /^\*Acme update \| Fri, Dec 25\*\n\n\*Done this week\*\n/);
    assert.match(drafts[0].draft, /^\*First next week\*$/m);
    assert.ok(draftPrompt(query).includes('hero is finished') && !draftPrompt(query).includes('weekend note'));
    assert.strictEqual(drafts[0].since, 'Monday');
    assert.ok(drafts[0].sources.every((s) => s.endsWith(`← ${PROOF}`)));
  });
});

describe('posting the drafts', () => {
  it('posts two messages in the internal channel: the note to the designer, then the draft alone', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    const result = await draftAt(slack, '2026-12-22 21:00');
    assert.deepStrictEqual(result.failed, []);
    const [ready, draft, ...rest] = posts(slack);
    assert.strictEqual(rest.length, 0);
    assert.deepStrictEqual([ready.channel, draft.channel], [INTERNAL, INTERNAL]);
    assert.strictEqual(
      ready.text,
      `<@${DESIGNER}> Tuesday update for <#${CLIENT_CHANNEL}> is ready. Check it, edit it if needed, then send it to the client.`,
    );
    assert.ok(
      draft.text.startsWith(
        `*Acme update | Tue, Dec 22*\n\n*Done since Friday*\n• *Logo:* <${FILES}|Final files> exported :white_check_mark:\n`,
      ),
    );
    assert.ok(draft.text.endsWith('*Need from you:* Nothing right now'));
  });

  it('in a dry run posts only in the test channel, with names as plain text', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    await draftAt(slack, '2026-12-22 21:00', { conventions: conventionsOf({ dry_run: true }, ON) });
    assert.ok(posts(slack).length === 2 && posts(slack).every((/** @type {any} */ p) => p.channel === TEST_CHANNEL));
    assert.match(posts(slack)[0].text, /^@Fahad Tuesday update for #acme-pixelup is ready\./);
    assert.ok(posts(slack).every((/** @type {any} */ p) => !/<[@#!]/.test(p.text)));
    assert.match(JSON.stringify(posts(slack)[0].blocks), /"draft_edit"/, 'the note has the Edit button');
    assert.strictEqual(posts(slack)[1].blocks, undefined, 'the draft stands alone, ready to copy');
  });

  it('tags the designer for real in the test channel once test_tags is on', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    const conventions = conventionsOf({ dry_run: true, test_tags: true }, ON);
    await draftAt(slack, '2026-12-22 21:00', { conventions });
    assert.ok(posts(slack).every((/** @type {any} */ p) => p.channel === TEST_CHANNEL));
    assert.match(posts(slack)[0].text, /^<@U[A-Z0-9]+> Tuesday update for <#C[A-Z0-9]+> is ready\./);
    assert.ok(!/<[@!]/.test(posts(slack)[1].text), 'the draft never tags anyone');
  });

  it('posts once a day, whatever restarts in between', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    await draftAt(slack, '2026-12-22 21:00');
    const again = await draftAt(slack, '2026-12-22 18:30');
    assert.match(again.skipped[0].reason, /already got the draft/);
    assert.strictEqual(posts(slack).length, 2);
    await draftAt(slack, '2026-12-25 21:00');
    assert.strictEqual(posts(slack).length, 4, 'the next update day is a new draft');
  });

  it('posts nothing when it cannot read what was already posted', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    const { history } = slack.client.conversations;
    slack.client.conversations.history = mock.fn(async (/** @type {any} */ args) => {
      if (args.channel === INTERNAL) throw new Error('ratelimited');
      return history(args);
    });
    const result = await draftAt(slack, '2026-12-22 21:00');
    assert.match(result.failed[0].reason, /ratelimited/);
    assert.strictEqual(posts(slack).length, 0);
  });

  it('skips a client that already got an update that day', async () => {
    const sent = said(DESIGNER, '2026-12-22 15:04', 'UPDATE: homepage is done, pricing is next.');
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE, sent] });
    const result = await draftAt(slack, '2026-12-22 21:00');
    assert.match(result.skipped[0].reason, /already sent an update/);
    assert.strictEqual(posts(slack).length, 0);
  });

  it('does not count a thread reply, a remark, or an update the client or a bot wrote', async () => {
    const question = said(CONTACT, '2026-12-22 12:00', 'UPDATE us on the logo?');
    const slack = fakeSlack({
      [CLIENT_CHANNEL]: [
        FRIDAY_UPDATE,
        question,
        said(DESIGNER, '2026-12-22 12:33', 'UPDATE: will do!', { thread_ts: question.ts }),
        said(DESIGNER, '2026-12-22 13:00', 'Thanks!'),
        said(OTHER_BOT, '2026-12-22 14:00', 'UPDATE from a bot', { bot_id: 'B1' }),
      ],
    });
    assert.strictEqual((await draftAt(slack, '2026-12-22 21:00')).drafts.length, 1);
  });

  it('looks again before posting, in case the update went out while it was writing', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    const query = model(() => {
      slack.store[CLIENT_CHANNEL].push(said(DESIGNER, '2026-12-22 17:01', 'UPDATE: all done.'));
    });
    const result = await draftAt(slack, '2026-12-22 17:02', { query });
    assert.match(result.skipped[0].reason, /while the draft was being written/);
    assert.strictEqual(posts(slack).length, 0);
  });

  it('writes from what came after the last update, and only the standup lines about this client', async () => {
    const slack = fakeSlack({
      [CLIENT_CHANNEL]: [said(CONTACT, '2026-12-17 10:00', 'old news'), FRIDAY_UPDATE],
      [INTERNAL]: [said(DESIGNER, '2026-12-21 11:00', 'hero is finished')],
      [DAILY]: [
        said(DESIGNER, '2026-12-21 10:00', 'Acme: exported the logo\nCypen: secret thing'),
        said(DESIGNER, '2026-12-16 10:00', 'Acme: stale line'),
      ],
    });
    const query = model();
    await draftAt(slack, '2026-12-22 21:00', { query });
    const prompt = draftPrompt(query);
    for (const wanted of ['hero is finished', 'exported the logo', 'brand guide shared']) {
      assert.ok(prompt.includes(wanted), wanted);
    }
    for (const unwanted of ['old news', 'stale line']) assert.ok(!prompt.includes(unwanted), unwanted);
  });

  it('asks the designer to write it when no draft passes the checks', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    const query = mock.fn(async function* (/** @type {any} */ { options }) {
      const finding = options.systemPrompt.includes('Say which of them are');
      const answer = finding
        ? { updates: [1] }
        : { items: [LOGO, { work: 'x', proof: PROOF, who: 'client', state: 'next', text: 'Pay the invoice' }] };
      yield { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(answer) }] } };
    });
    await draftAt(slack, '2026-12-22 21:00', { query });
    assert.strictEqual(posts(slack).length, 1);
    assert.match(posts(slack)[0].text, /couldn't write a safe draft this time: it mentions money/);
  });

  it('never posts in a client channel, even when config points there', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    const conventions = conventionsOf({}, ON);
    conventions.silence_alerts.clients.acme.internal_channel = CLIENT_CHANNEL;
    const result = await draftAt(slack, '2026-12-22 21:00', { conventions });
    assert.match(result.failed[0].reason, /client channel/);
    assert.strictEqual(posts(slack).length, 0);
  });
});

describe('replaying a past day', () => {
  it('reads nothing written after that moment, and leaves the dashboard out', async () => {
    const thread = said(CONTACT, '2026-12-22 12:00', 'Can we see it?');
    const slack = fakeSlack({
      [CLIENT_CHANNEL]: [
        FRIDAY_UPDATE,
        thread,
        said(DESIGNER, '2026-12-22 23:00', 'late reply', { thread_ts: thread.ts }),
        said(DESIGNER, '2026-12-23 00:35', 'UPDATE: sent after midnight'),
      ],
      [INTERNAL]: [said(DESIGNER, '2026-12-22 21:30', 'evening note')],
      [DAILY]: [said(DESIGNER, '2026-12-23 10:00', 'Acme: next day work')],
    });
    const query = model();
    const getView = mock.fn();
    const asOf = ist('2026-12-22 21:00');
    const conventions = { ...conventionsOf({ dry_run: true }, ON), dashboard_sync: { projects: { acme: {} } } };
    slack.clock.now = ist('2026-12-23 14:00');
    const result = await runProgressUpdates({
      client: slack.client,
      logger: quiet,
      conventions,
      asOf,
      query: /** @type {any} */ (query),
      getView: /** @type {any} */ (getView),
    });
    assert.strictEqual(result.drafts.length, 1);
    assert.match(result.drafts[0].draft, /^\*Acme update \| Tue, Dec 22\*/);
    for (const later of ['late reply', 'sent after midnight', 'evening note', 'next day work']) {
      assert.ok(!draftPrompt(query).includes(later), later);
    }
    assert.strictEqual(getView.mock.callCount(), 0);
  });
});

describe('the midnight follow-up', () => {
  it("replies once in the draft's thread and tags the designer", async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    await draftAt(slack, '2026-12-22 21:00');
    const draftTs = slack.store[INTERNAL].at(-1).ts;
    await remindAt(slack, '2026-12-23 00:00');
    const reminder = posts(slack).at(-1);
    assert.deepStrictEqual([posts(slack).length, reminder.channel, reminder.thread_ts], [3, INTERNAL, draftTs]);
    assert.strictEqual(
      reminder.text,
      `<@${DESIGNER}> the Tuesday update hasn't gone out in <#${CLIENT_CHANNEL}> yet. Please check the draft above and send it.`,
    );
    assert.match((await remindAt(slack, '2026-12-23 01:00')).skipped[0].reason, /already reminded/);
    assert.strictEqual(posts(slack).length, 3);
  });

  it('stays quiet once the update has gone out, and not for any other message', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    await draftAt(slack, '2026-12-22 21:00');
    const chat = [said(CONTACT, '2026-12-22 22:00', 'Hello?'), said(DESIGNER, '2026-12-22 22:05', 'Hi, one moment')];
    slack.store[CLIENT_CHANNEL].push(...chat);
    assert.strictEqual((await remindAt(slack, '2026-12-23 00:00', { deliver: false })).reminders.length, 1);
    slack.store[CLIENT_CHANNEL].push(said(DESIGNER, '2026-12-22 23:30', 'UPDATE: logo done'));
    assert.match((await remindAt(slack, '2026-12-23 00:00')).skipped[0].reason, /gone out/);
  });

  it('takes any message for the update when it cannot tell them apart', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    await draftAt(slack, '2026-12-22 21:00');
    const query = /** @type {any} */ (
      mock.fn(() => {
        throw new Error('overloaded');
      })
    );
    assert.strictEqual((await remindAt(slack, '2026-12-23 00:00', { query, deliver: false })).reminders.length, 1);
    slack.store[CLIENT_CHANNEL].push(said(DESIGNER, '2026-12-22 23:30', 'Here it is'));
    assert.match((await remindAt(slack, '2026-12-23 00:00', { query })).skipped[0].reason, /gone out/);
  });

  it('does not follow up about a client that got no draft', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    assert.match((await remindAt(slack, '2026-12-23 00:00')).skipped[0].reason, /no draft/);
  });

  it('in a dry run pings nobody', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    const conventions = conventionsOf({ dry_run: true }, ON);
    await draftAt(slack, '2026-12-22 21:00', { conventions });
    await remindAt(slack, '2026-12-23 00:00', { conventions });
    const reminder = posts(slack).at(-1);
    assert.strictEqual(reminder.channel, TEST_CHANNEL);
    assert.match(reminder.text, /^@Fahad the Tuesday update hasn't gone out in #acme-pixelup yet/);
  });
});

describe('living with the silence alert', () => {
  /** @param {ReturnType<typeof fakeSlack>} slack @param {string} when @param {any} conventions */
  const silenceAt = (slack, when, conventions) => {
    slack.clock.now = ist(when);
    return runSilenceCheck({
      client: slack.client,
      logger: quiet,
      conventions,
      now: () => slack.clock.now,
      deliver: false,
      query: /** @type {any} */ (model()),
      classify: async () => 'NO_RESPONSE_NEEDED',
      getView: async () => {
        throw new Error('no dashboard');
      },
    });
  };

  it('holds silence alerts all day on update days, but not on other days', async () => {
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    for (const when of ['2026-12-22 12:00', '2026-12-22 20:00']) {
      const { alerts, skipped } = await silenceAt(slack, when, conventionsOf({}, ON));
      assert.strictEqual(alerts.length, 0, when);
      assert.match(skipped[0].reason, /main update day/);
    }
    assert.strictEqual((await silenceAt(slack, '2026-12-23 12:00', conventionsOf({}, ON))).alerts.length, 1);
    assert.strictEqual((await silenceAt(slack, '2026-12-22 12:00', conventionsOf())).alerts.length, 1, 'updates off');
  });

  it('reads each thread to its end, with the name and side of everyone in it', async () => {
    // Asked long before the last update, and settled after it.
    const request = said(CONTACT, '2026-12-12 08:00', 'Can you make the security images?');
    const inThread = { thread_ts: request.ts };
    const slack = fakeSlack({
      [CLIENT_CHANNEL]: [
        request,
        said(DESIGNER, '2026-12-14 13:00', `<@${CONTACT}> we will try`, inThread),
        FRIDAY_UPDATE,
        said(DESIGNER, '2026-12-19 10:00', 'Can you send the copy?'),
        said(CONTACT, '2026-12-19 11:00', 'All good, the images are complete', inThread),
      ],
    });
    const query = model();
    await draftAt(slack, '2026-12-22 21:00', { query });
    const prompt = draftPrompt(query);
    assert.ok(
      prompt.includes(
        [
          '[sat 2026-12-12 08:00] Noah Smith (client): Can you make the security images?',
          '    ↳ [mon 2026-12-14 13:00] Fahad Khan (PIXELUP): Noah Smith (client) we will try',
          '    ↳ [sat 2026-12-19 11:00] Noah Smith (client): All good, the images are complete',
        ].join('\n'),
      ),
      prompt,
    );
    assert.ok(prompt.includes('Fahad Khan (PIXELUP): Can you send the copy?'));
    assert.ok(!/<@/.test(prompt), 'no bare IDs, which do not say whose side someone is on');
  });

  it('gives a date only when the client was given it, and asks the designer to confirm any other', async () => {
    const answer = {
      items: [
        LOGO,
        { work: 'Site', proof: PROOF, who: 'pixelup', state: 'next', text: "We'll share the site before Dec 25" },
        { work: 'Blog', proof: PROOF, who: 'pixelup', state: 'next', text: "We'll share the blog on Dec 29" },
      ],
    };
    const query = mock.fn(async function* (/** @type {any} */ { options }) {
      const finding = options.systemPrompt.includes('Say which of them are');
      const text = JSON.stringify(finding ? { updates: [1] } : isLastCheck(options) ? { fixes: [] } : answer);
      yield { type: 'assistant', message: { content: [{ type: 'text', text }] } };
    });
    const slack = fakeSlack({
      [CLIENT_CHANNEL]: [
        FRIDAY_UPDATE,
        said(DESIGNER, '2026-12-21 10:00', 'You will get the blog next Tuesday, Dec 29'),
      ],
      [INTERNAL]: [said(DESIGNER, '2026-12-21 11:00', 'share the site before 25th')],
    });
    await draftAt(slack, '2026-12-22 21:00', { query });
    const [ready, draft] = posts(slack);
    assert.match(draft.text, /^• We'll share the site before \[confirm date\]$/m);
    assert.match(draft.text, /^• We'll share the blog on Dec 29$/m);
    assert.match(
      ready.text,
      /is below\. It needs your input first: fill in \[confirm date\]\. \[confirm date\] is a date I only found in our internal channels\. Then send it to the client\.$/,
    );
  });

  it('asks for one line instead when the sources show no work, once a day', async () => {
    const query = mock.fn(async function* (/** @type {any} */ { options }) {
      const text = options.systemPrompt.includes('Say which of them are') ? '{"updates":[1]}' : '{"items":[]}';
      yield { type: 'assistant', message: { content: [{ type: 'text', text }] } };
    });
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE] });
    await draftAt(slack, '2026-12-22 21:00', { query });
    const [question, ...rest] = posts(slack);
    assert.strictEqual(rest.length, 0);
    assert.strictEqual(
      question.text,
      `<@${DESIGNER}> I found nothing for Acme today. What did you work on? One line is enough.`,
    );
    assert.strictEqual(question.metadata.event_payload.status, 'asking', 'a reply becomes a draft');
    assert.strictEqual(question.metadata.event_payload.by_hand, true, 'which the designer sends, never the bot');
    assert.match((await draftAt(slack, '2026-12-22 21:10', { query })).skipped[0].reason, /already got the draft/);
  });

  it('never reads its own drafts as something the team said, whichever feature posted them', async () => {
    const own = said(BOT, '2026-12-21 12:00', 'an unsent draft', {
      metadata: { event_type: 'client_silence_alert', event_payload: {} },
    });
    const slack = fakeSlack({ [CLIENT_CHANNEL]: [FRIDAY_UPDATE], [INTERNAL]: [own] });
    const query = model();
    await draftAt(slack, '2026-12-22 21:00', { query });
    assert.ok(!draftPrompt(query).includes('an unsent draft'));
  });
});

describe('progress_updates settings', () => {
  /** @param {any} progress_updates @param {any} [over] */
  const problemsWith = (progress_updates, over = {}) => {
    try {
      validateConventions({ ...structuredClone(loadConventions()), progress_updates, ...over });
      return '';
    } catch (e) {
      return /** @type {Error} */ (e).message;
    }
  };

  it('accepts the shipped settings, which are on and live', () => {
    const conventions = loadConventions();
    assert.strictEqual(problemsWith(conventions.progress_updates), '');
    assert.strictEqual(conventions.progress_updates?.enabled, true);
    assert.strictEqual(conventions.silence_alerts?.dry_run, false);
  });

  it('refuses bad times and days, a missing client list, and settings kept in the wrong place', () => {
    assert.match(problemsWith({ days: ['someday'] }), /invalid day/);
    assert.match(problemsWith({ hour: 25 }), /hour/);
    assert.match(problemsWith({ hour: 17, reminder_hour: 17 }), /reminder_hour must be after hour/);
    assert.match(problemsWith({ reminder: 'no' }), /progress_updates\.reminder must be a boolean/);
    assert.match(problemsWith({ dry_run: false }), /belongs in silence_alerts/);
    assert.match(problemsWith(ON, { silence_alerts: undefined }), /needs silence_alerts/);
  });
});
