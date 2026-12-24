import 'dotenv/config';
import { WebClient } from '@slack/web-api';

import { loadConventions } from '../config/index.js';
import { silenceSettings } from '../schedules/draft-pipeline.js';
import { runProgressUpdates, runUpdateReminders } from '../schedules/progress-updates.js';

/**
 * Run the Tuesday/Friday updates by hand, before trusting the schedule.
 *
 * By default it reads, drafts and prints, with the source of every line: nothing is sent.
 *
 *   node scripts/progress-updates.js                               # today's drafts, for every client
 *   node scripts/progress-updates.js --only cypen,pvx              # just these clients
 *   node scripts/progress-updates.js --as-of "2026-12-22 21:00"    # as if it were then (IST); later messages are ignored
 *   node scripts/progress-updates.js --send                        # ...and post them in the test channel
 *   node scripts/progress-updates.js --reminder --as-of "2026-12-23 00:00"   # the midnight follow-up, for drafts already posted the day before
 *
 * --send works only while silence_alerts.dry_run is on: a manual run never posts in a project's channel.
 * Needs SLACK_BOT_TOKEN and ANTHROPIC_API_KEY. With DASHBOARD_BOT_KEY it also reads the client
 * dashboards, except with --as-of, because a dashboard only shows today. Never put the live bot's
 * SLACK_APP_TOKEN in a local .env.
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
const reminder = argv.includes('--reminder');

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

const run = { client: new WebClient(token), conventions, deliver: send, only, asOf };
/** @type {Array<{ key: string, reason: string }>} */
let skipped;
/** @type {Array<{ key: string, reason: string }>} */
let failed;
let count;

if (reminder) {
  const result = await runUpdateReminders(run);
  ({ skipped, failed } = result);
  count = result.reminders.length;
  for (const r of result.reminders) console.log(`=== ${r.key}${r.sent ? ' (posted in the thread)' : ''}\n${r.text}\n`);
} else {
  const result = await runProgressUpdates(run);
  ({ skipped, failed } = result);
  count = result.drafts.length;
  for (const d of result.drafts) {
    console.log(`=== ${d.name}${d.sent ? ' (posted)' : ''}`);
    console.log(`${d.ready}\n`);
    console.log(`${d.draft || `(no draft: ${d.problems.join(', and ') || 'the sources show no work'})`}\n`);
    if (d.sources.length) console.log(`Sources:\n${d.sources.map((s) => `  - ${s}`).join('\n')}\n`);
    if (d.lateEdits) console.log(`(${d.lateEdits} message(s) read here were edited after that time.)\n`);
  }
}
if (skipped.length) {
  console.log('Skipped:');
  for (const s of skipped) console.log(`  - ${s.key}: ${s.reason}`);
}
if (failed.length) {
  console.log('Problems:');
  for (const f of failed) console.log(`  - ${f.key}: ${f.reason}`);
}
const what = reminder ? 'reminder(s)' : 'update(s)';
console.log(
  send
    ? `\n${count} ${what} posted in the test channel.`
    : `\nNothing was sent. ${count} ${what} would be posted. Add --send to post in the test channel.`,
);
