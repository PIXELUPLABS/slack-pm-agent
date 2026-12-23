import 'dotenv/config';

import { onboardingSettings } from '../approvals/onboarding-record.js';
import { loadConventions } from '../config/index.js';
import { contraAccount, PAYMENT_TOOLS, PROJECT_TOOLS, readContra, withContra } from '../integrations/contra.js';
import { describeConnection } from '../schedules/contra-watch.js';

/**
 * What does Contra return, and does the bot read it right? Only reads, and sends nothing anywhere.
 *
 *   npm run contra:check
 *
 * Field names and statuses are printed as Contra has them, so a payment that isn't understood can be fixed in
 * `integrations/contra-payments.js`. Needs `npm run auth:contra` once.
 */

const settings = onboardingSettings(loadConventions());
try {
  await withContra(async (session) => {
    const account = await contraAccount(session);
    const reading = await readContra(session, { ownDomains: settings.ownDomains });
    console.log(`${describeConnection({ account, reading, since: settings.paymentsSince })}\n`);
    for (const s of reading.sources) {
      console.log(`${s.tool}: ${s.error || `${s.rows} rows, ${s.payments.length} read as payments`}`);
      if (s.statuses.length) console.log(`  statuses: ${s.statuses.join(', ')}`);
      if (s.fields.length) console.log(`  fields: ${s.fields.join(', ')}`);
      if (s.unreadable.length) console.log(`  not understood: ${[...new Set(s.unreadable)].join('; ')}`);
    }
    const missing = [...PAYMENT_TOOLS, ...PROJECT_TOOLS].filter((n) => !reading.tools.some((t) => t.name === n));
    if (missing.length) console.log(`\nNot offered to this account: ${missing.join(', ')}`);
    const others = reading.tools
      .map((t) => t.name)
      .filter((n) => /^(list|get)_/.test(n) && /project|contract|proposal|payment|invoice|transaction/.test(n))
      .filter((n) => ![...PAYMENT_TOOLS, ...PROJECT_TOOLS].includes(n));
    if (others.length) console.log(`Other lists it has, which the bot doesn’t read: ${others.join(', ')}`);
  });
} catch (e) {
  console.error(/** @type {Error} */ (e).message);
  process.exit(1);
}
