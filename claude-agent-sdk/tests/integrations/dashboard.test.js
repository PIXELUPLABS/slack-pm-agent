import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import {
  createDashboardProject,
  dashboardConfig,
  getDashboardView,
  runDashboardAction,
} from '../../integrations/dashboard.js';

const env = { DASHBOARD_BOT_KEY: 'k'.repeat(64), DASHBOARD_URL: 'https://dash.example.com/' };

/**
 * @param {number} status
 * @param {any} json
 */
const fakeFetch = (status, json) =>
  mock.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => json }));

describe('dashboardConfig', () => {
  it('needs the key, and never falls back to an unauthenticated call', () => {
    assert.throws(() => dashboardConfig({}), /DASHBOARD_BOT_KEY is not set/);
  });

  it('only sends the key over https (or to localhost)', () => {
    assert.throws(() => dashboardConfig({ ...env, DASHBOARD_URL: 'http://dash.example.com' }), /must be https/);
    assert.strictEqual(
      dashboardConfig({ ...env, DASHBOARD_URL: 'http://localhost:5173' }).baseUrl,
      'http://localhost:5173',
    );
    assert.strictEqual(dashboardConfig(env).baseUrl, 'https://dash.example.com');
  });

  it('defaults to the live hub', () => {
    assert.match(dashboardConfig({ DASHBOARD_BOT_KEY: 'x' }).baseUrl, /client-dashboard\.design-eb6\.workers\.dev$/);
  });
});

describe('getDashboardView', () => {
  it('sends the key as a bearer token and returns the view', async () => {
    const fetch = fakeFetch(200, { ok: true, project: { slug: 'reo' }, tasks: [] });
    const view = await getDashboardView('reo', { env, fetch: /** @type {any} */ (fetch) });
    assert.deepStrictEqual(view, { project: { slug: 'reo' }, tasks: [] });
    const [url, init] = /** @type {any} */ (fetch.mock.calls[0].arguments);
    assert.strictEqual(url, 'https://dash.example.com/api/bot/reo');
    assert.strictEqual(init.method, 'GET');
    assert.strictEqual(init.headers.Authorization, `Bearer ${env.DASHBOARD_BOT_KEY}`);
    assert.strictEqual(init.redirect, 'error');
  });

  it('refuses a link that is not a dashboard slug, before any request', async () => {
    const fetch = fakeFetch(200, { ok: true });
    await assert.rejects(
      getDashboardView('../team', { env, fetch: /** @type {any} */ (fetch) }),
      /Not a dashboard link/,
    );
    assert.strictEqual(fetch.mock.callCount(), 0);
  });

  it('explains a refused key', async () => {
    const fetch = fakeFetch(401, { ok: false, error: 'Unauthorized.' });
    await assert.rejects(
      getDashboardView('reo', { env, fetch: /** @type {any} */ (fetch) }),
      /Unauthorized\..*DASHBOARD_BOT_KEY matches BOT_API_KEY/,
    );
  });
});

describe('runDashboardAction', () => {
  it('posts the change with its key and who approved it', async () => {
    const fetch = fakeFetch(201, { ok: true, id: 'abc', duplicate: false });
    const result = await runDashboardAction(
      'reo',
      { action: 'set_task_status', task_id: 't1', status: 'done' },
      { key: 'p1:0', approvedBy: 'Daksh', env, fetch: /** @type {any} */ (fetch) },
    );
    assert.deepStrictEqual(result, { id: 'abc', duplicate: false });
    const init = /** @type {any} */ (fetch.mock.calls[0].arguments[1]);
    assert.strictEqual(init.method, 'POST');
    assert.deepStrictEqual(JSON.parse(init.body), {
      action: 'set_task_status',
      task_id: 't1',
      status: 'done',
      key: 'p1:0',
      approved_by: 'Daksh',
    });
  });

  it('reports a repeat as a duplicate', async () => {
    const fetch = fakeFetch(200, { ok: true, id: 'abc', duplicate: true });
    const result = await runDashboardAction(
      'reo',
      { action: 'post_update', body: 'x' },
      { key: 'p1:0', env, fetch: /** @type {any} */ (fetch) },
    );
    assert.strictEqual(result.duplicate, true);
  });

  it('needs a key, so a retry can never repeat a change', async () => {
    await assert.rejects(
      runDashboardAction('reo', { action: 'post_update', body: 'x' }, /** @type {any} */ ({ env })),
      /needs a key/,
    );
  });

  it("surfaces the dashboard's own refusal", async () => {
    const fetch = fakeFetch(400, { ok: false, error: "This task's status comes from its subtasks." });
    await assert.rejects(
      runDashboardAction(
        'reo',
        { action: 'set_task_status', task_id: 't', status: 'done' },
        { key: 'k', env, fetch: /** @type {any} */ (fetch) },
      ),
      /comes from its subtasks/,
    );
  });
});

describe('createDashboardProject', () => {
  const create = (/** @type {any} */ fetch) =>
    createDashboardProject('zeta', { name: 'Zeta', website: 'zeta.example' }, { key: 'onboarding:1', env, fetch });

  it('says whether the dashboard could', async () => {
    assert.strictEqual(await create(fakeFetch(201, { ok: true, id: 'abc', duplicate: false })), true);
    assert.strictEqual(await create(fakeFetch(400, { error: 'unknown action' })), false);
  });

  it('does not take an outage for a no', async () => {
    await assert.rejects(create(fakeFetch(503, { error: 'down' })));
  });
});
