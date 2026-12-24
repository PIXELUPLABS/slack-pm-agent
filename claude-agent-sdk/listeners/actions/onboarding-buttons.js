import { approveOnboarding, canEdit, dismissOnboarding } from '../../approvals/onboarding.js';
import { loadCard, newRecord, onboardingSettings } from '../../approvals/onboarding-record.js';
import { loadConventions } from '../../config/index.js';
import { beginSignIn, connectLink, storageWarning } from '../../integrations/contra-signin.js';
import { whoAmI } from '../../schedules/draft-pipeline.js';
import { buildLinkModal, buildMessageModal, buildPasteModal } from '../views/contra-signin.js';
import { buildOnboardingForm } from '../views/onboarding-form.js';

/**
 * The buttons on a new client's card, and the two in the Home tab. Who may tap them, and whether it can still be
 * done, is decided in `approvals/onboarding.js`, from what Slack says at that moment.
 */

/** @typedef {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs<import('@slack/bolt').BlockButtonAction>} ButtonArgs */

/** @param {ButtonArgs['body']} body */
const cardOf = (body) => ({
  channelId: body.channel?.id || '',
  ts: body.message?.ts || '',
  rev: Number(body.actions[0].value?.split(':').pop()),
});

/**
 * @param {typeof approveOnboarding | typeof dismissOnboarding} act
 * @returns {(args: ButtonArgs) => Promise<void>}
 */
const onCard =
  (act) =>
  async ({ ack, body, client, logger, respond }) => {
    await ack();
    /** @param {string} text */
    const tellThem = (text) => respond({ response_type: 'ephemeral', replace_original: false, text });
    try {
      const args = { client, conventions: loadConventions(), ...cardOf(body), userId: body.user.id, logger };
      const answer = await act(args);
      if (answer) await tellThem(answer);
    } catch (e) {
      logger.error(`Onboarding button failed: ${e}`);
      await tellThem('Something went wrong. Look at the card before you try again.');
    }
  };

export const handleOnboardingApprove = onCard(approveOnboarding);
export const handleOnboardingDismiss = onCard(dismissOnboarding);

/** @param {ButtonArgs} args */
export async function handleOnboardingEdit({ ack, body, client, logger, respond }) {
  await ack();
  /** @param {string} text */
  const tellThem = (text) => respond({ response_type: 'ephemeral', replace_original: false, text });
  try {
    const { channelId, ts, rev } = cardOf(body);
    if (!onboardingSettings(loadConventions()).approvers.includes(body.user.id)) {
      await tellThem('Only an approver can do this.');
      return;
    }
    const { botUserId } = await whoAmI(client);
    const card = await loadCard({ client, channelId, ts, botUserId });
    if (!card || card.record.rev !== rev || !canEdit(card.record)) {
      await tellThem('This card changed. Look at it again.');
      return;
    }
    await client.views.open({
      trigger_id: body.trigger_id,
      view: buildOnboardingForm({ record: card.record, channelId, ts }),
    });
  } catch (e) {
    logger.error(`Onboarding form failed to open: ${e}`);
    await tellThem('The form didn’t open. Tap Edit again.');
  }
}

/** Start one by hand, from the Home tab. @param {ButtonArgs} args */
export async function handleOnboardingStart({ ack, body, client, logger }) {
  await ack();
  try {
    if (!onboardingSettings(loadConventions()).approvers.includes(body.user.id)) return;
    await client.views.open({ trigger_id: body.trigger_id, view: buildOnboardingForm({ record: newRecord({}) }) });
  } catch (e) {
    logger.error(`Onboarding form failed to open: ${e}`);
  }
}

/**
 * Get a sign-in link for Contra: one to send to whoever owns the account, or when the bot has no web address, one to
 * open and finish here.
 * @param {ButtonArgs} args
 */
export async function handleContraConnect({ ack, body, client, logger }) {
  await ack();
  /** @type {string | undefined} */
  let viewId;
  try {
    if (!onboardingSettings(loadConventions()).approvers.includes(body.user.id)) return;
    const link = connectLink();
    if (link) {
      await client.views.open({
        trigger_id: body.trigger_id,
        view: buildLinkModal({ link, warning: storageWarning() }),
      });
      return;
    }
    // Slack gives three seconds to open something, and Contra may take longer.
    const opened = await client.views.open({
      trigger_id: body.trigger_id,
      view: buildMessageModal('Getting a sign-in link from Contra…'),
    });
    viewId = opened.view?.id;
    const url = await beginSignIn();
    await client.views.update({
      view_id: /** @type {string} */ (viewId),
      view: buildPasteModal({ url, warning: storageWarning() }),
    });
  } catch (e) {
    logger.error(`Contra sign-in failed to start: ${e}`);
    if (viewId) {
      const view = buildMessageModal('Contra didn’t answer. Close this and try again in a minute.');
      await client.views.update({ view_id: viewId, view }).catch(() => {});
    }
  }
}
