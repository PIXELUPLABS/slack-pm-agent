import { handleProposalApprove, handleProposalReject } from './approval-buttons.js';
import { handleDraftApprove, handleDraftEdit, handleDraftReject } from './draft-buttons.js';
import { handleFeedbackButton } from './feedback-buttons.js';
import { handleIssueButton } from './issue-buttons.js';
import {
  handleContraConnect,
  handleOnboardingApprove,
  handleOnboardingDismiss,
  handleOnboardingEdit,
  handleOnboardingStart,
} from './onboarding-buttons.js';

/**
 * Register action listeners with the Bolt app.
 * @param {import('@slack/bolt').App} app
 * @returns {void}
 */
export function register(app) {
  app.action(/^category_/, handleIssueButton);
  app.action('feedback', handleFeedbackButton);
  app.action('proposal_approve', handleProposalApprove);
  app.action('proposal_reject', handleProposalReject);
  app.action('draft_approve', handleDraftApprove);
  app.action('draft_edit', handleDraftEdit);
  app.action('draft_reject', handleDraftReject);
  app.action('onboarding_approve', handleOnboardingApprove);
  app.action('onboarding_edit', handleOnboardingEdit);
  app.action('onboarding_dismiss', handleOnboardingDismiss);
  app.action('onboarding_start', handleOnboardingStart);
  app.action('contra_connect', handleContraConnect);
  // A button that only opens a web page still sends an event, and Slack shows a warning unless it is answered.
  app.action('contra_open', async ({ ack }) => ack());
}
