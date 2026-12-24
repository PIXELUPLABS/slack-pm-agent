import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';

import { toRichText } from '../../../approvals/draft-richtext.js';
import { conventionsOf, fakeSlack, setWelcomeLinks, slackError, TEAM } from '../../fixtures/fake-slack.js';

const LEAD = 'U0LEADLEAD';
const OTHER = 'U0OTHERONE';
const SALES = 'C0SALESTEAM';
const dir = mkdtempSync(join(tmpdir(), 'onboarding-buttons-'));
const ENV = ['CONVENTIONS_PATH', 'MCP_AUTH_DIR', 'PUBLIC_URL', 'SLACK_BOT_TOKEN', 'RAILWAY_PUBLIC_DOMAIN'];
const before = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
process.env.CONVENTIONS_PATH = join(dir, 'conventions.json');
process.env.MCP_AUTH_DIR = dir;

const base = conventionsOf();
writeFileSync(
  process.env.CONVENTIONS_PATH,
  JSON.stringify({
    ...base,
    clickup: {
      task_name_format: '[{client}] {title}',
      priorities: { normal: 3 },
      default_priority: 'normal',
      statuses: ['to do'],
      default_status: 'to do',
    },
    users: { [LEAD]: { name: 'Lee Lead', clickup_user_id: 1, role: 'lead' } },
    channels: { drafts_channel_id: 'C0DRAFTS00' },
    client_updates: { enabled: false, days: ['friday'], hour: 9, minute: 0, timezone: 'UTC' },
    silence_alerts: { enabled: false, dry_run: true, test_channel: 'C0TESTCHAN', clients: {} },
    onboarding: {
      enabled: true,
      dry_run: false,
      channel: SALES,
      approvers: [LEAD],
      team: [LEAD],
      payments_since: '2027-01-01',
    },
  }),
);

const { resetConventionsCache } = await import('../../../config/index.js');
const { resetResolverCache } = await import('../../../config/resolver.js');
const { handleContraConnect, handleOnboardingApprove, handleOnboardingEdit, handleOnboardingStart } = await import(
  '../../../listeners/actions/onboarding-buttons.js'
);
const { handleOnboardingForm } = await import('../../../listeners/views/onboarding-form.js');
const { handleContraFinish } = await import('../../../listeners/views/contra-signin.js');
const { buildAppHomeView } = await import('../../../listeners/views/app-home-builder.js');

