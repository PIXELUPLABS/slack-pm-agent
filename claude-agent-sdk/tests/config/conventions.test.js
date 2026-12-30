import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  conventionsSummary,
  findClientByChannel,
  formatTaskName,
  getClickUpUserId,
  isClientChannel,
  isConversationChannel,
  isLead,
  loadConventions,
  resolvePriority,
  validateConventions,
} from '../../config/index.js';

function validData() {
  return {
    agency: { name: 'Pixelup Labs', voice: 'Direct.' },
    clickup: {
      task_name_format: '[{client}] {title}',
      priorities: { urgent: 1, high: 2, normal: 3, low: 4 },
      default_priority: 'normal',
      statuses: ['to do', 'done'],
      default_status: 'to do',
    },
    clients: {
      acme: {
        display_name: 'Acme',
        channel_id: 'C0ACME',
        internal_channel_id: 'C0ACMEINT',
        list_id: 'L1',
        qa_list_id: 'L2',
        folder_id: 'F1',
      },
    },
    users: {
      U0LEAD: { name: 'Lead', clickup_user_id: 1, role: 'lead' },
      U0MEMBER: { name: 'Member', clickup_user_id: 2, role: 'member' },
    },
    channels: { drafts_channel_id: 'C0DRAFTS', conversation_channel_ids: ['C0TEAM1', 'C0TEAM2'] },
    client_updates: { enabled: false, days: ['tuesday', 'friday'], hour: 9, minute: 0, timezone: 'UTC' },
  };
}

describe('validateConventions', () => {
  it('accepts a valid config', () => {
    assert.deepStrictEqual(validateConventions(validData()), validData());
  });

  it('rejects a missing section', () => {
    const data = validData();
    delete data.users;
    assert.throws(() => validateConventions(data), /missing or invalid "users"/);
  });

  it('rejects an invalid role', () => {
    const data = validData();
    data.users.U0LEAD.role = 'admin';
    assert.throws(() => validateConventions(data), /role must be/);
  });

  it('accepts a teammate without a ClickUp account, but not a malformed ClickUp ID', () => {
    const data = validData();
    data.users.U0NOCLICKUP = { name: 'Nia New', role: 'member' };
    assert.deepStrictEqual(validateConventions(data), data);
    assert.strictEqual(getClickUpUserId(data, 'U0NOCLICKUP'), null);
    assert.match(conventionsSummary(data), /Nia New \(member, Slack U0NOCLICKUP, ClickUp none\)/);

    data.users.U0NOCLICKUP.clickup_user_id = '7';
    assert.throws(() => validateConventions(data), /clickup_user_id must be a number/);
  });

  it('rejects a client with missing fields', () => {
    const data = validData();
    delete data.clients.acme.list_id;
    assert.throws(() => validateConventions(data), /clients\.acme\.list_id/);
  });

  it('accepts an internal_lists section', () => {
    const data = validData();
    data.internal_lists = { automation_ideas: { display_name: 'Automation Ideas', list_id: 'L9' } };
    assert.deepStrictEqual(validateConventions(data), data);
  });

  it('rejects an internal_lists entry missing a field', () => {
    const data = validData();
    data.internal_lists = { automation_ideas: { display_name: 'Automation Ideas' } };
    assert.throws(() => validateConventions(data), /internal_lists\.automation_ideas\.list_id/);
  });

  it('rejects an invalid schedule day', () => {
    const data = validData();
    data.client_updates.days = ['tuesday', 'someday'];
    assert.throws(() => validateConventions(data), /invalid day "someday"/);
  });

  it('rejects a default priority not in priorities', () => {
    const data = validData();
    data.clickup.default_priority = 'blocker';
    assert.throws(() => validateConventions(data), /default_priority/);
  });

  it('accepts a valid client_response_watchdog block', () => {
    const data = /** @type {any} */ (validData());
    data.client_response_watchdog = { enabled: true, threshold_hours: 8 };
    assert.deepStrictEqual(validateConventions(data), data);
  });

  it('checks client_response_watchdog.quiet_hours', () => {
    const withQuiet = (/** @type {any} */ quiet_hours) => {
      const data = /** @type {any} */ (validData());
      data.client_response_watchdog = { enabled: true, quiet_hours };
      return data;
    };
    const night = { from: 0, until: 11, timezone: 'Asia/Kolkata' };
    assert.ok(validateConventions(withQuiet(night)));
    for (const bad of [null, { ...night, from: 24 }, { ...night, until: 0 }, { from: 0, timezone: 'Asia/Kolkata' }]) {
      assert.throws(() => validateConventions(withQuiet(bad)), /quiet_hours needs "from" and "until"/);
    }
    assert.throws(() => validateConventions(withQuiet({ ...night, timezone: 'IST-ish' })), /quiet_hours\.timezone/);
  });

  it('rejects a non-boolean client_response_watchdog.enabled', () => {
    const data = /** @type {any} */ (validData());
    data.client_response_watchdog = { enabled: 'yes' };
    assert.throws(() => validateConventions(data), /client_response_watchdog\.enabled must be a boolean/);
  });

  it('rejects a non-positive client_response_watchdog.threshold_hours', () => {
    const data = /** @type {any} */ (validData());
    data.client_response_watchdog = { enabled: true, threshold_hours: 0 };
    assert.throws(() => validateConventions(data), /threshold_hours must be a positive number/);
  });

  it('validates the optional standup transcript destination', () => {
    const valid = /** @type {any} */ (validData());
    valid.meeting_transcripts = { channel_id: 'C0TRANSCRIPTS', standup_channel_id: 'C0DAILYUPDATES' };
    assert.deepStrictEqual(validateConventions(valid), valid);

    const invalid = /** @type {any} */ (validData());
    invalid.meeting_transcripts = { channel_id: 'C0TRANSCRIPTS', standup_channel_id: 123 };
    assert.throws(() => validateConventions(invalid), /standup_channel_id must be a string/);
  });

  it('validates the tl;dv → sales threads block', () => {
    const valid = /** @type {any} */ (validData());
    valid.tldv_sales_threads = {
      enabled: true,
      tldv_channel_id: 'C0TLDV',
      sales_channel_id: 'C0SALES',
      lookback_days: 45,
    };
    assert.deepStrictEqual(validateConventions(valid), valid);

    const missing = /** @type {any} */ (validData());
    missing.tldv_sales_threads = { tldv_channel_id: 'C0TLDV' };
    assert.throws(() => validateConventions(missing), /tldv_sales_threads\.sales_channel_id must be a string/);

    const same = /** @type {any} */ (validData());
    same.tldv_sales_threads = { tldv_channel_id: 'C0SAME', sales_channel_id: 'C0SAME' };
    assert.throws(() => validateConventions(same), /must be different channels/);

    const badWindow = /** @type {any} */ (validData());
    badWindow.tldv_sales_threads = { tldv_channel_id: 'C0TLDV', sales_channel_id: 'C0SALES', max_hours_after_call: 0 };
    assert.throws(() => validateConventions(badWindow), /max_hours_after_call must be a number/);
  });
});

