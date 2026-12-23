import 'dotenv/config';

import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

import { contraAccount, withContra } from '../integrations/contra.js';
import { beginSignIn, finishSignIn, readReturnAddress, saveContraAccount } from '../integrations/contra-signin.js';

/**
 * Sign in to Contra from a terminal, for `npm run contra:check` on this computer.
 *
 *   npm run auth:contra
 *
 * It prints a link. Opened on this computer, it finishes by itself. Opened on another one, the browser lands on a page
 * that doesn't load: paste that page's address here.
 *
 * This login is for this computer only. The live bot has its own: Slack → the bot's Home tab → Connect Contra.
 */

const url = await beginSignIn();
console.log(`\nOpen this link and sign in with the Contra account that gets the client payments:\n\n${url}\n`);
console.log('On another computer? Paste the address of the page that doesn’t load here, and press Enter:');

const lines = createInterface({ input: process.stdin });
/** @type {string} */
const address = await new Promise((resolve, reject) => {
  const server = createServer((req, res) => {
    const target = `http://127.0.0.1:8976${req.url}`;
    if (!new URL(target).pathname.startsWith('/callback')) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, { 'Content-Type': 'text/plain' })
      .end('Done. You can close this tab and go back to the terminal.');
    server.close();
    resolve(target);
  });
  server.on('error', reject);
  server.listen(8976, '127.0.0.1');
  lines.on('line', (line) => {
    if (!line.trim()) return;
    server.close();
    resolve(line);
  });
});
lines.close();

try {
  await finishSignIn(readReturnAddress(address));
  const account = await withContra(contraAccount);
  saveContraAccount(account);
  console.log(`\nSigned in${account ? ` as ${account}` : ''}. Next: npm run contra:check`);
  process.exit(0);
} catch (e) {
  console.error(`\nThat didn’t work: ${/** @type {Error} */ (e).message}`);
  process.exit(1);
}