after(() => {
  for (const k of ENV) {
    if (before[k] === undefined) delete process.env[k];
    else process.env[k] = before[k];
  }
  resetConventionsCache();
  rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const slack = fakeSlack({ [SALES]: [] });
  slack.clock.now = Date.now();
  slack.channels.push({ id: SALES, name: 'sales', is_member: true });
  slack.users[LEAD] = { id: LEAD, team_id: TEAM, profile: { real_name: 'Lee Lead' } };
  const views = {
    open: mock.fn(async (/** @type {any} */ _a) => ({ view: { id: 'V1' } })),
    update: mock.fn(async (/** @type {any} */ _a) => ({ ok: true })),
  };
  const args = {
    ack: mock.fn(async (/** @type {any} */ _a) => {}),
    respond: mock.fn(async (/** @type {any} */ _a) => {}),
    logger: { info: () => {}, error: mock.fn() },
    client: { ...slack.client, views },
  };
  /** @param {string} user @param {any} [card] @param {number} [rev] @returns {any} */
  const tap = (user, card, rev = 1) => ({
    ...args,
    body: {
      user: { id: user },
      trigger_id: 'T1',
      ...(card && { channel: { id: SALES }, message: { ts: card.ts } }),
      actions: [{ value: `id:${rev}` }],
    },
  });
  /** @param {string} user @param {any} fields @param {any} [meta] @returns {any} */
  const submit = (user, fields, meta = {}) => ({
    ...args,
    body: {
      user: { id: user },
      view: {
        id: 'V1',
        private_metadata: JSON.stringify(meta),
        state: {
          values: {
            ...Object.fromEntries(
              Object.entries(fields).map(([k, value]) => [
                k,
                { value: k === 'welcome' ? { rich_text_value: toRichText(value) } : { value } },
              ]),
            ),
            designers: { value: { selected_users: [] } },
          },
        },
      },
    },
  });
  return { ...slack, args, views, tap, submit };
}

const FIELDS = { name: 'Zeta', key: 'zeta', email: 'jo@zeta.example', website: '' };

beforeEach(() => {
  resetConventionsCache();
  resetResolverCache();
  process.env.SLACK_BOT_TOKEN = 'xoxb-test';
  setWelcomeLinks();
});
afterEach(() => {
  delete process.env.PUBLIC_URL;
});

describe('setting up a client from the Home tab', () => {
  it('goes from the form to a card to the channels', async () => {
    const s = setup();
    await handleOnboardingStart(s.tap(LEAD));
    assert.strictEqual(s.views.open.mock.calls[0].arguments[0].view.callback_id, 'onboarding_form');

    await handleOnboardingForm(s.submit(LEAD, FIELDS));
    assert.deepStrictEqual(s.args.ack.mock.calls.at(-1)?.arguments, []);
    const [card] = s.store[SALES];
    assert.match(card.text, /New client to set up: Zeta/);

    await handleOnboardingEdit(s.tap(LEAD, card));
    const form = s.views.open.mock.calls[1].arguments[0].view;
    assert.strictEqual(form.blocks[0].element.initial_value, 'Zeta');
    assert.deepStrictEqual(JSON.parse(form.private_metadata), { channelId: SALES, ts: card.ts, rev: 1 });

    await handleOnboardingApprove(s.tap(LEAD, card));
    assert.strictEqual(s.args.respond.mock.callCount(), 0);
    assert.strictEqual(s.client.conversations.create.mock.callCount(), 2);
  });

  it('has the welcome message in the form, and sends it as it was changed there', async () => {
    const s = setup();
    await handleOnboardingForm(s.submit(LEAD, FIELDS));
    const [card] = s.store[SALES];
    await handleOnboardingEdit(s.tap(LEAD, card));
    const form = s.views.open.mock.calls[0].arguments[0].view;
    const field = form.blocks.find((/** @type {any} */ b) => b.block_id === 'welcome');
    assert.match(JSON.stringify(field.element.initial_value), /Welcome to our slack!/);

    const meta = { channelId: SALES, ts: card.ts, rev: 1 };
    await handleOnboardingForm(s.submit(LEAD, { ...FIELDS, welcome: ' ' }, meta));
    assert.deepStrictEqual(Object.keys(s.args.ack.mock.calls.at(-1)?.arguments[0].errors), ['welcome']);

    await handleOnboardingForm(s.submit(LEAD, { ...FIELDS, welcome: 'Hi Zeta, *welcome*!' }, meta));
    await handleOnboardingApprove(s.tap(LEAD, card, 2));
    assert.deepStrictEqual(
      s.store.C0NEWZETAPIXELUP.map((/** @type {any} */ m) => m.text),
      ['Hi Zeta, *welcome*!'],
    );
  });

  it('is for approvers only, at every step', async () => {
    const s = setup();
    await handleOnboardingStart(s.tap(OTHER));
    await handleContraConnect(s.tap(OTHER));
    assert.strictEqual(s.views.open.mock.callCount(), 0);
    await handleOnboardingForm(s.submit(OTHER, FIELDS));
    assert.strictEqual(s.args.ack.mock.calls.at(-1)?.arguments[0].response_action, 'errors');
    assert.strictEqual(s.store[SALES].length, 0);
    await handleOnboardingForm(s.submit(LEAD, FIELDS));
    await handleOnboardingEdit(s.tap(OTHER, s.store[SALES][0]));
    await handleOnboardingApprove(s.tap(OTHER, s.store[SALES][0]));
    assert.strictEqual(s.args.respond.mock.callCount(), 2);
    assert.strictEqual(s.client.conversations.create.mock.callCount(), 0);
  });

  it('shows what is wrong beside the field', async () => {
    const s = setup();
    await handleOnboardingForm(s.submit(LEAD, { ...FIELDS, email: 'nope' }));
    const { response_action, errors } = s.args.ack.mock.calls[0].arguments[0];
    assert.strictEqual(response_action, 'errors');
    assert.deepStrictEqual(Object.keys(errors), ['email']);
  });

  it('answers Slack in time when the checks are slow, and still saves', async () => {
    const s = setup();
    const list = s.client.conversations.list;
    s.client.conversations.list = async (/** @type {any} */ a) => {
      await new Promise((r) => setTimeout(r, 2700));
      return list(a);
    };
    await handleOnboardingForm(s.submit(LEAD, FIELDS));
    assert.strictEqual(s.args.ack.mock.callCount(), 1);
    assert.strictEqual(s.args.ack.mock.calls[0].arguments[0].response_action, 'update');
    assert.match(JSON.stringify(s.views.update.mock.calls[0].arguments[0].view), /Saved/);
    assert.strictEqual(s.store[SALES].length, 1);
  });

  it('tells the person when Slack fails', async () => {
    const s = setup();
    s.client.conversations.history = async () => {
      throw slackError('internal_error');
    };
    await handleOnboardingApprove(s.tap(LEAD, { ts: '1.0' }));
    assert.match(s.args.respond.mock.calls[0].arguments[0].text, /Something went wrong/);
  });
});

describe('connecting Contra from Slack', () => {
  it('gives a link to send when the bot has a web address', async () => {
    process.env.PUBLIC_URL = 'https://bot.example';
    const s = setup();
    await handleContraConnect(s.tap(LEAD));
    const { view } = s.views.open.mock.calls[0].arguments[0];
    assert.match(JSON.stringify(view), /https:\/\/bot\.example\/contra\/connect\/[a-z0-9]+\.[\w-]+/);
  });

  it('turns down an address without a code', async () => {
    const s = setup();
    await handleContraFinish(s.submit(LEAD, { address: 'http://127.0.0.1:8976/callback' }));
    assert.strictEqual(s.args.ack.mock.calls[0].arguments[0].response_action, 'errors');
    assert.strictEqual(s.store[SALES].length, 0);
  });

  it('says when a sign-in can’t be finished', async () => {
    const s = setup();
    await handleContraFinish(s.submit(LEAD, { address: 'http://127.0.0.1:8976/callback?code=a&state=b' }));
    assert.match(JSON.stringify(s.views.update.mock.calls[0].arguments[0].view), /didn’t work/);
    assert.strictEqual(s.store[SALES].length, 0);
  });
});

describe('the Home tab', () => {
  it('has the section only for the people who set up clients', () => {
    assert.ok(!JSON.stringify(buildAppHomeView()).includes('onboarding_start'));
    const on = JSON.stringify(
      buildAppHomeView(null, false, null, { connected: true, account: '@owner', warning: 'W!' }),
    );
    assert.match(on, /Contra is connected as @owner/);
    assert.match(on, /W!/);
    const off = JSON.stringify(buildAppHomeView(null, false, null, { connected: false, account: '', warning: '' }));
    assert.match(off, /Contra isn’t connected/);
    assert.match(off, /contra_connect/);
  });
});
