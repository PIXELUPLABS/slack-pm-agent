import 'dotenv/config';
import { WebClient } from '@slack/web-api';

import { loadConventions } from '../config/index.js';
import { getDashboardView } from '../integrations/dashboard.js';
import { listWorkspaceChannels } from '../schedules/channel-activity.js';
import {
  assertTeamChannel,
  runDashboardSync,
  selectProjectChannels,
  syncSettings,
} from '../schedules/dashboard-sync.js';

/**
 * Run the daily dashboard sync by hand, before trusting the schedule.
 *
 * Dry by default: it reads each client channel and dashboard, asks the model, checks the changes and
 * prints the cards. Nothing is sent and nothing changes on any dashboard.
 *
 *   node scripts/dashboard-sync.js --coverage        # which channels feed which dashboard? (free: no history, no model)
 *   node scripts/dashboard-sync.js                   # build every card and print it
 *   node scripts/dashboard-sync.js --only ultra      # just one dashboard (comma-separate several)
 *   node scripts/dashboard-sync.js --hours 72        # look further back than lookback_hours
 *   node scripts/dashboard-sync.js --only ultra --send   # ...and post each card in that client's -internal channel
 *
 * Cards only ever go to the project's internal_channel; nothing is ever posted in a client channel.
 * Even with --send, a dashboard only changes when a lead taps Approve on a card.
 * Needs SLACK_BOT_TOKEN, and for anything but --coverage, ANTHROPIC_API_KEY and DASHBOARD_BOT_KEY.
 */

const token = process.env.SLACK_BOT_TOKEN;
if (!token) {
  console.error('SLACK_BOT_TOKEN is not set. Copy the Bot User OAuth Token from app settings → OAuth & Permissions.');
  process.exit(1);
}

const argv = process.argv.slice(2);
/** @param {string} flag */
const flagValue = (flag) => {
  const i = argv.indexOf(flag);
  if (i === -1) return undefined;
  const next = argv[i + 1];
  return next && !next.startsWith('--') ? next : undefined;
};

const client = new WebClient(token);
const conventions = loadConventions();
const settings = syncSettings(conventions);
const only = flagValue('--only')
  ?.split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (argv.includes('--coverage')) {
  const workspace = await listWorkspaceChannels(client);
  const { matched, problems } = selectProjectChannels(workspace, settings.projects);
  console.log(
    `Dashboard sync is ${settings.enabled ? 'ON' : 'OFF'}: ${settings.days.length === 7 ? 'every day' : settings.days.join('/')} at ` +
      `${settings.hour}:${String(settings.minute).padStart(2, '0')} ${settings.timezone}.\n` +
      'Each dashboard reads its client channel; its card goes to its internal channel.\n',
  );
  for (const m of matched) {
    try {
      await assertTeamChannel({ client, conventions, post: m.post, readChannelId: m.channel.id });
      console.log(`  ✓ /${m.slug}  reads #${m.channel.name}  →  card in #${m.post.name}`);
    } catch (e) {
      console.log(`  ✗ /${m.slug}  ${/** @type {Error} */ (e).message}`);
    }
  }
  for (const p of problems) console.log(`  ✗ /${p.slug}  ${p.reason}`);
  if (process.env.DASHBOARD_BOT_KEY) {
    console.log('');
    for (const m of matched) {
      try {
        const view = await getDashboardView(m.slug);
        console.log(
          `  ✓ dashboard /${m.slug}: ${view.project.name}, week ${view.project.current_week}, ${view.tasks.length} tasks`,
        );
      } catch (e) {
        console.log(`  ✗ dashboard /${m.slug}: ${/** @type {Error} */ (e).message}`);
      }
    }
  } else {
    console.log('\n  (DASHBOARD_BOT_KEY is not set, so the dashboards were not checked.)');
  }
  process.exit(0);
}

const hours = Number(flagValue('--hours'));
const send = argv.includes('--send');
if (flagValue('--send')) {
  console.error("--send takes no channel: each card goes to its own project's internal_channel.");
  process.exit(1);
}
const result = await runDashboardSync({
  client,
  conventions,
  deliver: send,
  since: Number.isFinite(hours) && hours > 0 ? new Date(Date.now() - hours * 3600_000).toISOString() : undefined,
  only,
});

console.log(`Messages since ${result.since}\n`);
for (const card of result.cards) {
  console.log(
    `=== /${card.slug} (from #${card.channel}, card ${card.sent ? 'sent to' : 'for'} #${card.postedIn}) — ${card.changes.length} change(s)`,
  );
  if (card.summary) console.log(`  What happened:\n${card.summary.replace(/^/gm, '    ')}`);
  card.changes.forEach((c, i) => {
    console.log(`  ${i + 1}. ${c.label}`);
    console.log(`     why: ${c.reason}`);
  });
  if (card.dropped.length) {
    console.log('  left out:');
    for (const d of card.dropped) console.log(`   - ${d}`);
  }
  console.log('');
}
if (result.nothing.length) console.log(`Nothing to change: ${result.nothing.join(', ')}`);
if (result.failed.length) {
  console.log('Problems:');
  for (const f of result.failed) console.log(`  - ${f.slug}: ${f.reason}`);
}
const sent = result.cards.filter((c) => c.sent);
console.log(
  send
    ? sent.length
      ? `\n${sent.length} card(s) sent: ${sent.map((c) => `/${c.slug} → #${c.postedIn}`).join(', ')}. Nothing changes until a lead approves.`
      : '\nNo cards were sent.'
    : '\nDry run: nothing was sent and no dashboard changed. Add --send to post the cards.',
);
