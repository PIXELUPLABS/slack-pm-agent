import { handleContraFinish } from './contra-signin.js';
import { handleDraftForm } from './draft-form.js';
import { handleIssueSubmission } from './issue-modal.js';
import { handleOnboardingForm } from './onboarding-form.js';

/**
 * Register view listeners with the Bolt app.
 * @param {import('@slack/bolt').App} app
 * @returns {void}
 */
export function register(app) {
  app.view('issue_submission', handleIssueSubmission);
  app.view('onboarding_form', handleOnboardingForm);
  app.view('draft_form', handleDraftForm);
  app.view('contra_finish', handleContraFinish);
}