describe('daily_updates and client_sends', () => {
  /** @param {any} [daily] @param {any} [sends] @param {any} [alerts] */
  const problemsOf = (daily = {}, sends = {}, alerts = {}) => {
    const data = {
      ...validData(),
      silence_alerts: {
        test_channel: 'C0TESTCHAN',
        clients: {
          acme: {
            name: 'Acme',
            client_channel: 'C0ACMECLNT',
            internal_channel: 'C0ACMEINTL',
            lead_designer: 'U0DESIGNER',
            active: true,
          },
        },
        ...alerts,
      },
      daily_updates: { enabled: true, ...daily },
      client_sends: { live_clients: [], approvers: ['U0FOUNDER1'], ...sends },
    };
    try {
      validateConventions(data);
      return '';
    } catch (e) {
      return /** @type {Error} */ (e).message;
    }
  };

  it('accepts a full config', () => {
    assert.strictEqual(problemsOf({ days: ['monday'], hour: 21 }, { live_clients: ['acme'], expires_hour: 12 }), '');
    assert.strictEqual(problemsOf({}, {}, { test_clients: ['acme'] }), '');
  });

  it('refuses a client nobody listed, so a typo never looks live', () => {
    assert.match(problemsOf({}, { live_clients: ['acmee'] }), /live_clients has an unknown client "acmee"/);
    assert.match(problemsOf({}, {}, { test_clients: ['acmee'] }), /test_clients has an unknown client "acmee"/);
  });

  it('refuses a day that already has the main update, bad hours, and names instead of IDs', () => {
    assert.match(problemsOf({ days: ['tuesday'] }), /already has the main update/);
    assert.match(problemsOf({ hour: 24 }), /daily_updates\.hour/);
    assert.match(problemsOf({}, { expires_hour: 24 }), /client_sends\.expires_hour/);
    assert.match(problemsOf({}, { approvers: ['Daksh'] }), /client_sends\.approvers/);
    assert.match(problemsOf({}, { reminder: 'no' }), /client_sends\.reminder must be a boolean/);
    assert.match(problemsOf({ dry_run: false }), /belongs in silence_alerts/);
  });

  it('ships live for every active client, silence alerts included, with no midnight reminders and Fireflies off', () => {
    const c = /** @type {any} */ (loadConventions());
    const active = Object.keys(c.silence_alerts.clients).filter((k) => c.silence_alerts.clients[k].active);
    assert.deepStrictEqual([...c.client_sends.live_clients].sort(), active.sort());
    assert.deepStrictEqual([c.silence_alerts.dry_run, c.silence_alerts.alert_dry_run], [false, false]);
    assert.deepStrictEqual([c.progress_updates.reminder, c.client_sends.reminder], [false, false]);
    assert.strictEqual(c.meeting_transcripts.enabled, false);
  });
});

