import { hostOf } from './onboarding-match.js';

/**
 * The welcome message for a new client, for a person to send. It is the one Daksh sends.
 *
 * The links come from the environment because this repo is public. The onboarding form's link carries the client's
 * name and website, filled in here: copied by hand, it has gone out with another client's name in it.
 */

/** @param {string} label @param {string | undefined} url */
const link = (label, url) =>
  url?.trim().startsWith('https://') ? `<${url.trim()}|${label}>` : `${label} [add the ${label.toLowerCase()} link]`;

/**
 * @param {{ name: string, website: string, env?: NodeJS.ProcessEnv }} args
 * @returns {string}
 */
export function welcomeMessage({ name, website, env = process.env }) {
  const site = hostOf(website) || website;
  const form = env.WELCOME_ONBOARDING_FORM_URL?.replaceAll('{client}', encodeURIComponent(name)).replaceAll(
    '{website}',
    encodeURIComponent(site),
  );
  return [
    'Welcome to our slack!',
    'Me and the team are really excited and pumped for this collaboration :raised_hands:',
    'Here are the next steps and context for our engagement:',
    [
      `1. *${link('Onboarding form', form)}:* This helps us collect all required file links and access (brand assets, Figma, Webflow/Framer, etc.) so we can begin execution without delays. *Feel free to answer “NA” for the things we don’t have or are not relevant right now.*`,
      `2. *${link('Brand Questionnaire', env.WELCOME_BRAND_FORM_URL)}:* This questionnaire will help us understand your market, customers, and brand vision. We will discuss the response to the form together and will use it to guide our strategy, messaging, and visual identity decisions during our brand workshop call.`,
      `3. *${link('Kickoff call', env.WELCOME_KICKOFF_URL)}:* Once you’ve completed the onboarding, please book a kick-off call with us, preferably from 6AM-11AM PST. In the kick-off call, we will introduce our team members, walk you through our *Project Dashboard* and review the timelines. (Please give us a gap of 24 hours between the forms and booking the call so we’re able to absorb all the information.)`,
      '4. *Brand Workshop (no action needed rn):* We will reach out to book some time for this late next week (we want to make sure we’ve done our own research and absorbed everything before we do this workshop). This is a longer call, usually 60-90 mins.',
    ].join('\n'),
    'If you have any questions while filling things out, feel free to tag me and drop a message here.',
    'Looking forward to building great things together :rocket:',
  ].join('\n\n');
}
