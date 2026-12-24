import 'dotenv/config';
import { WebClient } from '@slack/web-api';

import { loadConventions } from '../config/index.js';
import { runDailyUpdates } from '../schedules/daily-updates.js';
import { silenceSettings } from '../schedules/draft-pipeline.js';

/**
 * Run the daily client updates by hand, before trusting the schedule.
 *
 * By default it reads, drafts and prints, with the source of every line: nothing is sent.
 *
 *   node scripts/daily-updates.js                               # today's drafts, for every client that is on
 *   node scripts/daily-updates.js --only pvx                    # just these clients
 *   node scripts/daily-updates.js --as-of "2026-12-21 21:00"    # as if it were then (IST); later messages are ignored
 *   node scripts/daily-updates.js --only pvx --send             # ...and post the draft in the test channel
 *
 * --send works only while silence_alerts.dry_run is on. The buttons and replies on what it posts are handled by the
 * running bot, so they do nothing until this code runs there. Needs SLACK_BOT_TOKEN and ANTHROPIC_API_KEY. Never
 * put the live bot's SLACK_APP_TOKEN in a local .env.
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
  if (Number.isNaN(asOf) || asOf > Date.now()) stop('--as-of needs a past IST time like "2026-12-22 21:00".');
}

if (send && !settings.dryRun) {
  stop('--send only works while silence_alerts.dry_run is on. The live updates come from the schedule.');
}
if (!process.env.ANTHROPIC_API_KEY) stop('ANTHROPIC_API_KEY is not set, so no draft can be written or recognised.');

const { drafts, skipped, failed } = await runDailyUpdates({
  client: new WebClient(token),
  conventions,
  deliver: send,
  only,
  asOf,
});
for (const d of drafts) {
  console.log(`=== ${d.name}, since ${d.since}${d.sent ? ' (posted)' : ''}`);
  console.log(`${d.lead}\n${d.draft && `\n${d.draft}\n`}`);
  if (d.sources.length) console.log(`Sources:\n${d.sources.map((s) => `  - ${s}`).join('\n')}\n`);
}
if (skipped.length) {
  console.log('Skipped:');
  for (const s of skipped) console.log(`  - ${s.key}: ${s.reason}`);
}
if (failed.length) {
  console.log('Problems:');
  for (const f of failed) console.log(`  - ${f.key}: ${f.reason}`);
}
console.log(
  send
    ? `\n${drafts.length} draft(s) posted in the test channel.`
    : `\nNothing was sent. ${drafts.length} draft(s) would be posted. Add --send to post in the test channel.`,
);