describe('call_recaps', () => {
  /** @param {Record<string, any>} [recaps] @param {Record<string, any>} [client] */
  function withRecaps(recaps = {}, client = {}) {
    const beta = {
      name: 'Beta',
      client_channel: 'C0BETACLNT',
      internal_channel: 'C0BETAINTL',
      email_domains: ['b.ai'],
    };
    return {
      ...validData(),
      silence_alerts: {
        test_channel: 'C0TESTCHAN',
        clients: {
          acme: {
            name: 'Acme',
            client_channel: 'C0ACMECLNT',
            internal_channel: 'C0ACMEINTL',
            lead_designer: 'U0DESIGNER',
            active: true,
            email_domains: ['acme.com'],
            ...client,
          },
          beta: { ...beta, lead_designer: 'U0DESIGNER', active: true },
        },
      },
      tldv_sales_threads: { tldv_channel_id: 'C0TLDVCHAN', sales_channel_id: 'C0SALESCHN' },
      call_recaps: { enabled: true, also_tag: ['U0FOUNDER1'], ...recaps },
    };
  }

  it('accepts a complete block', () => {
    assert.doesNotThrow(() => validateConventions(withRecaps()));
  });

  it('refuses settings that would not do what they say', () => {
    assert.throws(() => validateConventions(withRecaps({ wait_minutes: -1 })), /wait_minutes/);
    assert.throws(() => validateConventions(withRecaps({ also_tag: ['@arjun'] })), /also_tag/);
    assert.throws(() => validateConventions(withRecaps({ dry_run: false })), /dry_run belongs in silence_alerts/);
    assert.throws(() => validateConventions({ ...withRecaps(), silence_alerts: undefined }), /needs silence_alerts/);
  });

  it('refuses a mistyped email domain, or one two clients share', () => {
    assert.throws(() => validateConventions(withRecaps({}, { email_domains: ['@acme.com'] })), /invalid domain/);
    assert.throws(() => validateConventions(withRecaps({}, { email_domains: ['b.ai'] })), /share the email domain/);
  });
});

describe('loadConventions', () => {
  it('loads and validates the checked-in conventions.json', () => {
    const conventions = loadConventions();
    assert.ok(conventions.agency.name);
    assert.ok(Object.keys(conventions.clients).length > 0);
  });
});

