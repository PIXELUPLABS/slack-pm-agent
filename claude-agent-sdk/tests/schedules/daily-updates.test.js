import assert from 'node:assert';
import { beforeEach, describe, it } from 'node:test';

import { layOutDaily } from '../../agent/daily-draft.js';
import { approveDraft, handleReplies, openDrafts } from '../../approvals/draft-thread.js';
import { resetCallRecapMemory } from '../../schedules/call-recaps.js';
import { runDailyUpdates } from '../../schedules/daily-updates.js';
import { SENT_EVENT } from '../../schedules/draft-pipeline.js';
import { nextUpdateDay } from '../../schedules/progress-updates.js';
import { runSilenceCheck } from '../../schedules/silence-alert.js';
import { draftModel, LOGO_LINK, written } from '../fixtures/draft-model.js';
import {
  CLIENT_CHANNEL,
  CONTACT,
  conventionsOf,
  DAILY,
  DESIGNER,
  fakeSlack,
  INTERNAL,
  ist,
  said,
  TEST_CHANNEL,
  tsOf,
} from '../fixtures/fake-slack.js';

const FIREFLIES = 'C0FIREFLIE';
const quiet = { info() {}, error() {} };

/** @param {Record<string, any>} [over] @param {string[]} [live] @returns {any} */
function conventionsWith(over = {}, live = ['acme']) {
  const c = conventionsOf(over, { enabled: true });
  c.silence_alerts.clients.acme.email_domains = ['acme.com'];
  return {
    ...c,
    daily_updates: { enabled: true },
    client_sends: { live_clients: live, approvers: [] },
    meeting_transcripts: { channel_id: FIREFLIES, internal_email_domains: ['pixelup.in'] },
  };
}

const TUESDAY = said(
  DESIGNER,
  '2026-12-22 21:30',
  `UPDATE: the landing page is in review. <${LOGO_LINK}|The logo> too.`,
);
const WORK = said(DESIGNER, '2026-12-23 15:00', 'The logo is final, starting on the homepage.');

/** @param {Record<string, any[]>} [messages] */
function workspace(messages = {}) {
  const slack = fakeSlack({ [CLIENT_CHANNEL]: [TUESDAY], [INTERNAL]: [WORK], [FIREFLIES]: [], ...messages });
  slack.channels.push({ id: FIREFLIES, name: 'meeting-transcripts', is_member: true });
  return slack;
}

/** @param {ReturnType<typeof workspace>} slack @param {string} when @param {Record<string, any>} [over] */
function draftAt(slack, when, over = {}) {
  slack.clock.now = ist(when);
  return runDailyUpdates({
    client: slack.client,
    logger: quiet,
    conventions: conventionsWith(),
    now: () => slack.clock.now,
    query: draftModel(),
    ...over,
  });
}
/** @param {ReturnType<typeof workspace>} slack @returns {any[]} */
const posts = (slack) => slack.client.chat.postMessage.mock.calls.map((/** @type {any} */ c) => c.arguments[0]);
/** The question the writer was asked. @param {any} query @returns {string} */
const asked = (query) =>
  query.mock.calls
    .map((/** @type {any} */ c) => c.arguments[0])
    .find((/** @type {any} */ a) => a.options.systemPrompt.includes('at the end of a day'))?.prompt || '';

beforeEach(() => resetCallRecapMemory());

describe('the words', () => {
  const lines = {
    moved: ['The logo is final.'],
    next: ["Next, we're on the homepage."],
    need: ['We need the copy from you.'],
    workingOn: '',
  };

  it('is one short line for everything that moved, what is next and what we need, with no headings', () => {
    assert.strictEqual(
      layOutDaily({ ...lines, moved: ['The logo is final.', 'The icons are drawn.'] }, 'Friday'),
      "Hey team, quick update:\n• The logo is final.\n• The icons are drawn.\n• Next, we're on the homepage.\n• We need the copy from you.",
    );
  });

  it('says "Next" once', () => {
    const next = ["Next, we're on the homepage.", "Next, we're adding icons.", "Next, we'll test it."];
    assert.strictEqual(
      layOutDaily({ ...lines, moved: ['Done.'], next, need: [] }, 'Friday'),
      "Hey team, quick update:\n• Done.\n• Next, we're on the homepage.\n• We're also adding icons.\n• We'll also test it.",
    );
  });

  it('says what we are still on when nothing moved, and when the next full update is', () => {
    const none = { ...lines, moved: [], next: [], need: [] };
    assert.strictEqual(
      layOutDaily({ ...none, workingOn: 'the homepage.' }, 'Friday'),
      "Hey team, quick one: we're still working on the homepage. Next full update is on Friday.",
    );
    assert.strictEqual(layOutDaily(none, 'Friday'), '');
  });

  it('knows the next full update day, skipping pause dates', () => {
    const day = (/** @type {string} */ when, over = {}) => nextUpdateDay(ist(when), conventionsWith(over));
    assert.strictEqual(day('2026-12-21 21:00'), 'Tuesday');
    assert.strictEqual(day('2026-12-23 21:00'), 'Friday');
    assert.strictEqual(day('2026-12-24 21:00', { pause_dates: ['2026-12-25'] }), 'Tuesday');
  });
});

