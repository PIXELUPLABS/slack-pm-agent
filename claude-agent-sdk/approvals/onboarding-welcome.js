import { hostOf } from './onboarding-match.js';

/**
 * The welcome message for a new client: Daksh's, worded so the bot can send it. It is on the card in full, an
 * approver can change it there, and what they approve is what the client gets.
 *
 * The links come from the environment because this repo is public. The onboarding form's link carries the client's
 * name and website, filled in here: copied by hand, it has gone out with another client's name in it.
 */

/** @typedef {{ name: string, website: string }} Client */

/** An address as Slack wants it in a message, which is also how the Edit form gives it back. @param {string} url */
const written = (url) => url.trim().replace(/&(?!amp;)/g, '&amp;');

/** @param {string} label @param {string | undefined} url */
const link = (label, url) =>
  url?.trim().startsWith('https://') ? `<${written(url)}|${label}>` : `${label} [add the ${label.toLowerCase()} link]`;

/** The onboarding form, filled in for one client. @param {Client} client @param {NodeJS.ProcessEnv} env */
const formFor = ({ name, website }, env) =>
  env.WELCOME_ONBOARDING_FORM_URL?.replaceAll('{client}', encodeURIComponent(name)).replaceAll(
    '{website}',
    encodeURIComponent(hostOf(website) || website),
  );

/**
 * @param {Client & { contact?: string, env?: NodeJS.ProcessEnv }} args - `contact`: the first name of who they can turn to.
 * @returns {string}
 */
export function welcomeMessage({ name, website, contact = '', env = process.env }) {
  return [
    'Welcome to our slack!',
    'The whole team is really excited and pumped for this collaboration :raised_hands:',
    'Here are the next steps and context for our engagement:',
    [
      `1. *${link('Onboarding form', formFor({ name, website }, env))}:* This helps us collect all required file links and access (brand assets, Figma, Webflow/Framer, etc.) so we can begin execution without delays. *Feel free to answer “NA” for the things we don’t have or are not relevant right now.*`,
      `2. *${link('Brand Questionnaire', env.WELCOME_BRAND_FORM_URL)}:* This questionnaire will help us understand your market, customers, and brand vision. We will discuss the response to the form together and will use it to guide our strategy, messaging, and visual identity decisions during our brand workshop call.`,
      `3. *${link('Kickoff call', env.WELCOME_KICKOFF_URL)}:* Once you’ve completed the onboarding, please book a kick-off call with us, preferably from 6AM-11AM PST. In the kick-off call, we will introduce our team members, walk you through our *Project Dashboard* and review the timelines. (Please give us a gap of 24 hours between the forms and booking the call so we’re able to absorb all the information.)`,
      '4. *Brand Workshop (no action needed rn):* We will reach out to book some time for this late next week (we want to make sure we’ve done our own research and absorbed everything before we do this workshop). This is a longer call, usually 60-90 mins.',
    ].join('\n'),
    `If you have any questions while filling things out, feel free to tag ${contact || 'any of us'} and drop a message here.`,
    'Looking forward to building great things together :rocket:',
  ].join('\n\n');
}

/**
 * The welcome after the client's details changed: written again, or when someone changed the text, that text with the
 * onboarding form's link made for the new details.
 * @param {{ welcome: string, own: boolean, before: Client, after: Client, contact?: string, env?: NodeJS.ProcessEnv }} args - `own`: someone changed the text.
 * @returns {string}
 */
export function welcomeAfter({ welcome, own, before, after, contact, env = process.env }) {
  if (!own) return welcomeMessage({ ...after, contact, env });
  const [was, now] = [before, after].map((client) => written(formFor(client, env) || ''));
  return was && was !== now ? welcome.replaceAll(was, now) : welcome;
}
