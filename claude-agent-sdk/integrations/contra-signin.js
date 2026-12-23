import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

import { CONTRA_MCP, serverUrl } from './mcp-servers.js';

/**
 * Signing in to Contra, and keeping that sign-in alive.
 *
 * The owner of the Contra account opens a link, signs in on contra.com and is sent back with a one-time code,
 * which is swapped for a login kept in one file. No password or key is ever typed here or in Slack.
 *
 *  - Whoever starts a sign-in finishes it: the link and the code belong to the process that made them, so the
 *    live bot makes its own link (`listeners/views/contra-signin.js`) and keeps its own login.
 *  - Contra replaces the refresh token each time it is used. A lost or reused one means signing in again, so
 *    refreshes run one at a time and the new token is on disk before anything uses it. It also means a login
 *    can't be shared with another app or copied to a second machine.
 *  - A new sign-in only replaces the working login once it has succeeded.
 */

export const LINK_LIFE_MS = 48 * 60 * 60 * 1000;
/** Contra sends the browser here when the bot has no address of its own. The page won't load; its address is pasted back. */
export const LOCAL_REDIRECT = 'http://127.0.0.1:8976/callback';
const SIGN_IN_LIFE_MS = 30 * 60 * 1000;
/** Refresh when the access token has less than this long to live. */
const EXPIRY_SLACK_MS = 2 * 60 * 1000;

/** `never`: nobody signed in. `expired`: a sign-in was there and Contra no longer accepts it. */
export class ContraAuthError extends Error {
  /** @param {string} message @param {'never' | 'expired'} [reason] */
  constructor(message, reason = 'expired') {
    super(message);
    this.name = 'ContraAuthError';
    this.reason = reason;
  }
}

/**
 * @typedef {Object} Login
 * @property {any} client_information
 * @property {string} redirect_uri
 * @property {any} tokens
 * @property {number} tokens_obtained_at
 * @property {string} [account] - Who signed in, as Contra names them.
 *
 * @typedef {{ client_information: any, redirect_uri: string, state: string, code_verifier: string, started_at: number }} PendingSignIn
 */

// ---- Where it is kept -----------------------------------------------------------------------------

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
export function contraDir(env = process.env) {
  if (env.MCP_AUTH_DIR) return env.MCP_AUTH_DIR;
  return env.RAILWAY_VOLUME_MOUNT_PATH ? join(env.RAILWAY_VOLUME_MOUNT_PATH, 'mcp-auth') : './data/mcp-auth';
}

