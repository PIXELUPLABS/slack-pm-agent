import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { draftId, sendApprovedDraft, sendTarget } from '../../approvals/client-send.js';
import { approversFor, deadlines, gapsIn, sendSettings } from '../../approvals/draft-record.js';
import {
  approveDraft,
  draftToEdit,
  handleReplies,
  openDrafts,
  postDraft,
  rejectDraft,
  saveEdit,
  sweepDrafts,
} from '../../approvals/draft-thread.js';
import { SENT_EVENT, silenceSettings } from '../../schedules/draft-pipeline.js';
import { draftModel, written } from '../fixtures/draft-model.js';
import {
  BOT,
  CLIENT_CHANNEL,
  CONTACT,
  conventionsOf,
  DESIGNER,
  fakeSlack,
  HOUR,
  INTERNAL,
  ist,
  said,
  TEAM,
  TEST_CHANNEL,
} from '../fixtures/fake-slack.js';

const FOUNDER = 'U0FOUNDER1';
const DESIGNER_2 = 'U0DESIGNR2';
const DRAFT = "Hey team, quick update:\n• The logo is final.\n• Next, we're on the homepage.";
const quiet = { info: mock.fn(), error() {} };

/** Live for acme, unless told otherwise. @param {Record<string, any>} [over] @param {string[]} [live] @returns {any} */
const conventionsWith = (over = {}, live = ['acme']) => ({
  ...conventionsOf(over, { enabled: true }),
  users: { [FOUNDER]: { name: 'Arjun Sharma' } },
  client_sends: { live_clients: live, approvers: [FOUNDER] },
});

/** One waiting draft, posted Wednesday 9 PM, and shorthands for what people do to it. @param {any} [over] */
async function setUp({
  feature = 'daily',
  conventions = conventionsWith(),
  text = DRAFT,
  answers = {},
  messages = {},
  byHand = false,
} = {}) {
  const slack = fakeSlack(messages);
  slack.users[FOUNDER] = { id: FOUNDER, team_id: TEAM, profile: { real_name: 'Arjun Sharma' } };
  slack.users[DESIGNER_2] = { id: DESIGNER_2, team_id: TEAM, profile: { real_name: 'Kashish Rao' } };
  const settings = silenceSettings(conventions);
  const channelId = !settings.dryRun && sendSettings(conventions).liveClients.has('acme') ? INTERNAL : TEST_CHANNEL;
  const query = draftModel(answers);
  /** A new process each time: only Slack remembers. */
  const open = () =>
    openDrafts({ client: slack.client, conventions, logger: quiet, now: () => slack.clock.now, query });
  const at = (/** @type {string} */ when) => {
    slack.clock.now = ist(when);
  };
  at('2026-12-23 21:00');
  const lead = "<@U0DESIGNER> here's today's update.";
  const extra = {
    ...(feature === 'recap' && { kind: 'recap', sources: 'fireflies:1' }),
    ...(byHand && { by_hand: true }),
  };
  const rootTs = await postDraft(await open(), {
    feature,
    key: 'acme',
    channelId,
    date: '2026-12-23',
    text,
    lead,
    extra,
  });
  const thread = () =>
    slack.store[channelId].filter((m) => m.ts === rootTs || m.thread_ts === rootTs).sort((a, b) => a.ts - b.ts);
  const versions = () => thread().filter((m) => m.user === BOT && m.metadata?.event_payload?.status);
  return {
    slack,
    conventions,
    channelId,
    rootTs,
    query,
    open,
    at,
    thread,
    versions,
    latest: () => versions().at(-1),
    lastSaid: () =>
      thread()
        .filter((m) => m.user === BOT)
        .at(-1).text,
    /** Everything in the channel approved drafts go to. */
    sent: () =>
      slack.store[channelId === INTERNAL ? CLIENT_CHANNEL : TEST_CHANNEL].filter(
        (m) => m.metadata?.event_type === SENT_EVENT,
      ),
    reply: async (
      /** @type {string} */ user,
      /** @type {string} */ when,
      /** @type {string} */ body,
      listening = true,
    ) => {
      at(when);
      slack.store[channelId].push(said(user, when, body, { thread_ts: rootTs }));
      if (listening) await handleReplies(await open(), { channelId, rootTs });
    },
    approve: async (user = DESIGNER, messageTs = versions().at(-1).ts) =>
      approveDraft(await open(), { channelId, rootTs, messageTs, userId: user }),
    reject: async (user = DESIGNER, messageTs = versions().at(-1).ts) =>
      rejectDraft(await open(), { channelId, rootTs, messageTs, userId: user }),
  };
}

