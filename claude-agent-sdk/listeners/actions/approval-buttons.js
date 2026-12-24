import { buildResolvedCard } from '../../approvals/card-builder.js';
import { canApprove, executeProposal } from '../../approvals/executor.js';
import { proposalStore } from '../../approvals/store.js';
import { loadConventions } from '../../config/index.js';

/**
 * @param {import('@slack/web-api').WebClient} client
 * @param {import('../../approvals/store.js').Proposal} proposal
 * @param {import('@slack/types').KnownBlock[]} blocks
 * @returns {Promise<void>}
 */
async function updateCard(client, proposal, blocks) {
  if (!proposal.channelId || !proposal.messageTs) return;
  await client.chat.update({
    channel: proposal.channelId,
    ts: proposal.messageTs,
    text: 'Proposal resolved',
    blocks,
  });
}

/** @param {import('../../approvals/store.js').Proposal | null} proposal */
const goneText = (proposal) =>
  proposal?.status === 'replaced'
    ? 'This card was changed. The newer version is further down in its thread.'
    : 'This proposal has expired or was already resolved.';

/**
 * Approve button: permission check (in code, against config roles), then the
 * deterministic executor runs the write. The agent is never involved here.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs<import('@slack/bolt').BlockButtonAction>} args
 * @returns {Promise<void>}
 */
export async function handleProposalApprove({ ack, body, client, logger, respond }) {
  await ack();

  try {
    const conventions = loadConventions();
    const proposalId = body.actions[0].value;
    const userId = body.user.id;
    const proposal = proposalId ? proposalStore.get(proposalId) : null;

    if (!proposal || proposal.status !== 'pending') {
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: goneText(proposal),
      });
      return;
    }

    if (!canApprove(proposal, userId, conventions)) {
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text:
          proposal.type === 'scaffold' || proposal.type === 'client_update' || proposal.type === 'dashboard_sync'
            ? 'Only leads can approve project scaffolds, client-facing drafts and dashboard changes.'
            : 'Only the requester or a lead can approve this.',
      });
      return;
    }

    proposalStore.setStatus(proposal.id, 'approved');
    try {
      // `client` (bot Web API) is needed for canvas writes; clickup defaults inside.
      const result = await executeProposal(proposal, conventions, undefined, client, { approverId: userId });
      proposalStore.setStatus(proposal.id, 'executed');
      await updateCard(
        client,
        proposal,
        buildResolvedCard(proposal, { outcome: 'executed', actorId: userId, detail: result.summary }),
      );
    } catch (e) {
      proposalStore.setStatus(proposal.id, 'failed');
      const message = /** @type {Error} */ (e).message;
      logger.error(`Proposal ${proposal.id} execution failed: ${message}`);
      await updateCard(
        client,
        proposal,
        buildResolvedCard(proposal, { outcome: 'failed', actorId: userId, detail: `:warning: ${message}` }),
      );
    }
  } catch (e) {
    logger.error(`Failed to handle proposal approval: ${e}`);
  }
}

/**
 * Reject button: anyone in the team config can reject; the proposal is closed
 * and nothing is written.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs<import('@slack/bolt').BlockButtonAction>} args
 * @returns {Promise<void>}
 */
export async function handleProposalReject({ ack, body, client, logger, respond }) {
  await ack();

  try {
    const conventions = loadConventions();
    const proposalId = body.actions[0].value;
    const userId = body.user.id;
    const proposal = proposalId ? proposalStore.get(proposalId) : null;

    if (!proposal || proposal.status !== 'pending') {
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: goneText(proposal),
      });
      return;
    }

    // Bot bug/feature reports are filed by the whole team, including people not
    // in the config, so the reporter can withdraw their own. Everyone else —
    // and every other proposal type — must be a configured team member.
    const ownPmAgentIssue = proposal.type === 'pm_agent_issue' && userId === proposal.requesterId;
    if (!ownPmAgentIssue && !conventions.users[userId]) {
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: 'Only team members in the config can act on proposals.',
      });
      return;
    }

    proposalStore.setStatus(proposal.id, 'rejected');
    await updateCard(client, proposal, buildResolvedCard(proposal, { outcome: 'rejected', actorId: userId }));
  } catch (e) {
    logger.error(`Failed to handle proposal rejection: ${e}`);
  }
}
