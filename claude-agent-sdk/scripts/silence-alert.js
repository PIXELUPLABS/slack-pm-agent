import 'dotenv/config';
import { WebClient } from '@slack/web-api';

import { loadConventions } from '../config/index.js';
import { silenceSettings } from '../schedules/draft-pipeline.js';
import { alertConventions, runSilenceCheck, silenceCoverage } from '../schedules/silence-alert.js';

/**
 * Run the 24-hour silence check by hand, before trusting the schedule.
 *
 * By default it reads, drafts and prints, with the source of every line: nothing is sent.
 *
 *   node scripts/silence-alert.js --coverage        # which listed channels is the bot missing from? (free: no history, no model)
 *   node scripts/silence-alert.js                   # check every client and print the alerts and drafts
 *   node scripts/silence-alert.js --only greptile   # just one client (comma-separate several)
 *   node scripts/silence-alert.js --send            # ...and post them in the test channel
 *
 * --send works only while silence_alerts.dry_run is on: a manual run never posts in a project's channel.
 * Needs SLACK_BOT_TOKEN, and for anything but --coverage, ANTHROPIC_API_KEY. With DASHBOARD_BOT_KEY it
 * also reads the client dashboards. Never put the live bot's SLACK_APP_TOKEN in a local .env.
 */

const token = process.env.SLACK_BOT_TOKEN;
if (!token) {
  console.error('SLACK_BOT_TOKEN is not set. Copy the Bot User OAuth Token from app settings → OAuth & Permissions.');
  process.exit(1);
}

const argv = process.argv.slice(2);
const send = argv.includes('--send');
const at = argv.indexOf('--only');
const only =
  at === -1
    ? undefined
    : (argv[at + 1] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

const client = new WebClient(token);
const conventions = loadConventions();
const settings = silenceSettings(alertConventions(conventions));

const unknown = (only || []).filter((key) => !settings.clients[key]);
if (only && (!only.length || unknown.length)) {
  console.error(
    `--only needs client keys from silence_alerts.clients: ${Object.keys(settings.clients).join(', ')}.` +
      (unknown.length ? ` Not found: ${unknown.join(', ')}.` : ''),
  );
  process.exit(1);
}

if (argv.includes('--coverage')) {
  const { missing, unlisted } = await silenceCoverage({ client, conventions });
  console.log(
    `Silence alerts are ${settings.enabled ? 'ON' : 'OFF'}, dry run ${settings.dryRun ? 'ON (posts only in the test channel)' : 'OFF'}.\n`,
  );
  console.log(missing.length ? 'The bot is not in:' : 'The bot is in every listed channel.');
  for (const c of missing) console.log(`  ✗ ${c.label} (${c.id})`);
  if (unlisted.length) console.log('\nSlack Connect channels the bot is in that are not listed:');
  for (const c of unlisted) console.log(`  - #${c.name} (${c.id})`);
  process.exit(0);
}

if (send && !settings.dryRun) {
  console.error(
    '--send only works while silence_alerts.dry_run or alert_dry_run is on. The live alerts come from the schedule.',
  );
  process.exit(1);
}
if (!process.env.ANTHROPIC_API_KEY) {
  console.error('ANTHROPIC_API_KEY is not set, so no draft can be written. --coverage works without it.');
  process.exit(1);
}

const result = await runSilenceCheck({ client, conventions, deliver: send, only });

for (const a of result.alerts) {
  console.log(`=== ${a.name}: nothing from us for ${a.hours} counted hours${a.sent ? ' (posted)' : ''}`);
  console.log(`${a.alert}\n`);
  console.log(`${a.draft || `(no draft: ${a.problems.join(', and ') || 'the sources show no work'})`}\n`);
  if (a.sources.length) console.log(`Sources:\n${a.sources.map((s) => `  - ${s}`).join('\n')}\n`);
}
if (result.skipped.length) {
  console.log('Not alerted:');
  for (const s of result.skipped) console.log(`  - ${s.key}: ${s.reason}`);
}
if (result.failed.length) {
  console.log('Problems:');
  for (const f of result.failed) console.log(`  - ${f.key}: ${f.reason}`);
}
const posted = result.alerts.filter((a) => a.sent).length;
console.log(
  send
    ? `\n${posted} alert(s) posted in the test channel.`
    : `\nNothing was sent. ${result.alerts.length} client(s) would be alerted. Add --send to post in the test channel.`,
);