/** @param {any} m @returns {string[]} */
const buttons = (m) =>
  (m.blocks || []).flatMap((/** @type {any} */ b) =>
    b.type === 'actions' ? b.elements.map((/** @type {any} */ e) => e.action_id) : [],
  );
/** @param {any} m @returns {string} */
const shown = (m) => JSON.stringify(m.blocks);
const EDIT = { edit: { action: 'edit', text: DRAFT.replace('homepage', 'pricing page'), flag: '' } };

describe('editing a draft in the form', () => {
  const NEW = DRAFT.replace('homepage', 'pricing page');
  /** @param {Awaited<ReturnType<typeof setUp>>} d @param {any} [over] */
  const tapOf = (d, over = {}) => ({
    channelId: d.channelId,
    rootTs: d.rootTs,
    messageTs: d.latest().ts,
    userId: DESIGNER,
    ...over,
  });
  /** @param {Awaited<ReturnType<typeof setUp>>} d @param {string} text @param {any} [over] */
  const save = async (d, text, over = {}) => saveEdit(await d.open(), { ...tapOf(d, over), rev: '', was: DRAFT, text });

  it('becomes a new version that says who edited it, and only that one can be approved', async () => {
    const d = await setUp();
    const first = d.latest().ts;
    assert.deepStrictEqual(await draftToEdit(await d.open(), tapOf(d)), { text: DRAFT, rev: '', sends: true });
    assert.strictEqual(await save(d, NEW), '');
    assert.strictEqual(d.versions().length, 2);
    assert.match(d.latest().text, /^Version 2, edited by Fahad Khan\./);
    assert.deepStrictEqual(buttons(d.latest()), ['draft_approve', 'draft_edit', 'draft_reject']);
    assert.deepStrictEqual(buttons(d.versions()[0]), []);
    assert.match(await d.approve(DESIGNER, first), /newer version/);
    assert.strictEqual(d.sent().length, 0, 'saving sends nothing');
    assert.strictEqual(await d.approve(), '');
    assert.strictEqual(d.sent()[0].text, NEW);
    assert.strictEqual(d.query.mock.callCount(), 0, 'no model rewrites what a person wrote');
  });

  it('is only for who may approve: a recap is the lead designer’s alone', async () => {
    const d = await setUp({ feature: 'recap' });
    for (const userId of [FOUNDER, DESIGNER_2, CONTACT]) {
      assert.deepStrictEqual(await draftToEdit(await d.open(), tapOf(d, { userId })), {
        reason: "You can't change this one.",
      });
      assert.match(await save(d, NEW, { userId }), /can't change this one/);
    }
    assert.strictEqual(d.versions().length, 1);
    assert.strictEqual(await save(d, NEW), '');
  });

  it('makes no new version when nothing was changed, and says why something can’t be saved', async () => {
    const d = await setUp();
    assert.strictEqual(await save(d, DRAFT), '');
    assert.match(await save(d, ' <!here> '), /nothing in it/);
    assert.match(await save(d, 'x'.repeat(2901)), /at most 2900/);
    assert.strictEqual(d.versions().length, 1);
  });

  it('refuses an old version, a closed draft and an expired one', async () => {
    const d = await setUp({ answers: EDIT });
    const first = d.latest().ts;
    await d.reply(DESIGNER, '2026-12-23 21:10', 'pricing page');
    assert.match(await save(d, 'Mine', { messageTs: first }), /changed while you were editing/);
    d.at('2026-12-24 12:01');
    assert.match(await save(d, 'Mine'), /already closed/);
    const other = await setUp();
    await other.reject();
    assert.match(await save(other, 'Mine'), /already closed/);
  });

  it('takes out tags and points out what a client should not read', async () => {
    const d = await setUp();
    assert.strictEqual(await save(d, `<@${DESIGNER}> says the invoice is $500`), '');
    assert.strictEqual(d.latest().metadata.event_payload.text, 'Fahad says the invoice is $500');
    assert.match(shown(d.latest()), /money/);
    assert.match(shown(d.latest()), /I took out the tags/);
  });
});

describe('approving a draft', () => {
  it('sends the approved text word for word, once, and says who approved it', async () => {
    const d = await setUp();
    assert.deepStrictEqual(buttons(d.latest()), ['draft_approve', 'draft_edit', 'draft_reject']);
    assert.strictEqual(await d.approve(), '');
    const [message, ...rest] = d.sent();
    assert.strictEqual(rest.length, 0);
    assert.strictEqual(message.channel, CLIENT_CHANNEL);
    assert.strictEqual(message.text, DRAFT);
    assert.strictEqual(message.link_names, false);
    assert.deepStrictEqual(message.metadata.event_payload, { draft: draftId(INTERNAL, d.rootTs) });
    assert.strictEqual(
      d.latest().text,
      `:white_check_mark: Sent, approved by Fahad Khan. <https://slack.example/p${message.ts}|See the message>`,
    );
    assert.deepStrictEqual(buttons(d.latest()), []);
    assert.deepStrictEqual(
      d.slack.client.chat.postMessage.mock.calls.filter(
        (/** @type {any} */ c) => c.arguments[0].channel === CLIENT_CHANNEL,
      ).length,
      1,
    );
  });

  it('logs the client, the final text, who approved it and when', async () => {
    quiet.info.mock.resetCalls();
    const d = await setUp();
    await d.approve(FOUNDER);
    const line = quiet.info.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.startsWith('Client send: '));
    const log = JSON.parse(String(line).slice('Client send: '.length));
    assert.deepStrictEqual(
      [log.client, log.channel, log.approved_by, log.at, log.text],
      ['acme', CLIENT_CHANNEL, FOUNDER, '2026-12-23T15:30:00.000Z', DRAFT],
    );
  });

  it('sends once on a double click, whether the taps come together or one after the other', async () => {
    const d = await setUp();
    const { ts } = d.latest();
    const answers = await Promise.all([d.approve(DESIGNER, ts), d.approve(DESIGNER, ts), d.approve(FOUNDER, ts)]);
    assert.strictEqual(answers.filter((a) => a === '').length, 1);
    assert.match(await d.approve(DESIGNER, ts), /already sent/);
    assert.strictEqual(d.sent().length, 1);
  });

  it('sends once when two copies of the bot get the same tap', async () => {
    const d = await setUp();
    const { client } = d.slack;
    const tap = { client, conventions: d.conventions, channelId: INTERNAL, rootTs: d.rootTs, messageTs: d.rootTs };
    // The other copy has the lock and is about to post.
    await client.reactions.add({ channel: INTERNAL, timestamp: d.rootTs, name: 'outbox_tray' });
    const now = () => d.slack.clock.now;
    const result = await sendApprovedDraft({ ...tap, userId: DESIGNER, logger: quiet, now });
    assert.deepStrictEqual(result, { status: 'refused', reason: 'This is already being sent.' });
    assert.strictEqual(d.sent().length, 0);
  });

  it('never sends a draft again whose message is already in the client channel', async () => {
    const d = await setUp();
    d.slack.store[CLIENT_CHANNEL].push({
      ...said(BOT, '2026-12-23 21:02', DRAFT),
      metadata: { event_type: SENT_EVENT, event_payload: { draft: draftId(INTERNAL, d.rootTs) } },
    });
    d.at('2026-12-23 21:05');
    assert.match(await d.approve(), /already sent/);
    assert.strictEqual(d.sent().length, 1);
  });

  it('refuses anyone who is not an approver, and still waits', async () => {
    const d = await setUp();
    for (const user of [DESIGNER_2, CONTACT]) {
      assert.strictEqual(await d.approve(user), 'Only the lead designer or Arjun can approve this.');
      assert.match(await d.reject(user), /can't/);
    }
    assert.strictEqual(d.sent().length, 0);
    assert.strictEqual(await d.approve(FOUNDER), '');
    assert.match(d.latest().text, /approved by Arjun Sharma/);
  });

  it('lets only the lead designer approve or change a recap', async () => {
    const d = await setUp({ feature: 'recap', answers: EDIT });
    assert.strictEqual(await d.approve(FOUNDER), 'Only the lead designer can approve this.');
    await d.reply(FOUNDER, '2026-12-23 21:05', 'make it the pricing page');
    assert.strictEqual(d.versions().length, 1);
    assert.strictEqual(await d.approve(DESIGNER), '');
    assert.strictEqual(d.sent().length, 1);
    assert.strictEqual(d.latest().metadata.event_payload.kind, 'recap', 'still known as this call’s recap');
  });

  it('sends nothing on Reject, and nothing after it', async () => {
    const d = await setUp({ answers: EDIT });
    await d.reject();
    assert.strictEqual(d.latest().text, ':x: Rejected by Fahad Khan. Nothing was sent.');
    assert.match(await d.approve(), /rejected/);
    await d.reply(DESIGNER, '2026-12-23 21:05', 'say pricing page');
    assert.strictEqual(d.versions().length, 1);
    assert.strictEqual(d.sent().length, 0);
  });

  it('cannot be approved while something is left to fill in', async () => {
    assert.deepStrictEqual(gapsIn('Out [add date], see [add link] and [Add date], not [draft]'), [
      '[add date]',
      '[add link]',
      '[Add date]',
    ]);
    const unsure = await setUp({ text: `${DRAFT}\n• We share it on [confirm date]` });
    assert.match(await unsure.approve(), /still needs \[confirm date\]/);
    assert.strictEqual(unsure.sent().length, 0);

    const d = await setUp({
      text: `${DRAFT}\n• Next call: [add date]`,
      answers: { edit: { action: 'edit', text: `${DRAFT}\n• Next call: Thursday`, flag: '' } },
    });
    assert.deepStrictEqual(buttons(d.latest()), ['draft_edit', 'draft_reject']);
    assert.match(shown(d.latest()), /It still needs \[add date\]/);
    assert.match(await d.approve(), /still needs \[add date\]/);
    await d.reply(DESIGNER, '2026-12-23 21:05', 'thursday');
    assert.deepStrictEqual(buttons(d.latest()), ['draft_approve', 'draft_edit', 'draft_reject']);
    await d.approve();
    assert.match(d.sent()[0].text, /Next call: Thursday$/);
  });
});

describe('changing a draft', () => {
  it('posts a new version in the thread, and the old button does nothing', async () => {
    const d = await setUp({ answers: EDIT });
    await d.reply(DESIGNER, '2026-12-23 21:05', 'pricing page, not homepage');
    const [first, second, ...rest] = d.versions();
    assert.strictEqual(rest.length, 0);
    assert.strictEqual(second.thread_ts, d.rootTs);
    assert.match(shown(second), /pricing page/);
    assert.deepStrictEqual(buttons(first), []);
    assert.match(shown(first), /Replaced by the newer version/);
    assert.match(await d.approve(DESIGNER, first.ts), /newer version below/);
    assert.strictEqual(d.sent().length, 0);
    assert.strictEqual(await d.approve(), '');
    assert.strictEqual(d.sent()[0].text, EDIT.edit.text);
    assert.match(first.text, /Sent, approved by/, 'the message in the channel says so too');
    assert.match(shown(first), /pricing page/);
  });

  it('allows as many rounds as needed', async () => {
    let round = 0;
    const d = await setUp({ answers: { edit: () => ({ action: 'edit', text: `Round ${++round}`, flag: '' }) } });
    for (const minute of ['05', '06', '07', '08']) await d.reply(DESIGNER, `2026-12-23 21:${minute}`, 'again');
    assert.deepStrictEqual(
      d.versions().map((v) => [v.metadata.event_payload.version, v.metadata.event_payload.status]),
      [
        [1, 'replaced'],
        [2, 'replaced'],
        [3, 'replaced'],
        [4, 'replaced'],
        [5, 'waiting'],
      ],
    );
    await d.approve();
    assert.strictEqual(d.sent()[0].text, 'Round 4');
  });

  it('ignores replies from anyone else', async () => {
    const d = await setUp({ answers: EDIT });
    await d.reply(DESIGNER_2, '2026-12-23 21:05', 'pricing page, not homepage');
    assert.strictEqual(d.versions().length, 1);
    assert.strictEqual(d.query.mock.callCount(), 0);
  });

  it('uses the text after "use this:" exactly, but tags nobody', async () => {
    const d = await setUp();
    await d.reply(
      FOUNDER,
      '2026-12-23 21:05',
      'use this: Hey team!! :tada:\n• All *done*, see <https://x.example/a|the file>',
    );
    assert.strictEqual(d.query.mock.callCount(), 0);
    await d.reply(FOUNDER, '2026-12-23 21:06', `Use this: <!channel> hi <@${CONTACT}>, all done @here`);
    assert.match(shown(d.latest()), /I took out the tags/);
    await d.approve();
    assert.strictEqual(d.sent()[0].text, 'hi Noah, all done');
    assert.ok(d.versions()[1].metadata.event_payload.text.startsWith('Hey team!! :tada:\n• All *done*, see <https:'));
  });

  it('asks one short question when a reply is not clear, and keeps the draft', async () => {
    const d = await setUp({ answers: { edit: { action: 'question', question: 'Which line should say Thursday?' } } });
    await d.reply(DESIGNER, '2026-12-23 21:05', 'say thursday');
    assert.strictEqual(d.lastSaid(), 'Which line should say Thursday?');
    assert.deepStrictEqual(buttons(d.versions()[0]), ['draft_approve', 'draft_edit', 'draft_reject']);
  });

  it('never takes a reply as an approval', async () => {
    const d = await setUp({ answers: { edit: { action: 'approve' } } });
    await d.reply(DESIGNER, '2026-12-23 21:05', 'looks good, send it');
    assert.match(d.lastSaid(), /Tap \*Approve and send\*/);
    assert.strictEqual(d.sent().length, 0);
  });

  it('says nothing to a reply that asks for nothing, and does not read it twice', async () => {
    const d = await setUp();
    await d.reply(DESIGNER, '2026-12-23 21:05', 'thanks');
    const before = d.thread().length;
    await sweepDrafts(await d.open());
    assert.strictEqual(d.thread().length, before);
    assert.strictEqual(d.query.mock.callCount(), 1);
    assert.deepStrictEqual(buttons(d.latest()), ['draft_approve', 'draft_edit', 'draft_reject']);
  });

  it('points out what a client should not read before anyone approves it', async () => {
    const text = 'We spent 12 hours and the invoice is $500.';
    const d = await setUp({ answers: { edit: { action: 'edit', text, flag: 'it says the team was late' } } });
    await d.reply(DESIGNER, '2026-12-23 21:05', 'add the hours');
    assert.match(
      shown(d.latest()),
      /Check before you approve: it mentions money.*it mentions hours.*the team was late/,
    );
    assert.deepStrictEqual(buttons(d.latest()), ['draft_approve', 'draft_edit', 'draft_reject']);
  });

  it('only links to what was in the draft or in the reply', async () => {
    const text = `${DRAFT}\n• See <https://good.example/a|the page> and https://bad.example/b`;
    const d = await setUp({ answers: { edit: { action: 'edit', text, flag: '' } } });
    await d.reply(DESIGNER, '2026-12-23 21:05', 'link the page <https://good.example/a>');
    const { text: kept } = d.latest().metadata.event_payload;
    assert.match(kept, /<https:\/\/good\.example\/a\|the page> and \[add link\]$/);
  });
});

describe('a draft from the designer’s own line', () => {
  const LINE = 'icons are drawn';
  const answers = { ...EDIT, write: written({ now: "We've been drawing the icons" }) };

  it('can be approved on a daily update, where the bot sends', async () => {
    const d = await setUp({ text: '', answers });
    await d.reply(DESIGNER, '2026-12-23 21:20', LINE);
    assert.deepStrictEqual(buttons(d.latest()), ['draft_approve', 'draft_edit', 'draft_reject']);
    assert.strictEqual(await d.approve(), '');
    assert.strictEqual(d.sent().length, 1);
  });

  it('is never sent by the bot on a Tuesday, a Friday or after a silence', async () => {
    const d = await setUp({ text: '', byHand: true, answers });
    await d.reply(DESIGNER, '2026-12-23 21:20', LINE);
    assert.match(d.latest().text, /Copy it and send it to the client, or reply in this thread with changes\.$/);
    assert.deepStrictEqual(buttons(d.latest()), ['draft_edit', 'draft_reject']);
    assert.match(await d.approve(), /^I don't send this one\./);
    assert.match(await d.approve(FOUNDER), /^I don't send this one\./);

    // Nor after a change, in the thread or in the form.
    await d.reply(DESIGNER, '2026-12-23 21:30', 'say pricing page');
    assert.strictEqual(d.versions().length, 3);
    assert.deepStrictEqual(buttons(d.latest()), ['draft_edit', 'draft_reject']);
    const tap = { channelId: d.channelId, rootTs: d.rootTs, messageTs: d.latest().ts, userId: DESIGNER };
    const form = await draftToEdit(await d.open(), tap);
    assert.strictEqual('sends' in form && form.sends, false, 'the form does not promise an Approve button');
    assert.strictEqual(await saveEdit(await d.open(), { ...tap, rev: '', was: '', text: 'My own words.' }), '');
    assert.deepStrictEqual(buttons(d.latest()), ['draft_edit', 'draft_reject']);
    assert.match(await d.approve(), /^I don't send this one\./);
    assert.strictEqual(d.sent().length, 0);
  });

  it('reminds and closes without saying that it waits for approval', async () => {
    const d = await setUp({ text: '', byHand: true, answers });
    await d.reply(DESIGNER, '2026-12-23 21:20', LINE);
    d.at('2026-12-24 00:05');
    await sweepDrafts(await d.open());
    assert.match(d.lastSaid(), /still open here\. If the client doesn't have it yet, send them the latest version\.$/);
    d.at('2026-12-24 12:05');
    await sweepDrafts(await d.open());
    assert.match(d.latest().text, /^:hourglass: Closed at 12 PM\. I don't send this one/);
    assert.strictEqual(d.sent().length, 0);
  });
});

describe('when something changes while a draft waits', () => {
  it('holds the draft when the client wrote after it, shows the message, and asks again', async () => {
    const d = await setUp({ answers: { news: { text: DRAFT.replace('The logo is final.', 'The logo is on hold.') } } });
    d.slack.store[CLIENT_CHANNEL].push(
      said(CONTACT, '2026-12-23 21:10', `<!here> please hold the logo <@${DESIGNER}>`),
    );
    d.at('2026-12-23 21:20');
    assert.strictEqual(await d.approve(), '');
    assert.strictEqual(d.sent().length, 0);
    const card = shown(d.latest());
    assert.match(card, /New in <#C0ACMECLNT> since this draft, so I haven't sent it/);
    assert.match(card, /\*Noah Smith:\* please hold the logo Fahad <https:\/\/slack\.example/);
    assert.match(card, /I changed the draft to match/);
    assert.ok(!card.includes('<!here>') && !card.includes(`<@${DESIGNER}>`));
    d.at('2026-12-23 21:25');
    assert.strictEqual(await d.approve(), '');
    assert.match(d.sent()[0].text, /on hold/);
  });

  it('holds for a thread reply too, and for a teammate’s message', async () => {
    const parent = said(DESIGNER, '2026-12-23 12:00', 'Here is the logo');
    const d = await setUp({ messages: { [CLIENT_CHANNEL]: [parent] } });
    d.slack.store[CLIENT_CHANNEL].push(said(DESIGNER_2, '2026-12-23 21:10', 'One more file', { thread_ts: parent.ts }));
    d.at('2026-12-23 21:20');
    await d.approve();
    assert.strictEqual(d.sent().length, 0);
    assert.match(shown(d.latest()), /I left the draft as it was/);
  });

  it('expires at noon the next day, and is never sent after that', async () => {
    const d = await setUp();
    d.at('2026-12-24 11:59');
    await sweepDrafts(await d.open());
    assert.strictEqual(d.versions()[0].metadata.event_payload.status, 'waiting');
    d.at('2026-12-24 12:00');
    assert.match(await d.approve(), /expired/);
    assert.match(d.versions()[0].text, /Expired: nobody approved it by 12 PM/);
    assert.match(await d.approve(), /expired/);
    assert.strictEqual(d.sent().length, 0);

    const left = await setUp();
    left.at('2026-12-24 12:03');
    await sweepDrafts(await left.open());
    assert.match(left.versions()[0].text, /Expired/);
    assert.deepStrictEqual(buttons(left.versions()[0]), []);
  });

  it('reminds the designer once, at midnight', async () => {
    const d = await setUp();
    const reminders = () => d.thread().filter((m) => m.metadata.event_payload.kind === 'reminder');
    for (const when of ['2026-12-23 23:55', '2026-12-24 00:00', '2026-12-24 00:05', '2026-12-24 09:00']) {
      d.at(when);
      await sweepDrafts(await d.open());
      assert.strictEqual(reminders().length, when < '2026-12-24' ? 0 : 1, when);
    }
    assert.match(reminders()[0].text, new RegExp(`^<@${DESIGNER}> this update is still waiting.*expires at 12 PM\\.$`));
  });

  it('sends no midnight reminder when that is off, and the draft still expires at noon', async () => {
    const conventions = /** @type {any} */ (conventionsWith());
    conventions.client_sends = { ...conventions.client_sends, reminder: false };
    const d = await setUp({ conventions });
    const before = d.thread().length;
    for (const when of ['2026-12-24 00:00', '2026-12-24 09:00', '2026-12-24 11:59']) {
      d.at(when);
      await sweepDrafts(await d.open());
      assert.strictEqual(d.thread().length, before, when);
    }
    d.at('2026-12-24 12:03');
    await sweepDrafts(await d.open());
    assert.match(d.versions()[0].text, /Expired/);
  });

  it('picks up after a restart: a reply it missed, then the approval', async () => {
    const d = await setUp({ answers: EDIT });
    await d.reply(DESIGNER, '2026-12-23 21:05', 'pricing page', false);
    assert.strictEqual(d.versions().length, 1);
    d.at('2026-12-23 21:30');
    await sweepDrafts(await d.open());
    await sweepDrafts(await d.open());
    assert.strictEqual(d.versions().length, 2);
    await d.approve();
    assert.strictEqual(d.sent()[0].text, EDIT.edit.text);
  });
});

describe('when sending goes wrong', () => {
  /** @param {any} d @param {any} error @param {boolean} [posted] - Slack posted it before failing. */
  const breakSending = (d, error, posted = false) => {
    const { chat } = d.slack.client;
    const works = chat.postMessage;
    chat.postMessage = mock.fn(async (/** @type {any} */ args) => {
      if (args.metadata?.event_type !== SENT_EVENT) return works(args);
      if (posted) await works(args);
      throw error;
    });
    return () => {
      chat.postMessage = works;
    };
  };
  const slackSaid = (/** @type {string} */ error) => Object.assign(new Error(error), { data: { error } });

  it('says so in the thread, tries no other channel, and can be approved again', async () => {
    const d = await setUp();
    const repair = breakSending(d, slackSaid('not_in_channel'));
    await d.approve();
    assert.strictEqual(d.sent().length, 0);
    assert.match(
      shown(d.latest()),
      /I couldn't post this in <#C0ACMECLNT> \(Slack said not_in_channel\)\. Nothing was sent/,
    );
    repair();
    d.at('2026-12-23 21:10');
    assert.strictEqual(await d.approve(), '');
    assert.strictEqual(d.sent().length, 1);
  });

  it('does not send again when Slack posted it but never answered', async () => {
    const d = await setUp();
    breakSending(d, new Error('socket hang up'), true);
    await d.approve();
    assert.match(d.lastSaid(), /I can't tell yet whether this went out/);
    assert.match(await d.approve(DESIGNER, d.rootTs), /already/);
    d.at('2026-12-23 21:10');
    await sweepDrafts(await d.open());
    assert.match(d.versions()[0].text, /Sent, approved by Fahad Khan/);
    assert.strictEqual(d.sent().length, 1);
  });

  it('asks for approval again when the message never arrived', async () => {
    const d = await setUp();
    const repair = breakSending(d, new Error('socket hang up'));
    await d.approve();
    repair();
    d.at('2026-12-23 21:02');
    await sweepDrafts(await d.open());
    assert.strictEqual(d.versions().length, 1, 'too early to tell');
    d.at('2026-12-23 21:10');
    await sweepDrafts(await d.open());
    assert.strictEqual(d.sent().length, 0, 'never sent on its own');
    assert.match(shown(d.latest()), /The last try didn't go through\. Nothing was sent/);
    assert.strictEqual(await d.approve(), '');
    assert.strictEqual(d.sent().length, 1);
  });
});

describe('who really gets a message', () => {
  it('keeps a dry run in the test channel, pinging nobody, and lets the founder try a recap', async () => {
    const d = await setUp({ feature: 'recap', conventions: conventionsWith({ dry_run: true }), answers: EDIT });
    await d.reply(FOUNDER, '2026-12-23 21:05', 'pricing page');
    assert.match(shown(d.latest()), /Test: once approved, this goes out in this channel, not in #acme-pixelup/);
    assert.strictEqual(await d.approve(FOUNDER), '');
    assert.strictEqual(d.sent()[0].text, EDIT.edit.text);
    assert.ok(
      d.slack.client.chat.postMessage.mock.calls.every(
        (/** @type {any} */ c) => c.arguments[0].channel === TEST_CHANNEL,
      ),
    );
    assert.strictEqual(d.slack.store[CLIENT_CHANNEL].length, 0);
  });

  it('sends to nobody who is not live, even with dry run off', async () => {
    const conventions = conventionsWith({}, []);
    const d = await setUp({ conventions });
    assert.strictEqual(d.channelId, TEST_CHANNEL);
    await d.approve();
    assert.strictEqual(d.slack.store[CLIENT_CHANNEL].length, 0);
    assert.strictEqual(d.sent().length, 1);
    const { client } = d.slack;
    await assert.rejects(sendTarget({ client, conventions, channelId: INTERNAL, key: 'acme' }), /not a live client/);
  });

  it('checks the channel itself: the right one, really a client channel, and only for its own client', async () => {
    const { slack, conventions } = await setUp();
    const target = (/** @type {any} */ over = {}) =>
      sendTarget({ client: slack.client, conventions, channelId: INTERNAL, key: 'acme', ...over });
    assert.strictEqual(await target(), CLIENT_CHANNEL);
    await assert.rejects(target({ channelId: CLIENT_CHANNEL }), /not in its internal channel/);
    await assert.rejects(target({ key: 'other' }), /not an active client/);
    const channel = slack.channels.find((c) => c.id === CLIENT_CHANNEL);
    channel.name = 'acme-internal-2';
    await assert.rejects(target(), /is not a client channel/);
  });

  it('does not trust a look-alike posted by someone else', async () => {
    const d = await setUp();
    const { metadata } = d.versions()[0];
    d.slack.store[INTERNAL].push({ ...said(DESIGNER_2, '2026-12-23 21:01', 'fake'), metadata });
    const fake = d.slack.store[INTERNAL].at(-1);
    const answer = await approveDraft(await d.open(), {
      channelId: INTERNAL,
      rootTs: fake.ts,
      messageTs: fake.ts,
      userId: DESIGNER,
    });
    assert.match(answer, /can't find that draft/);
    assert.strictEqual(d.sent().length, 0);
  });
});

describe('the rules in numbers', () => {
  const conventions = conventionsWith();
  const args = { settings: silenceSettings(conventions), sends: sendSettings(conventions) };

  it('reminds at midnight and expires at noon, counting the small hours as the day before', () => {
    const of = (/** @type {string} */ when) => {
      const { remind_at, expires_at } = deadlines(ist(when), args);
      return [(remind_at - ist('2026-12-24 00:00')) / HOUR, (expires_at - ist('2026-12-24 12:00')) / HOUR];
    };
    assert.deepStrictEqual(of('2026-12-23 21:00'), [0, 0]);
    assert.deepStrictEqual(of('2026-12-23 23:50'), [50 / 60, 0], 'never right after posting');
    assert.deepStrictEqual(of('2026-12-24 02:00'), [3, 0], 'a late call still belongs to Wednesday');
  });

  it('knows who may approve', () => {
    const cfg = conventions.silence_alerts.clients.acme;
    const { sends } = args;
    assert.deepStrictEqual(approversFor({ feature: 'daily', cfg, sends, isTest: false }), [DESIGNER, FOUNDER]);
    assert.deepStrictEqual(approversFor({ feature: 'recap', cfg, sends, isTest: false }), [DESIGNER]);
    assert.deepStrictEqual(approversFor({ feature: 'recap', cfg, sends, isTest: true }), [DESIGNER, FOUNDER]);
  });
});
