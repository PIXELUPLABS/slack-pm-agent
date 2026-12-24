import { createServer } from 'node:http';

import { beginSignIn, finishSignIn, linkProblem, publicBase } from './contra-signin.js';

/**
 * The two web pages behind the Contra sign-in link. Only started when the bot has a web address.
 *
 *   /contra/connect/<token>  what the link opens: says what it is for, and a button that goes on to contra.com
 *   /contra/callback         where Contra sends the browser back
 *
 * Opening the link starts nothing, because Slack opens links too, to preview them. The button does.
 * Nothing here shows a token, and everything else is a 404.
 */

/** @typedef {{ info: Function, error: Function }} Logger */

/** @param {string} s */
const esc = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** @param {string} title @param {string} body - HTML. */
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:15vh auto;padding:0 1.5rem;color:#1d1c1d}
h1{font-size:1.4rem}button{font:inherit;font-weight:600;padding:.7rem 1.2rem;border:0;border-radius:8px;background:#1d1c1d;color:#fff;cursor:pointer}</style>
</head><body><h1>${esc(title)}</h1>${body}</body></html>`;

/** @param {string} text */
const p = (text) => `<p>${esc(text)}</p>`;

/**
 * Answer one request.
 * @param {{ method: string, url: string }} req
 * @param {{ onConnected?: () => void, logger?: Logger, env?: NodeJS.ProcessEnv, fetch?: typeof fetch }} [options]
 * @returns {Promise<{ status: number, html?: string, location?: string }>}
 */
export async function answer({ method, url }, { onConnected, logger = console, env = process.env, fetch } = {}) {
  const { pathname, searchParams } = new URL(url, 'http://localhost');
  const token = pathname.match(/^\/contra\/connect\/([\w.-]{1,200})$/)?.[1];
  if (token && (method === 'GET' || method === 'POST')) {
    const problem = linkProblem(token, { env });
    if (problem) return { status: 410, html: page(problem, p('Ask for a new one from the bot’s Home tab in Slack.')) };
    if (method === 'GET') {
      return {
        status: 200,
        html: page(
          'Connect Contra to the PIXELUP LABS Agent',
          p(
            'Sign in with the Contra account that gets the client payments. The bot reads payments from it, so new clients can be set up in Slack.',
          ) +
            p('It never sends money or messages from the account.') +
            '<form method="post"><button>Continue to Contra</button></form>',
        ),
      };
    }
    try {
      return { status: 303, location: await beginSignIn({ redirectUri: `${publicBase(env)}/contra/callback`, fetch }) };
    } catch (e) {
      logger.error(`Contra sign-in could not start: ${/** @type {Error} */ (e).message}`);
      return { status: 502, html: page('Contra didn’t answer', p('Go back and try again in a minute.')) };
    }
  }
  if (pathname === '/contra/callback' && method === 'GET') {
    try {
      await finishSignIn({
        code: searchParams.get('code') || '',
        state: searchParams.get('state') || '',
        error: searchParams.get('error') || '',
        fetch,
      });
    } catch (e) {
      const { message } = /** @type {Error} */ (e);
      logger.error(`Contra sign-in failed: ${message}`);
      return { status: 400, html: page('That didn’t work', p(message) + p('Open the link again to retry.')) };
    }
    onConnected?.();
    return {
      status: 200,
      html: page('Contra is connected', p('You can close this tab. The bot will confirm in Slack.')),
    };
  }
  return { status: 404, html: page('Nothing here', '') };
}

/**
 * Start the pages, or return null when the bot has no web address.
 * @param {{ onConnected: () => void, logger: Logger, env?: NodeJS.ProcessEnv }} args
 * @returns {import('node:http').Server | null}
 */
export function startSignInServer({ onConnected, logger, env = process.env }) {
  if (!publicBase(env)) {
    logger.info('No web address (PUBLIC_URL or a Railway domain), so Contra sign-in is finished from Slack.');
    return null;
  }
  const server = createServer((req, res) => {
    answer({ method: req.method || 'GET', url: req.url || '/' }, { onConnected, logger, env })
      .then(({ status, html, location }) => {
        res.writeHead(status, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
          ...(location && { Location: location }),
        });
        res.end(html);
      })
      .catch((e) => {
        logger.error(`Sign-in page failed: ${e.message}`);
        res.writeHead(500).end();
      });
  });
  server.on('error', (e) => logger.error(`Sign-in pages not available: ${e.message}`));
  const port = Number.parseInt(env.PORT || '8080', 10);
  server.listen(port, () => logger.info(`Contra sign-in pages on port ${port}.`));
  return server;
}