/**
 * A warning when the login would be lost at the next deploy: Railway keeps files only on a volume.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function storageWarning(env = process.env) {
  if (!env.RAILWAY_ENVIRONMENT_NAME && !env.RAILWAY_ENVIRONMENT && !env.RAILWAY_PROJECT_ID) return '';
  const volume = env.RAILWAY_VOLUME_MOUNT_PATH;
  if (volume && `${resolve(contraDir(env))}${sep}`.startsWith(`${resolve(volume)}${sep}`)) return '';
  return 'Railway has no volume for this bot, so the Contra sign-in is lost at the next deploy. Add a volume first.';
}

const loginPath = () => join(contraDir(), 'contra.json');
const pendingPath = () => join(contraDir(), 'contra-signin.json');

/** @param {string} path @returns {any} */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Written beside and moved into place, so a crash never leaves half a login. @param {string} path @param {any} data */
function writeJson(path, data) {
  mkdirSync(contraDir(), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** @returns {Login | null} */
function readLogin() {
  const login = readJson(loginPath());
  return login?.tokens?.access_token ? login : null;
}

/** @returns {{ connected: boolean, account: string }} */
export function contraStatus() {
  if (process.env[CONTRA_MCP.tokenEnv]) return { connected: true, account: '' };
  const login = readLogin();
  return { connected: Boolean(login), account: login?.account || '' };
}

/** Remember who signed in, for the Home tab. @param {string} account */
export function saveContraAccount(account) {
  const login = readLogin();
  if (login) writeJson(loginPath(), { ...login, account });
}

// ---- The link -------------------------------------------------------------------------------------

/**
 * The bot's own web address, or '' when it has none. Railway sets RAILWAY_PUBLIC_DOMAIN once a domain exists.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function publicBase(env = process.env) {
  const base = env.PUBLIC_URL?.trim() || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : '');
  return /^https:\/\/[^/\s]+\/*$/.test(base) ? base.replace(/\/+$/, '') : '';
}

/** @param {string} issued @param {NodeJS.ProcessEnv} env */
const signature = (issued, env) =>
  createHmac('sha256', env.SLACK_BOT_TOKEN || '')
    .update(`contra-connect:${issued}`)
    .digest('base64url');

/** @param {string} a @param {string} b */
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * A link to send to the owner of the Contra account. '' when the bot has no web address.
 * @param {{ env?: NodeJS.ProcessEnv, now?: number }} [options]
 * @returns {string}
 */
export function connectLink({ env = process.env, now = Date.now() } = {}) {
  const base = publicBase(env);
  if (!base || !env.SLACK_BOT_TOKEN) return '';
  const issued = now.toString(36);
  return `${base}/contra/connect/${issued}.${signature(issued, env)}`;
}

/**
 * Why a link can't be used, or '' when it can. It works for 48 hours, and not after a sign-in has succeeded.
 * @param {string} token
 * @param {{ env?: NodeJS.ProcessEnv, now?: number }} [options]
 * @returns {string}
 */
export function linkProblem(token, { env = process.env, now = Date.now() } = {}) {
  const [issued, mac, ...rest] = token.split('.');
  if (!issued || !mac || rest.length || !env.SLACK_BOT_TOKEN || !same(mac, signature(issued, env))) {
    return "This link isn't valid.";
  }
  const at = Number.parseInt(issued, 36);
  if (!(now - at < LINK_LIFE_MS)) return 'This link has expired.';
  if ((readLogin()?.tokens_obtained_at || 0) > at && readLogin()?.redirect_uri) return 'This link was already used.';
  return '';
}

// ---- Signing in ----------------------------------------------------------------------------------

/**
 * @param {string} redirectUri
 */
const clientMetadata = (redirectUri) => ({
  client_name: 'PIXELUP LABS Agent',
  redirect_uris: [redirectUri],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
  scope: 'mcp:tools',
});

/** @param {typeof fetch} fetchFn */
async function discover(fetchFn) {
  const info = await discoverOAuthServerInfo(serverUrl(CONTRA_MCP), { fetchFn });
  return {
    authServer: info.authorizationServerUrl,
    metadata: info.authorizationServerMetadata,
    resource: new URL(info.resourceMetadata?.resource || serverUrl(CONTRA_MCP)),
    scope: info.resourceMetadata?.scopes_supported?.join(' ') || 'mcp:tools',
  };
}

/**
 * Start a sign-in and return Contra's page for it. Starting another replaces it.
 * @param {{ redirectUri?: string, fetch?: typeof fetch }} [options]
 * @returns {Promise<string>}
 */
export async function beginSignIn({ redirectUri = LOCAL_REDIRECT, fetch: fetchFn = fetch } = {}) {
  const { authServer, metadata, resource, scope } = await discover(fetchFn);
  const last = readJson(pendingPath());
  const client_information =
    last?.redirect_uri === redirectUri && last?.client_information
      ? last.client_information
      : await registerClient(authServer, { metadata, clientMetadata: clientMetadata(redirectUri), scope, fetchFn });
  const state = randomBytes(24).toString('base64url');
  const { authorizationUrl, codeVerifier } = await startAuthorization(authServer, {
    metadata,
    clientInformation: client_information,
    redirectUrl: redirectUri,
    scope,
    state,
    resource,
  });
  writeJson(pendingPath(), {
    client_information,
    redirect_uri: redirectUri,
    state,
    code_verifier: codeVerifier,
    started_at: Date.now(),
  });
  return String(authorizationUrl);
}

/**
 * What Contra sent the browser back with, from the address of the page it landed on.
 * @param {string} address
 * @returns {{ code: string, state: string, error: string }}
 */
export function readReturnAddress(address) {
  try {
    const { searchParams } = new URL(address.trim().replace(/^<|>$/g, ''));
    return {
      code: searchParams.get('code') || '',
      state: searchParams.get('state') || '',
      error: searchParams.get('error') || '',
    };
  } catch {
    return { code: '', state: '', error: '' };
  }
}

/**
 * Finish the sign-in that `beginSignIn` started. Throws with a reason a person can act on.
 * @param {{ code: string, state: string, error?: string, fetch?: typeof fetch }} args
 * @returns {Promise<void>}
 */
export async function finishSignIn({ code, state, error, fetch: fetchFn = fetch }) {
  if (error) throw new Error(error === 'access_denied' ? 'The sign-in was cancelled.' : `Contra said: ${error}.`);
  /** @type {PendingSignIn | null} */
  const pending = readJson(pendingPath());
  if (!code || !state) throw new Error("That isn't the address Contra sent you to. It has code= in it.");
  if (!pending?.state || !same(state, pending.state)) throw new Error('That sign-in was replaced by a newer one.');
  if (Date.now() - pending.started_at > SIGN_IN_LIFE_MS) throw new Error('That sign-in took too long.');
  // One try per sign-in: the state is spent whatever happens next.
  writeJson(pendingPath(), { ...pending, state: '', code_verifier: '' });

  const { authServer, metadata, resource } = await discover(fetchFn);
  const tokens = await exchangeAuthorization(authServer, {
    metadata,
    clientInformation: pending.client_information,
    authorizationCode: code,
    codeVerifier: pending.code_verifier,
    redirectUri: pending.redirect_uri,
    resource,
    fetchFn,
  });
  writeJson(loginPath(), {
    client_information: pending.client_information,
    redirect_uri: pending.redirect_uri,
    tokens,
    tokens_obtained_at: Date.now(),
  });
}

/** Forget the login on this machine. */
export function forgetContra() {
  rmSync(loginPath(), { force: true });
  rmSync(pendingPath(), { force: true });
}

// ---- Keeping it alive ----------------------------------------------------------------------------

/** @type {Promise<string> | null} */
let refreshing = null;

/** @param {Login} login @param {typeof fetch} fetchFn @returns {Promise<string>} */
async function refresh(login, fetchFn) {
  const { authServer, metadata, resource } = await discover(fetchFn);
  try {
    const tokens = await refreshAuthorization(authServer, {
      metadata,
      clientInformation: login.client_information,
      refreshToken: login.tokens.refresh_token,
      resource,
      fetchFn,
    });
    writeJson(loginPath(), { ...login, tokens, tokens_obtained_at: Date.now() });
    return tokens.access_token;
  } catch (e) {
    // Contra said no, as opposed to being unreachable: only a new sign-in helps.
    if (e instanceof OAuthError && !(e instanceof ServerError)) {
      throw new ContraAuthError(`Contra no longer accepts this sign-in (${e.message}).`);
    }
    throw e;
  }
}

/**
 * An access token that works now.
 * @param {{ rejected?: string, fetch?: typeof fetch, now?: number }} [options] - `rejected`: a token Contra just refused.
 * @returns {Promise<string>}
 */
export async function contraAccessToken({ rejected, fetch: fetchFn = fetch, now = Date.now() } = {}) {
  const fixed = process.env[CONTRA_MCP.tokenEnv];
  if (fixed) {
    if (rejected === fixed) throw new ContraAuthError('Contra refused CONTRA_MCP_TOKEN.');
    return fixed;
  }
  if (refreshing) return refreshing;
  const login = readLogin();
  if (!login) throw new ContraAuthError('Nobody has signed in to Contra yet.', 'never');
  const { access_token, expires_in, refresh_token } = login.tokens;
  const expired =
    typeof expires_in === 'number' && now > login.tokens_obtained_at + expires_in * 1000 - EXPIRY_SLACK_MS;
  if (access_token !== rejected && !expired) return access_token;
  if (!refresh_token) throw new ContraAuthError('The Contra sign-in ran out.');
  refreshing = refresh(login, fetchFn).finally(() => {
    refreshing = null;
  });
  return refreshing;
}
