import 'dotenv/config';

import { onboardingSettings } from '../approvals/onboarding-record.js';
import { loadConventions } from '../config/index.js';
import { contraAccount, READ_TOOLS, readContra, withContra } from '../integrations/contra.js';
import { describeConnection } from '../schedules/contra-watch.js';

/**
 * What does Contra return, and does the bot read it right? Only reads, and sends nothing anywhere.
 *
 *   npm run contra:check
 *
 * A kind of entry or a status it doesn't know is printed as Contra has it, so it can be added in
 * `integrations/contra-payments.js`. Needs `npm run auth:contra` once.
 */

const settings = onboardingSettings(loadConventions());
try {
  await withContra(async (session) => {
    const account = await contraAccount(session);
    const since = settings.paymentsSince;
    const reading = await readContra(session, { ownDomains: settings.ownDomains, since, latest: 3 });
    console.log(`${describeConnection({ account, reading, since })}\n`);
    for (const s of reading.sources) {
      console.log(`${s.tool}: ${s.error || `${s.rows} entries read, ${s.payments} are client payments`}`);
      if (s.unreadable.length) console.log(`  not understood: ${[...new Set(s.unreadable)].join('; ')}`);
    }
    const missing = [...READ_TOOLS].filter((n) => !reading.tools.some((t) => t.name === n));
    if (missing.length) console.log(`\nNot offered to this account: ${missing.join(', ')}`);
  });
} catch (e) {
  console.error(/** @type {Error} */ (e).message);
  process.exit(1);
}