describe('helpers', () => {
  const conventions = validateConventions(validData());

  it('findClientByChannel resolves a client channel', () => {
    assert.strictEqual(findClientByChannel(conventions, 'C0ACME')?.key, 'acme');
    assert.strictEqual(findClientByChannel(conventions, 'C0OTHER'), null);
  });

  it('isClientChannel is true only for client channels', () => {
    assert.strictEqual(isClientChannel(conventions, 'C0ACME'), true);
    assert.strictEqual(isClientChannel(conventions, 'C0DRAFTS'), false);
  });

  it('isConversationChannel allows any invited channel except client channels', () => {
    assert.strictEqual(isConversationChannel(conventions, 'C0ACMEINT'), true);
    assert.strictEqual(isConversationChannel(conventions, 'C0DRAFTS'), true);
    assert.strictEqual(isConversationChannel(conventions, 'C0TEAM1'), true); // extra conversation channel
    assert.strictEqual(isConversationChannel(conventions, 'C0TEAM2'), true);
    assert.strictEqual(isConversationChannel(conventions, 'C0RANDOM'), true); // any invited (non-client) channel
    assert.strictEqual(isConversationChannel(conventions, 'C0ACME'), false); // client channel — read-only, always
    assert.strictEqual(isConversationChannel(conventions, ''), false);
  });

  it('isLead follows config roles', () => {
    assert.strictEqual(isLead(conventions, 'U0LEAD'), true);
    assert.strictEqual(isLead(conventions, 'U0MEMBER'), false);
    assert.strictEqual(isLead(conventions, 'U0STRANGER'), false);
  });

  it('getClickUpUserId maps Slack to ClickUp', () => {
    assert.strictEqual(getClickUpUserId(conventions, 'U0LEAD'), 1);
    assert.strictEqual(getClickUpUserId(conventions, 'U0STRANGER'), null);
  });

  it('resolvePriority maps names and falls back to default', () => {
    assert.strictEqual(resolvePriority(conventions, 'urgent'), 1);
    assert.strictEqual(resolvePriority(conventions, undefined), 3);
    assert.strictEqual(resolvePriority(conventions, 'nonsense'), 3);
  });

  it('formatTaskName applies the naming convention', () => {
    assert.strictEqual(formatTaskName(conventions, 'acme', 'Fix header'), '[Acme] Fix header');
  });

  it('conventionsSummary has client keys and team IDs but no list/channel IDs', () => {
    const summary = conventionsSummary(conventions);
    assert.ok(summary.includes('acme'));
    assert.ok(summary.includes('Slack U0LEAD'));
    assert.ok(summary.includes('ClickUp 1'));
    assert.ok(!summary.includes('L1'));
    assert.ok(!summary.includes('C0ACME'));
  });
});

describe('onboarding config', () => {
  const onboarding = {
    enabled: true,
    dry_run: false,
    channel: 'C0SALESTEAM',
    approvers: ['U0LEADLEAD'],
    team: ['U0LEADLEAD'],
    payments_since: '2026-12-24',
  };
  const check = (/** @type {any} */ over) => () =>
    validateConventions({ ...validData(), onboarding: { ...onboarding, ...over } });

  it('accepts a full block, and none at all', () => {
    assert.doesNotThrow(check({ check_minutes: 10, welcome_sender: 'U0LEADLEAD', cards_to: 'U0LEADLEAD' }));
    assert.doesNotThrow(() => validateConventions(validData()));
  });

  it('names what is wrong', () => {
    assert.throws(check({ channel: '#sales' }), /onboarding.channel/);
    assert.throws(check({ approvers: [] }), /onboarding.approvers/);
    assert.throws(check({ team: ['Daksh'] }), /onboarding.team/);
    assert.throws(check({ payments_since: 'today' }), /onboarding.payments_since/);
    assert.throws(check({ check_minutes: 1 }), /onboarding.check_minutes/);
    assert.throws(check({ dashboard_owner: 'Monesh' }), /onboarding.dashboard_owner/);
    assert.throws(check({ cards_to: 'Daksh' }), /onboarding.cards_to/);
    assert.throws(check({ cards_to: 'U0OTHERONE' }), /onboarding.cards_to/, 'they could not approve it');
    assert.throws(check({ dry_run: 'no' }), /onboarding.dry_run/);
    assert.throws(check({ dry_run: true }), /needs silence_alerts.test_channel/);
  });

  it('is a test run unless dry_run is exactly false', async () => {
    const { onboardingSettings } = await import('../../approvals/onboarding-record.js');
    const settings = (/** @type {any} */ ob) =>
      onboardingSettings(/** @type {any} */ ({ onboarding: ob, silence_alerts: { test_channel: 'C0TESTCHAN' } }));
    assert.strictEqual(settings({ channel: 'C0SALESTEAM' }).channel, 'C0TESTCHAN');
    assert.strictEqual(settings({ channel: 'C0SALESTEAM', dry_run: false }).channel, 'C0SALESTEAM');
    assert.strictEqual(settings(undefined).enabled, false);
    // In a test run the cards stay where everyone can see them.
    assert.strictEqual(settings({ cards_to: 'U0LEADLEAD' }).cardsTo, '');
    assert.strictEqual(settings({ cards_to: 'U0LEADLEAD', dry_run: false }).cardsTo, 'U0LEADLEAD');
  });
});
