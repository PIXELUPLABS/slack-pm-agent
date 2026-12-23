import 'dotenv/config';
import { WebClient } from '@slack/web-api';

import { loadConventions } from '../config/index.js';
import { runCallRecaps } from '../schedules/call-recaps.js';
import { silenceSettings } from '../schedules/draft-pipeline.js';

/**
 * Recap recent client calls by hand, before trusting the schedule.
 *
 * By default it reads, writes the recaps and prints them: nothing is sent. It looks at calls from the last
 * `call_recaps.late_hours`.
 *
 *   node scripts/call-recaps.js                                 # every client call since yesterday
 *   node scripts/call-recaps.js --as-of "2026-12-19 23:00"      # as if it were then (IST); later messages are ignored
 *   node scripts/call-recaps.js --only final                    # just these clients
 *   node scripts/call-recaps.js --send                          # ...and post them in the test channel, pinging nobody
 *
 * --send works only while silence_alerts.dry_run is on: a manual run never posts in a project's channel.
 * Needs SLACK_BOT_TOKEN and ANTHROPIC_API_KEY. Never put the live bot's SLACK_APP_TOKEN in a local .env.
 */

/** @param {string} message @returns {never} */
function stop(message) {
  console.error(message);
  process.exit(1);
}

const argv = process.argv.slice(2);
/** @param {string} flag @returns {string | undefined} */
const argAfter = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] || '' : undefined);
const send = argv.includes('--send');

const token = process.env.SLACK_BOT_TOKEN;
if (!token) {
  stop('SLACK_BOT_TOKEN is not set. Copy the Bot User OAuth Token from app settings → OAuth & Permissions.');
}
if (!process.env.ANTHROPIC_API_KEY) stop('ANTHROPIC_API_KEY is not set, so no recap can be written.');
const conventions = loadConventions();
const settings = silenceSettings(conventions);

const only = argAfter('--only')
  ?.split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const unknown = (only || []).filter((key) => !settings.clients[key]);
if (only && (!only.length || unknown.length)) {
  stop(
    `--only needs client keys from silence_alerts.clients: ${Object.keys(settings.clients).join(', ')}.` +
      (unknown.length ? ` Not found: ${unknown.join(', ')}.` : ''),
  );
}

const when = argAfter('--as-of');
/** @type {number | undefined} */
let asOf;
if (when !== undefined) {
  const match = when.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/);
  asOf = match ? Date.parse(`${match[1]}T${match[2]}:00+05:30`) : Number.NaN;
  if (Number.isNaN(asOf) || asOf > Date.now()) stop('--as-of needs a past IST time like "2026-12-19 23:00".');
}
if (send && !settings.dryRun) {
  stop('--send only works while silence_alerts.dry_run is on. The live recaps come from the schedule.');
}

const result = await runCallRecaps({ client: new WebClient(token), conventions, deliver: send, only, asOf });
for (const r of result.recaps) {
  console.log(`=== ${r.name}: "${r.title}", from ${r.tools.join(' + ')}${r.sent ? ' (posted)' : ''}`);
  console.log(`${r.notes}\n\n--- client recap\n${r.recap || `(none: ${r.problems.join(', and ')})`}\n`);
}
for (const l of result.late) console.log(`=== ${l.key}, added in the thread\n${l.text}\n`);
for (const u of result.unmatched)
  console.log(`=== Not matched to a client: "${u.title}"${u.sent ? ' (posted)' : ''}\n`);
for (const [label, list] of /** @type {const} */ ([
  ['Skipped', result.skipped],
  ['Problems', result.failed],
])) {
  if (list.length) console.log(`${label}:`);
  for (const s of list) console.log(`  - "${s.title}": ${s.reason}`);
}
console.log(
  send
    ? `\n${result.recaps.length} recap(s) posted in the test channel.`
    : `\nNothing was sent. ${result.recaps.length} recap(s) would be posted. Add --send to post in the test channel.`,
);
