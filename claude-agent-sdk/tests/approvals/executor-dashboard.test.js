import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it, mock } from 'node:test';

import { canApprove, executeProposal } from '../../approvals/executor.js';
import { validateConventions } from '../../config/index.js';

const conventions = /** @type {any} */ ({
  users: {
    ULEAD: { name: 'Daksh Aswal', clickup_user_id: 1, role: 'lead' },
    UMEMBER: { name: 'Sam', clickup_user_id: 2, role: 'member' },
  },
});

/** @param {any[]} changes */
const proposalOf = (changes) =>
  /** @type {any} */ ({
    id: 'p1',
    type: 'dashboard_sync',
    requesterId: 'UMEMBER',
    status: 'approved',
    createdAt: Date.now(),
    payload: { slug: 'reo', projectName: 'Reo', channelId: 'C1', changes },
  });

const dashboardConfig = () => ({ baseUrl: 'https://dash.example.com', key: 'k' });

describe('dashboard_sync: who may approve', () => {
  it('is lead-only, even for the person the card was sent to', () => {
    const p = proposalOf([]);
    assert.strictEqual(canApprove(p, 'ULEAD', conventions), true);
    assert.strictEqual(canApprove(p, 'UMEMBER', conventions), false);
    assert.strictEqual(canApprove(p, 'USTRANGER', conventions), false);
  });
});

describe('dashboard_sync: executing', () => {
  it('says when a change was already made, instead of counting it twice', async () => {
    const runDashboardAction = mock.fn(async () => ({ id: 'x', duplicate: true }));
    const result = await executeProposal(
      proposalOf([{ action: 'add_link', fields: { url: 'https://example.com/a' } }]),
      conventions,
      undefined,
      undefined,
      { approverId: 'ULEAD', dashboard: { runDashboardAction, dashboardConfig } },
    );
    assert.match(result.summary, /^0 change\(s\) made .* 1 was already there, so it was not made again\./);
  });

  it('makes each change with its own key and the approver as author', async () => {
    const runDashboardAction = mock.fn(async () => ({ id: 'x', duplicate: false }));
    const result = await executeProposal(
      proposalOf([
        { action: 'set_task_status', fields: { task_id: 't1', status: 'in_review' } },
        { action: 'post_update', fields: { body: 'Logo v2 is with you.' } },
      ]),
      conventions,
      undefined,
      undefined,
      { approverId: 'ULEAD', dashboard: { runDashboardAction, dashboardConfig } },
    );
    assert.strictEqual(runDashboardAction.mock.callCount(), 2);
    assert.deepStrictEqual(/** @type {any} */ (runDashboardAction.mock.calls[0]).arguments, [
      'reo',
      { action: 'set_task_status', task_id: 't1', status: 'in_review' },
      { key: 'p1:0', approvedBy: 'Daksh' },
    ]);
    assert.strictEqual(/** @type {any} */ (runDashboardAction.mock.calls[1]).arguments[2].key, 'p1:1');
    assert.match(result.summary, /2 change\(s\) made on <https:\/\/dash\.example\.com\/reo\|\/reo>/);
    assert.match(result.summary, /draft/);
  });

  it('reports a partial failure without hiding what was made', async () => {
    let n = 0;
    const runDashboardAction = mock.fn(async () => {
      n += 1;
      if (n === 2) throw new Error('No such task_id on this project.');
      return { id: 'x', duplicate: false };
    });
    const result = await executeProposal(
      proposalOf([
        { action: 'flag_client_input', fields: { task_id: 't1', needs_client_input: true } },
        { action: 'set_task_status', fields: { task_id: 'gone', status: 'done' } },
      ]),
      conventions,
      undefined,
      undefined,
      { approverId: 'ULEAD', dashboard: { runDashboardAction, dashboardConfig } },
    );
    assert.match(result.summary, /1 change\(s\) made/);
    assert.match(result.summary, /1 could not be made:\n2\. No such task_id/);
  });

  it('fails the card when nothing could be made', async () => {
    const runDashboardAction = mock.fn(async () => {
      throw new Error('Dashboard POST /reo: Unauthorized.');
    });
    await assert.rejects(
      executeProposal(
        proposalOf([{ action: 'post_update', fields: { body: 'x' } }]),
        conventions,
        undefined,
        undefined,
        { approverId: 'ULEAD', dashboard: { runDashboardAction, dashboardConfig } },
      ),
      /Nothing was changed on \/reo/,
    );
  });
});

describe('dashboard_sync: config', () => {
  it('refuses a client-facing channel for the cards', () => {
    const fixture = JSON.parse(readFileSync(new URL('../fixtures/conventions.json', import.meta.url), 'utf8'));
    assert.throws(
      () => validateConventions({ ...fixture, dashboard_sync: { enabled: true, channel: 'acme-pixelup' } }),
      /the cards are for the team/,
    );
  });

  const base = JSON.parse(readFileSync(new URL('../fixtures/conventions.json', import.meta.url), 'utf8'));

  it('accepts a valid section', () => {
    assert.doesNotThrow(() =>
      validateConventions({
        ...base,
        dashboard_sync: {
          enabled: true,
          channel: 'client-dashboard-updates',
          hour: 19,
          minute: 0,
          projects: { reo: 'reo-internal' },
        },
      }),
    );
  });

  it('refuses a client-facing channel, a bad link, a bad time and a missing cards channel', () => {
    assert.throws(
      () =>
        validateConventions({
          ...base,
          dashboard_sync: {
            enabled: true,
            hour: 25,
            days: ['someday'],
            projects: { reo: 'reo-pixelup', 'Bad Link': 'x-internal' },
          },
        }),
      (/** @type {Error} */ e) =>
        /client-facing channel/.test(e.message) &&
        /invalid dashboard link "Bad Link"/.test(e.message) &&
        /hour must be/.test(e.message) &&
        /invalid day "someday"/.test(e.message) &&
        /channel is required/.test(e.message),
    );
  });
});
