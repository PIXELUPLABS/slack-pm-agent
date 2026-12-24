/**
 * The client dashboard's bot endpoint (PIXELUP LABS client dashboard, /api/bot/<link>).
 *
 * Two calls, both team-level and both behind the dashboard's bot key:
 *   GET  /api/bot/<link>  the project, this week, its team, workstreams, tasks and latest updates
 *   POST /api/bot/<link>  one change: post_update (always a draft), add_link, set_task_status,
 *                         add_task (hidden from the client by default) or flag_client_input
 *
 * The dashboard decides what is allowed and logs every change as "<name> via Slack". Each POST carries a
 * `key`; sending the same key again answers with the first result instead of making the change twice, so
 * a retried approval can never double-post.
 *
 * `createDashboardProject` is a third, not there yet on the dashboard's side.
 *
 * Only the approval executor and an approved onboarding write through here. The scheduled sync reads, and the agent never sees this.
 */

const DEFAULT_URL = 'https://client-dashboard.design-eb6.workers.dev';
const TIMEOUT_MS = 20_000;
/** A dashboard link: lowercase letters, digits and dashes, the same rule the dashboard uses. */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * @typedef {Object} DashboardTask
 * @property {string} id
 * @property {string} title
 * @property {'up_next' | 'in_progress' | 'in_review' | 'done'} status
 * @property {string} workstream_id
 * @property {number} week
 * @property {string | null} owner_id
 * @property {boolean} needs_client_input
 * @property {boolean} client_visible
 * @property {string | null} parent_id
 * @property {boolean} has_subtasks
 */

/**
 * @typedef {Object} DashboardView
 * @property {{ slug: string, name: string, client_name: string, chat: string, archived: boolean, kickoff_date: string, timezone: string, today: string, current_week: number, total_weeks: number }} project
 * @property {Array<{ id: string, name: string, role: string | null }>} team
 * @property {Array<{ id: string, slug: string, name: string, start_week: number, end_week: number }>} workstreams
 * @property {DashboardTask[]} tasks
 * @property {Array<{ id: string, published: boolean, created_at: string, body: string }>} recent_updates
 */

export class DashboardError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   */
  constructor(message, status = 0) {
    super(message);
    this.name = 'DashboardError';
    this.status = status;
  }
}

/**
 * Where the dashboard is and the key to use. Missing key → a clear error, never an unauthenticated call.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ baseUrl: string, key: string }}
 */
export function dashboardConfig(env = process.env) {
  const key = env.DASHBOARD_BOT_KEY?.trim();
  if (!key) {
    throw new DashboardError(
      'DASHBOARD_BOT_KEY is not set. Add the dashboard bot key to .env (the same value as BOT_API_KEY on the dashboard Worker).',
    );
  }
  const baseUrl = (env.DASHBOARD_URL?.trim() || DEFAULT_URL).replace(/\/+$/, '');
  if (!/^https:\/\//.test(baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl)) {
    // The key travels in a header, so only https leaves this machine.
    throw new DashboardError(`DASHBOARD_URL must be https (or http://localhost for local testing): ${baseUrl}`);
  }
  return { baseUrl, key };
}

/**
 * @param {string} slug
 * @returns {string}
 */
function checkSlug(slug) {
  if (typeof slug !== 'string' || !SLUG.test(slug)) throw new DashboardError(`Not a dashboard link: "${slug}".`);
  return slug;
}

/**
 * @param {{ method: 'GET' | 'POST', slug: string, body?: any, env?: NodeJS.ProcessEnv, fetch?: typeof fetch }} args
 * @returns {Promise<any>}
 */
async function call({ method, slug, body, env, fetch: fetchFn = fetch }) {
  const { baseUrl, key } = dashboardConfig(env);
  const url = `${baseUrl}/api/bot/${checkSlug(slug)}`;
  /** @type {Response} */
  let res;
  try {
    res = await fetchFn(url, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new DashboardError(`Could not reach the dashboard: ${/** @type {Error} */ (e).message}`);
  }
  /** @type {any} */
  let json = null;
  try {
    json = await res.json();
  } catch {
    // Handled below: a non-JSON answer is an error whatever its status.
  }
  if (!res.ok || !json?.ok) {
    const reason = json?.error || `HTTP ${res.status}`;
    const hint =
      res.status === 401
        ? ' (the dashboard refused the key: check DASHBOARD_BOT_KEY matches BOT_API_KEY on the Worker)'
        : res.status === 503
          ? ' (the dashboard has no bot key set)'
          : '';
    throw new DashboardError(`Dashboard ${method} /${slug}: ${reason}${hint}`, res.status);
  }
  return json;
}

/**
 * Read one project's dashboard, team-level.
 * @param {string} slug
 * @param {{ env?: NodeJS.ProcessEnv, fetch?: typeof fetch }} [options]
 * @returns {Promise<DashboardView>}
 */
export async function getDashboardView(slug, options = {}) {
  const { ok, ...view } = await call({ method: 'GET', slug, ...options });
  return /** @type {DashboardView} */ (view);
}

/**
 * Make one change. `change` is the action and its fields; `key` makes it safe to retry.
 * @param {string} slug
 * @param {Record<string, any>} change
 * @param {{ key: string, approvedBy?: string, env?: NodeJS.ProcessEnv, fetch?: typeof fetch }} options
 * @returns {Promise<{ id: string, duplicate: boolean }>}
 */
export async function runDashboardAction(slug, change, { key, approvedBy, ...options }) {
  if (!key) throw new DashboardError('Every dashboard change needs a key, so a retry cannot repeat it.');
  const body = { ...change, key, ...(approvedBy ? { approved_by: approvedBy } : {}) };
  const json = await call({ method: 'POST', slug, body, ...options });
  return { id: json.id, duplicate: Boolean(json.duplicate) };
}

/**
 * Make a new project's dashboard, with the client's short name as its link.
 *
 * THE DASHBOARD CAN'T DO THIS YET. It is what the bot will send once it can, and it stays off until
 * `onboarding.create_dashboard` is true. Until then false comes back, and a person makes the dashboard.
 * @param {string} slug
 * @param {{ name: string, website: string }} project
 * @param {{ key: string, approvedBy?: string, env?: NodeJS.ProcessEnv, fetch?: typeof fetch }} options
 * @returns {Promise<boolean>} False when the dashboard doesn't know how.
 */
export async function createDashboardProject(slug, { name, website }, options) {
  try {
    await runDashboardAction(slug, { action: 'create_project', client_name: name, website }, options);
    return true;
  } catch (e) {
    if (e instanceof DashboardError && [400, 404, 405, 501].includes(e.status)) return false;
    throw e;
  }
}
