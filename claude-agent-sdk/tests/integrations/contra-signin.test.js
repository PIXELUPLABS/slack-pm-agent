import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'contra-signin-'));
process.env.MCP_AUTH_DIR = dir;
delete process.env.CONTRA_MCP_TOKEN;
delete process.env.CONTRA_MCP_URL;

const {
  beginSignIn,
  connectLink,
  contraAccessToken,
  contraDir,
  contraStatus,
  finishSignIn,
  forgetContra,
  LINK_LIFE_MS,
  linkProblem,
  publicBase,
  readReturnAddress,
  saveContraAccount,
  storageWarning,
} = await import('../../integrations/contra-signin.js');
const { answer } = await import('../../integrations/signin-server.js');

after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => forgetContra());

const quiet = { info: () => {}, error: () => {} };
const env = /** @type {any} */ ({ PUBLIC_URL: 'https://bot.example', SLACK_BOT_TOKEN: 'xoxb-test' });

/** Contra's sign-in, with tokens that are replaced on each use. */
function fakeContra() {
  const seen = { registered: 0, token: /** @type {URLSearchParams[]} */ ([]) };
  const state = { refresh: '', n: 0, fail: /** @type {null | { status: number, body: any }} */ (null) };
  const base = 'https://contra.com/api/mcp/oauth';
  const json = (/** @type {any} */ body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchFn = /** @type {typeof fetch} */ (
    async (input, init) => {
      const url = String(input);
      if (url.includes('oauth-protected-resource')) {
        return json({
          resource: 'https://contra.com/mcp',
          authorization_servers: ['https://contra.com'],
          scopes_supported: ['mcp:tools'],
        });
      }
      if (url.includes('.well-known')) {
        return json({
          issuer: 'https://contra.com',
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      }
      if (url === `${base}/register`) {
        seen.registered++;
        return json({ ...JSON.parse(String(init?.body)), client_id: `client-${seen.registered}` }, 201);
      }
      if (url === `${base}/token`) {
        const body = new URLSearchParams(String(init?.body));
        seen.token.push(body);
        if (state.fail) return json(state.fail.body, state.fail.status);
        if (body.get('grant_type') === 'refresh_token' && body.get('refresh_token') !== state.refresh) {
          return json({ error: 'invalid_grant', error_description: 'reused' }, 400);
        }
        state.n++;
        state.refresh = `refresh-${state.n}`;
        return json({
          access_token: `access-${state.n}`,
          token_type: 'bearer',
          expires_in: 3600,
          refresh_token: state.refresh,
        });
      }
      return json({}, 404);
    }
  );
  return { fetch: fetchFn, seen, state };
}

/** @param {ReturnType<typeof fakeContra>} contra @param {string} [redirectUri] */
async function signIn(contra, redirectUri) {
  const url = new URL(await beginSignIn({ fetch: contra.fetch, ...(redirectUri && { redirectUri }) }));
  await finishSignIn({ code: 'the-code', state: url.searchParams.get('state') || '', fetch: contra.fetch });
  return url;
}

describe('signing in to Contra', () => {
  it('goes to contra.com with a one-time proof, and keeps the login', async () => {
    const contra = fakeContra();
    assert.deepStrictEqual(contraStatus(), { connected: false, account: '' });
    const url = await signIn(contra);
    assert.strictEqual(url.origin + url.pathname, 'https://contra.com/api/mcp/oauth/authorize');
    assert.strictEqual(url.searchParams.get('code_challenge_method'), 'S256');
    assert.strictEqual(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:8976/callback');
    assert.strictEqual(url.searchParams.get('scope'), 'mcp:tools');
    assert.ok(contra.seen.token[0].get('code_verifier'));
    saveContraAccount('@owner');
    assert.deepStrictEqual(contraStatus(), { connected: true, account: '@owner' });
    assert.strictEqual(await contraAccessToken({ fetch: contra.fetch }), 'access-1');
  });

  it('accepts only the latest sign-in, and each one once', async () => {
    const contra = fakeContra();
    const stateOf = async () => new URL(await beginSignIn({ fetch: contra.fetch })).searchParams.get('state') || '';
    const first = await stateOf();
    const second = await stateOf();
    assert.strictEqual(contra.seen.registered, 1, 'the registration is reused');
    const finish = (/** @type {string} */ state) => finishSignIn({ code: 'c', state, fetch: contra.fetch });
    await assert.rejects(finish(first), /replaced by a newer one/);
    await finish(second);
    await assert.rejects(finish(second), /replaced by a newer one/);
    await assert.rejects(finishSignIn({ code: '', state: '', error: 'access_denied' }), /cancelled/);
  });

  it('keeps the working login when a new sign-in fails', async () => {
    const contra = fakeContra();
    await signIn(contra);
    contra.state.fail = { status: 400, body: { error: 'invalid_grant' } };
    await assert.rejects(signIn(contra));
    assert.strictEqual(contraStatus().connected, true);
  });

  it('refreshes once however many ask, and saves the replacement', async () => {
    const contra = fakeContra();
    await signIn(contra);
    const later = Date.now() + 2 * 3600_000;
    const tokens = await Promise.all([1, 2, 3].map(() => contraAccessToken({ fetch: contra.fetch, now: later })));
    assert.deepStrictEqual(tokens, ['access-2', 'access-2', 'access-2']);
    assert.strictEqual(contra.seen.token.length, 2);
    assert.strictEqual(JSON.parse(readFileSync(join(dir, 'contra.json'), 'utf8')).tokens.refresh_token, 'refresh-2');
    // The replacement works in turn.
    assert.strictEqual(await contraAccessToken({ fetch: contra.fetch, rejected: 'access-2' }), 'access-3');
  });

  it('tells a sign-in that ended from Contra being down', async () => {
    const contra = fakeContra();
    await assert.rejects(contraAccessToken({ fetch: contra.fetch }), { name: 'ContraAuthError', reason: 'never' });
    await signIn(contra);
    const ask = () => contraAccessToken({ fetch: contra.fetch, rejected: 'access-1' });
    contra.state.fail = { status: 503, body: { error: 'server_error' } };
    await assert.rejects(ask(), (/** @type {any} */ e) => e.name !== 'ContraAuthError');
    contra.state.fail = { status: 400, body: { error: 'invalid_grant' } };
    await assert.rejects(ask(), { name: 'ContraAuthError', reason: 'expired' });
  });

  it('reads the address the browser landed on', () => {
    const address = ' http://127.0.0.1:8976/callback?code=abc&state=xyz ';
    assert.deepStrictEqual(readReturnAddress(address), { code: 'abc', state: 'xyz', error: '' });
    assert.deepStrictEqual(readReturnAddress('hello'), { code: '', state: '', error: '' });
  });
});

describe('the link to send', () => {
  it('needs an https address, and Railway’s is found by itself', () => {
    assert.strictEqual(connectLink({ env: /** @type {any} */ ({ SLACK_BOT_TOKEN: 'x' }) }), '');
    assert.strictEqual(publicBase(/** @type {any} */ ({ PUBLIC_URL: 'http://bot.example' })), '');
    assert.strictEqual(
      publicBase(/** @type {any} */ ({ RAILWAY_PUBLIC_DOMAIN: 'x.up.railway.app' })),
      'https://x.up.railway.app',
    );
  });

  it('works for 48 hours, can’t be made up, and stops working once used', async () => {
    const now = Date.now();
    const token = connectLink({ env, now }).split('/').pop() || '';
    assert.strictEqual(linkProblem(token, { env, now }), '');
    assert.match(linkProblem(token, { env, now: now + LINK_LIFE_MS + 1 }), /expired/);
    assert.match(linkProblem(`${(now + 1).toString(36)}.${token.split('.')[1]}`, { env, now }), /isn't valid/);
    assert.match(linkProblem(token, { env: { ...env, SLACK_BOT_TOKEN: 'other' }, now }), /isn't valid/);
    await new Promise((r) => setTimeout(r, 5));
    await signIn(fakeContra());
    assert.match(linkProblem(token, { env, now: Date.now() }), /already used/);
  });

  it('starts nothing when it is opened, only when the button is pressed', async () => {
    const contra = fakeContra();
    const url = new URL(connectLink({ env })).pathname;
    const options = { env, fetch: contra.fetch, logger: quiet };
    const opened = await answer({ method: 'GET', url }, options);
    assert.strictEqual(opened.status, 200);
    assert.strictEqual(contra.seen.registered, 0);
    const pressed = await answer({ method: 'POST', url }, options);
    assert.strictEqual(pressed.status, 303);
    const target = new URL(pressed.location || '');
    assert.strictEqual(target.host, 'contra.com');
    assert.strictEqual(target.searchParams.get('redirect_uri'), 'https://bot.example/contra/callback');

    let connected = 0;
    const back = { ...options, onConnected: () => void connected++ };
    const wrong = await answer({ method: 'GET', url: '/contra/callback?code=c&state=nope' }, back);
    assert.strictEqual(wrong.status, 400);
    const state = target.searchParams.get('state');
    const right = await answer({ method: 'GET', url: `/contra/callback?code=c&state=${state}` }, back);
    assert.strictEqual(right.status, 200);
    assert.ok(!JSON.stringify(right).includes('access-'));
    assert.strictEqual(connected, 1);
  });

  it('is a dead end anywhere else', async () => {
    for (const url of ['/', '/contra/connect/', '/contra/connect/nope', '/data/mcp-auth/contra.json']) {
      const { status } = await answer({ method: 'GET', url }, { env, logger: quiet });
      assert.ok(status === 404 || status === 410, url);
    }
  });
});

describe('where the login is kept', () => {
  it('uses the Railway volume, and warns when there is none', () => {
    const railway = { RAILWAY_ENVIRONMENT_NAME: 'production' };
    assert.strictEqual(
      contraDir(/** @type {any} */ ({ ...railway, RAILWAY_VOLUME_MOUNT_PATH: '/data' })),
      '/data/mcp-auth',
    );
    assert.match(storageWarning(/** @type {any} */ (railway)), /lost at the next deploy/);
    assert.strictEqual(storageWarning(/** @type {any} */ ({ ...railway, RAILWAY_VOLUME_MOUNT_PATH: '/data' })), '');
    assert.strictEqual(storageWarning(/** @type {any} */ ({})), '');
  });

  it('treats a broken file as signed out', () => {
    writeFileSync(join(dir, 'contra.json'), '{"tokens":');
    assert.strictEqual(contraStatus().connected, false);
  });
});