describe('who gets a draft', () => {
  it('posts one in the internal channel, tagging the designer, for approval', async () => {
    const slack = workspace();
    assert.deepStrictEqual((await draftAt(slack, '2026-12-23 21:00')).failed, []);
    const [draft, ...rest] = posts(slack);
    assert.strictEqual(rest.length, 0);
    assert.strictEqual(draft.channel, INTERNAL);
    assert.match(
      draft.text,
      new RegExp(`^<@${DESIGNER}> here's today's update for <#${CLIENT_CHANNEL}>\\. Reply in this thread`),
    );
    assert.strictEqual(
      draft.metadata.event_payload.text,
      `Hey team, quick update:\n• The <${LOGO_LINK}|logo> is final.\n• Next, we're on the homepage.`,
    );
  });

  it('asks for a link when finished work has none, and holds the draft until then', async () => {
    const slack = workspace();
    await draftAt(slack, '2026-12-23 21:00', {
      query: draftModel({ write: written({ done: ['The icons are drawn.'] }) }),
    });
    const [draft] = posts(slack);
    assert.strictEqual(draft.metadata.event_payload.text, 'Hey team, quick update:\n• The icons are drawn [add link].');
    assert.match(draft.text, /<#C0ACMECLNT>\. It still needs a link: reply with it, or tell me there isn't one\.$/);
    assert.ok(!JSON.stringify(draft.blocks).includes('Approve and send'));
  });

  it('knows links from before the last update, and never one from a message with a password', async () => {
    const icons = 'https://figma.com/design/icons';
    const slack = workspace({
      [CLIENT_CHANNEL]: [
        said(DESIGNER, '2026-12-01 12:00', `Here is the <${icons}|icon set>`),
        said(DESIGNER, '2026-12-02 12:00', '<https://dash.example/acme|Dashboard>, password: hunter2'),
        said(CONTACT, '2026-12-03 12:00', 'We like <https://pinterest.com/board|this board>'),
        TUESDAY,
      ],
    });
    const item = { work: 'Icons', who: 'pixelup', state: 'done', text: 'The icons are drawn.' };
    const query = draftModel({ write: { items: [{ ...item, links: [{ words: 'icons', url: icons }] }] } });
    const { drafts } = await draftAt(slack, '2026-12-23 21:00', { query });
    assert.strictEqual(drafts[0].draft, `Hey team, quick update:\n• The <${icons}|icons> are drawn.`);
    const prompt = asked(query);
    assert.match(
      prompt,
      /\[tuesday 2026-12-01\] Here is the icon set\n {4}link: https:\/\/figma\.com\/design\/icons on the words "icon set"/,
    );
    assert.ok(!/hunter2|dash\.example|pinterest/.test(prompt), prompt);
  });

  it('only posts one a day, even after a restart', async () => {
    const slack = workspace();
    await draftAt(slack, '2026-12-23 21:00');
    assert.match((await draftAt(slack, '2026-12-23 21:10')).skipped[0].reason, /already got/);
    assert.strictEqual(posts(slack).length, 1);
    await draftAt(slack, '2026-12-24 21:00');
    assert.strictEqual(posts(slack).length, 2);
  });

  it('skips a client the team already updated today, but not for one sent after midnight', async () => {
    const at = (/** @type {string} */ when) =>
      draftAt(workspace({ [CLIENT_CHANNEL]: [said(DESIGNER, when, 'UPDATE: all done.')] }), '2026-12-23 21:00');
    assert.match((await at('2026-12-23 18:00')).skipped[0].reason, /already sent an update/);
    assert.strictEqual((await at('2026-12-23 01:30')).drafts.length, 1, "that was Tuesday's, sent late");
  });

  it('skips inactive clients, and in a dry run the ones kept out of the test', async () => {
    const conventions = conventionsWith({ dry_run: true, test_clients: ['other'] });
    assert.match((await draftAt(workspace(), '2026-12-23 21:00', { conventions })).skipped[0].reason, /inactive/);
    // With dry run off the test list means nothing.
    const live = conventionsWith({ test_clients: ['other'] });
    assert.strictEqual((await draftAt(workspace(), '2026-12-23 21:00', { conventions: live })).drafts.length, 1);
  });

  it('drafts in the test channel, tagging nobody, in a dry run or before a client is live', async () => {
    for (const conventions of [conventionsWith({ dry_run: true }), conventionsWith({}, [])]) {
      const slack = workspace();
      await draftAt(slack, '2026-12-23 21:00', { conventions });
      assert.strictEqual(posts(slack)[0].channel, TEST_CHANNEL);
      assert.match(posts(slack)[0].text, /^@Fahad here's today's update for #acme-pixelup\./);
    }
  });

  it('tags the designer for real in the test channel once test_tags is on', async () => {
    const slack = workspace();
    await draftAt(slack, '2026-12-23 21:00', { conventions: conventionsWith({ dry_run: true, test_tags: true }) });
    const [draft] = posts(slack);
    assert.strictEqual(draft.channel, TEST_CHANNEL);
    assert.match(draft.text, /^<@U[A-Z0-9]+> here's today's update for <#C[A-Z0-9]+>\./);
    assert.ok(!/<[@!]/.test(draft.metadata.event_payload.text), 'the client text never tags anyone');
  });
});

describe('what it is written from', () => {
  it('reads everything since the last update: both channels, the standup lines, and the calls', async () => {
    const ts = tsOf(ist('2026-12-23 11:00'));
    const bot = { type: 'message', user: 'U0FIREFLY1', bot_id: 'B0FIRE' };
    const header =
      'Title: Acme check in Date: Wed, Dec 23rd - 10:30 AM IST (11 mins) Participants: <mailto:z@acme.com|z@acme.com> Web:';
    const slack = workspace({
      [CLIENT_CHANNEL]: [
        said(CONTACT, '2026-12-21 10:00', 'too old'),
        TUESDAY,
        said(CONTACT, '2026-12-23 10:00', 'any news?'),
      ],
      [DAILY]: [said(DESIGNER, '2026-12-23 11:00', 'Acme: exported the logo\nCypen: secret thing')],
      [FIREFLIES]: [
        { ...bot, ts, text: header },
        { ...bot, ts: `${ts}1`, thread_ts: ts, text: 'Notes: they like the blue. Action Items: export it.' },
      ],
    });
    const query = draftModel();
    await draftAt(slack, '2026-12-23 21:00', { query });
    const prompt = asked(query);
    for (const part of ['any news?', 'starting on the homepage', 'exported the logo', 'they like the blue']) {
      assert.ok(prompt.includes(part), part);
    }
    assert.ok(prompt.includes('the landing page is in review'), 'the last update, so it is not repeated');
    assert.ok(!prompt.includes('too old') && !prompt.includes('secret thing'));
  });

  it('starts from the last daily update once that was sent', async () => {
    const slack = workspace();
    await draftAt(slack, '2026-12-23 21:00');
    const root = slack.store[INTERNAL].at(-1);
    slack.clock.now = ist('2026-12-23 21:20');
    const drafts = await openDrafts({
      client: slack.client,
      conventions: conventionsWith(),
      logger: quiet,
      now: () => slack.clock.now,
    });
    await approveDraft(drafts, { channelId: INTERNAL, rootTs: root.ts, messageTs: root.ts, userId: DESIGNER });
    slack.store[INTERNAL].push(said(DESIGNER, '2026-12-24 15:00', 'homepage hero is drawn'));
    const query = draftModel();
    await draftAt(slack, '2026-12-24 21:00', { query });
    assert.ok(asked(query).includes('homepage hero is drawn'));
    assert.ok(!asked(query).includes('starting on the homepage'), 'covered by the one before');
    assert.match(
      asked(query),
      /last update the client got[\s\S]*The <https:\/\/figma\.com\/design\/logo\|logo> is final/,
    );
  });

  it('asks for a line when there is nothing, and drafts from the reply', async () => {
    const slack = workspace({ [INTERNAL]: [] });
    const query = draftModel({ write: written({ done: ['The icons are drawn.'] }) });
    await draftAt(slack, '2026-12-23 21:00', { query });
    assert.strictEqual(asked(query), '', 'nothing to write from, so the model is not asked');
    const root = slack.store[INTERNAL].at(-1);
    assert.strictEqual(
      root.text,
      `<@${DESIGNER}> I found nothing for Acme today. Reply with one line and I'll draft it.`,
    );
    slack.clock.now = ist('2026-12-23 21:05');
    slack.store[INTERNAL].push(said(DESIGNER, '2026-12-23 21:05', 'icons are drawn', { thread_ts: root.ts }));
    const drafts = await openDrafts({
      client: slack.client,
      conventions: conventionsWith(),
      logger: quiet,
      now: () => slack.clock.now,
      query,
    });
    await handleReplies(drafts, { channelId: INTERNAL, rootTs: root.ts });
    const draft = slack.store[INTERNAL].at(-1);
    assert.strictEqual(draft.metadata.event_payload.text, 'Hey team, quick update:\n• The icons are drawn.');
    assert.strictEqual(draft.thread_ts, root.ts);
  });

  it('takes out what the last check calls internal', async () => {
    const slack = workspace();
    const query = draftModel({
      write: written({ done: ['The logo is final.', 'The hero was redone after internal feedback.'] }),
      review: { fixes: [{ line: 2, text: '' }] },
    });
    const { drafts } = await draftAt(slack, '2026-12-23 21:00', { query });
    assert.strictEqual(drafts[0].draft, `Hey team, quick update:\n• The <${LOGO_LINK}|logo> is final.`);
  });

  it('never posts a draft that keeps mentioning money, hours or another client', async () => {
    const slack = workspace();
    const query = draftModel({
      write: written({ done: ['The invoice for 12 hours is out.'] }),
    });
    await draftAt(slack, '2026-12-23 21:00', { query });
    assert.match(
      posts(slack)[0].text,
      /I couldn't write a safe Acme update today: it mentions money, and it mentions hours/,
    );
    assert.strictEqual(posts(slack)[0].metadata.event_payload.status, 'asking');
  });
});

describe('next to the silence alert and the main updates', () => {
  const silentClient = () =>
    workspace({ [CLIENT_CHANNEL]: [said(DESIGNER, '2026-12-21 12:00', 'UPDATE: hi')], [INTERNAL]: [WORK] });
  /** @param {ReturnType<typeof workspace>} slack @param {string} when */
  const silenceAt = (slack, when) => {
    slack.clock.now = ist(when);
    return runSilenceCheck({
      client: slack.client,
      logger: quiet,
      conventions: conventionsWith(),
      now: () => slack.clock.now,
      query: draftModel(),
    });
  };

  it('reminds the designer in the waiting draft’s thread instead of posting a second draft', async () => {
    const slack = silentClient();
    await draftAt(slack, '2026-12-23 21:00');
    const root = slack.store[INTERNAL].at(-1);
    slack.clock.now = ist('2026-12-24 11:00');
    const conventions = conventionsWith({ start_hour: 9 });
    const check = () =>
      runSilenceCheck({
        client: slack.client,
        logger: quiet,
        conventions,
        now: () => slack.clock.now,
        query: draftModel(),
      });
    assert.match((await check()).skipped[0].reason, /a draft is waiting for approval: reminded/);
    await check();
    const after = posts(slack).slice(1);
    assert.strictEqual(after.length, 1);
    assert.strictEqual(after[0].thread_ts, root.ts);
    assert.match(after[0].text, /nobody has written in .* for 71 hours, and this update is still waiting/);
  });

  it('leaves the evening of a daily update to the daily update', async () => {
    assert.match((await silenceAt(silentClient(), '2026-12-23 21:00')).skipped[0].reason, /daily update is going out/);
  });

  it('does not take an approved daily update for the main one', async () => {
    const slack = workspace();
    await draftAt(slack, '2026-12-23 21:00');
    const root = slack.store[INTERNAL].at(-1);
    slack.clock.now = ist('2026-12-24 10:00');
    const drafts = await openDrafts({
      client: slack.client,
      conventions: conventionsWith(),
      logger: quiet,
      now: () => slack.clock.now,
    });
    await approveDraft(drafts, { channelId: INTERNAL, rootTs: root.ts, messageTs: root.ts, userId: DESIGNER });
    assert.strictEqual(slack.store[CLIENT_CHANNEL].at(-1).metadata.event_type, SENT_EVENT);
    // Wednesday's, approved on Thursday morning: Thursday still gets its own.
    assert.strictEqual((await draftAt(slack, '2026-12-24 21:00')).drafts.length, 1);
  });
});
