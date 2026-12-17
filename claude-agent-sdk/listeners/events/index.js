import { handleAppHomeOpened } from './app-home-opened.js';
import { handleAppMentioned } from './app-mentioned.js';
import { handleClientResponseAck, handleClientResponseWatchdog } from './client-response-watchdog.js';
import { handleMeetingTranscript } from './meeting-transcript.js';
import { handleMessage } from './message.js';
import { handleTldvSalesThread } from './tldv-sales-thread.js';

/**
 * Register event listeners with the Bolt app.
 * @param {import('@slack/bolt').App} app
 * @returns {void}
 */
export function register(app) {
  app.event('app_home_opened', handleAppHomeOpened);
  app.event('app_mention', handleAppMentioned);
  app.event('message', handleMessage);
  // Separate message listener: Fireflies transcript → internal client recap.
  // It filters to the configured transcripts channel and ignores everything
  // else, so it never collides with handleMessage.
  app.event('message', (eventArgs) => handleMeetingTranscript(eventArgs));
  // Separate message listener: tracks unanswered client messages in
  // {key}-pixelup channels for the response watchdog. Read-only tracking, no
  // reply, so it never collides with handleMessage either.
  app.event('message', (eventArgs) => handleClientResponseWatchdog(eventArgs));
  // Separate message listener: tl;dv call notes → the matching "A call was
  // booked" thread in #sales. It filters to the configured tl;dv channel and
  // bot posts only, so it never collides with the listeners above.
  app.event('message', (eventArgs) => handleTldvSalesThread(eventArgs));
  // A team member reacting (thumbs-up, check mark, …) on the tracked client
  // message acknowledges it the same as a reply — clears the pending entry
  // so the watchdog scheduler never reminds on it.
  app.event('reaction_added', handleClientResponseAck);
}
