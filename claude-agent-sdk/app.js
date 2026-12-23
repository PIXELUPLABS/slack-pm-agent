import 'dotenv/config';

import { App, LogLevel } from '@slack/bolt';

import { loadConventions } from './config/index.js';
import { registerListeners } from './listeners/index.js';
import { startCallRecapScheduler } from './schedules/call-recaps.js';
import { startClientUpdateScheduler } from './schedules/client-updates.js';
import { startDailyBriefScheduler } from './schedules/daily-brief.js';
import { startDailyUpdateScheduler, startDraftSweep } from './schedules/daily-updates.js';
import { startDashboardSyncScheduler } from './schedules/dashboard-sync.js';
import { startProgressUpdateScheduler } from './schedules/progress-updates.js';
import { startResponseWatchdogScheduler } from './schedules/response-watchdog.js';
import { startSilenceAlertScheduler } from './schedules/silence-alert.js';

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: LogLevel.DEBUG,
  ignoreSelf: false,
});

registerListeners(app);

(async () => {
  loadConventions(); // Fail fast on invalid conventions before going online.
  await app.start();
  app.logger.info('Pixelup Bot is running!');
  startClientUpdateScheduler(app.client, app.logger);
  startDailyBriefScheduler(app.client, app.logger);
  startDashboardSyncScheduler(app.client, app.logger);
  startResponseWatchdogScheduler(app.client, app.logger);
  startSilenceAlertScheduler(app.client, app.logger);
  startProgressUpdateScheduler(app.client, app.logger);
  startDailyUpdateScheduler(app.client, app.logger);
  startCallRecapScheduler(app.client, app.logger);
  startDraftSweep(app.client, app.logger);
})();
