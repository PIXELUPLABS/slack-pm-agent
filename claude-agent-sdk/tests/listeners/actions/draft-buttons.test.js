import assert from 'node:assert';
import { after, before, describe, it, mock } from 'node:test';

import { fromRichText, toRichText } from '../../../approvals/draft-richtext.js';
import { openDrafts, postDraft } from '../../../approvals/draft-thread.js';
import { loadConventions } from '../../../config/index.js';
import { handleDraftEdit } from '../../../listeners/actions/draft-buttons.js';
import { handleDraftForm } from '../../../listeners/views/draft-form.js';
import { silenceSettings } from '../../../schedules/draft-pipeline.js';
import { fakeSlack, TEAM } from '../../fixtures/fake-slack.js';

const TEXT = 'Hey team, quick update:\n• The *logo* is final.';
const logger = /** @type {any} */ ({ info() {}, error: mock.fn() });
// The listeners read the real config, so this uses its test channel and its first client.
const conventions = loadConventions();
const settings = silenceSettings(conventions);
const [key, cfg] = Object.entries(settings.clients)[0];
const OUTSIDER = 'U0OUTSIDER';

describe('the Edit button on a draft', () => {
  /** @type {ReturnType<typeof fakeSlack>} */
  let slack;
  /** @type {any} */
  let client;
  /** @type {string} */
  let ts;
  const opened = mock.fn(async (/** @type {any} */ _args) => ({ ok: true }));
  const respond = mock.fn(async (/** @type {any} */ _args) => {});
  const tap = (/** @type {string} */ user) =>
    handleDraftEdit(
      /** @type {any} */ ({
        ack: async () => {},
        body: { channel: { id: settings.testChannel }, message: { ts }, user: { id: user }, trigger_id: 'T1' },
        client,
        logger,
        respond,
      }),
    );

  before(async () => {
    slack = fakeSlack({ [settings.testChannel]: [], [cfg.client_channel]: [] });
    slack.channels.push(
      { id: settings.testChannel, name: 'pixelup-bot', is_member: true },
      { id: cfg.client_channel, name: `${key}-pixelup`, is_member: true },
    );
    for (const id of [cfg.lead_designer, OUTSIDER]) {
      slack.users[id] = { id, team_id: TEAM, profile: { real_name: 'Lee Lead' } };
    }
    slack.clock.now = Date.now();
    client = { ...slack.client, views: { open: opened, update: mock.fn(async () => ({ ok: true })) } };
    const drafts = await openDrafts({ client, conventions, logger });
    ts = await postDraft(drafts, {
      feature: 'daily',
      key,
      channelId: settings.testChannel,
      date: '2026-12-23',
      text: TEXT,
      lead: "Here's today's update.",
    });
  });
  after(() => mock.restoreAll());

  it('tells someone who may not change it, only them, and opens nothing', async () => {
    await tap(OUTSIDER);
    assert.strictEqual(opened.mock.callCount(), 0);
    assert.strictEqual(respond.mock.calls[0].arguments[0].response_type, 'ephemeral');
    assert.match(respond.mock.calls[0].arguments[0].text, /can't change this one/);
  });

  it('opens the draft with its formatting, and saving posts a new version', async () => {
    await tap(cfg.lead_designer);
    const { trigger_id, view } = opened.mock.calls[0].arguments[0];
    assert.strictEqual(trigger_id, 'T1');
    assert.strictEqual(fromRichText(view.blocks[0].element.initial_value), TEXT);
    assert.match(view.blocks[1].elements[0].text, /until someone taps \*Approve and send\*/);

    /** @param {string} text */
    const submit = async (text) => {
      const ack = mock.fn(async (/** @type {any[]} */ ..._args) => {});
      const state = { values: { text: { value: { type: 'rich_text_input', rich_text_value: toRichText(text) } } } };
      const body = { user: { id: cfg.lead_designer }, view: { ...view, id: 'V1', state } };
      await handleDraftForm(/** @type {any} */ ({ ack, body, client, logger }));
      return ack.mock.calls[0].arguments[0];
    };
    const inThread = () => slack.store[settings.testChannel].filter((m) => m.thread_ts === ts);

    assert.strictEqual(await submit(TEXT), undefined);
    assert.strictEqual(inThread().length, 0, 'nothing was changed, so there is no new version');
    assert.strictEqual((await submit('x'.repeat(3000))).response_action, 'errors');
    assert.strictEqual(await submit(TEXT.replace('final', 'ready')), undefined);
    assert.strictEqual(inThread()[0].metadata.event_payload.text, TEXT.replace('final', 'ready'));
  });
});
