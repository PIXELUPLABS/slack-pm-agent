import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { buildApprovalCard } from '../../approvals/card-builder.js';
import { canChange, postNewVersion } from '../../approvals/proposal-versions.js';
import { buildRegistration } from '../../approvals/registration.js';
import {
  applyDueDatePriorities,
  endOfWeek,
  resolveStage,
  snapDueDateToWeekday,
  snapStartDateToWeekday,
} from '../../approvals/scaffold-rules.js';
import { proposalStore } from '../../approvals/store.js';
import { isKnownPriority, isLead, knownStatuses, resolveStatus } from '../../config/index.js';
import { canBotPostInChannel, resolveChannelContext } from '../../config/resolver.js';
import * as clickupMcp from '../../integrations/clickup-mcp.js';
import { lookupChannelIdByName, resolveChannelArg } from './slack-read.js';

/** @param {string} text @returns {{ content: [{ type: 'text', text: string }] }} */
function asResult(text) {
  return { content: [{ type: 'text', text }] };
}

/**
 * Keep the references that actually point somewhere. Entries may be bare URLs
 * or "label: url" as read_channel_messages reports them — both are kept
 * verbatim (the label is useful on the task); anything without a URL is
 * dropped, so the model can't turn a description into a fake attachment.
 * @param {string[] | undefined} urls
 * @returns {string[] | undefined}
 */
function cleanReferences(urls) {
  const cleaned = [
    ...new Set(
      (Array.isArray(urls) ? urls : [])
        .map((u) => String(u).trim())
        .filter((u) => /https?:\/\/\S+/i.test(u))
        .map((u) => u.replace(/^[-•*]\s*/, '')),
    ),
  ];
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Strip channel-wide broadcast pings. The bot writes reminders on someone's
 * behalf; a misread instruction must never be able to ping a whole channel.
 * Slack's raw forms (`<!here>`, `<!channel>`, `<!everyone>`) and the literal
 * text a model is likely to type are both removed.
 * @param {string} text
 * @returns {{ text: string, stripped: boolean }}
 */
function stripBroadcasts(text) {
  const cleaned = String(text || '')
    .replace(/<!(here|channel|everyone)(\|[^>]*)?>/gi, '')
    .replace(/(^|\s)@(here|channel|everyone)\b/gi, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return { text: cleaned, stripped: cleaned !== String(text || '').trim() };
}

/**
 * Mentions are rendered in code, never by the model — a model that types
 * "@farhan" as literal text notifies nobody, which is exactly how this failed
 * before. Slack is the source of truth for who is a real user, so an ID absent
 * from `conventions.users` is still mentioned; config only supplies the display
 * name shown on the approval card.
 * @param {string[] | undefined} ids
 * @param {import('../../config/index.js').Conventions} conventions
 * @returns {{ ids: string[], names: string[], prefix: string }}
 */
function renderMentions(ids, conventions) {
  const clean = [
    ...new Set(
      (Array.isArray(ids) ? ids : [])
        // Accept a bare ID or a already-wrapped <@ID> — both arrive in practice.
        .map(
          (id) =>
            String(id)
              .trim()
              .replace(/^<@|>$/g, '')
              .split('|')[0],
        )
        .filter((id) => /^[UW][A-Z0-9]{2,}$/.test(id)),
    ),
  ];
  const names = clean.map((id) => conventions.users[id]?.name || `${id} (not in the team roster)`);
  return { ids: clean, names, prefix: clean.map((id) => `<@${id}>`).join(' ') };
}

/**
 * Unregistered-client alerts already sent, client key → epoch ms. Deduped so a
 * designer iterating on a draft (several canvas proposals in an afternoon)
 * pings the configured lead once, not once per proposal.
 * @type {Map<string, number>}
 */
let registrationAlerts = new Map();
const REGISTRATION_ALERT_TTL_MS = 6 * 60 * 60 * 1000;

/** Test hook. @returns {void} */
export function resetRegistrationAlertCache() {
  registrationAlerts = new Map();
}

/**
 * Someone just proposed a canvas in a `{key}-internal` channel whose key is
 * not a registered client — canvases only need the channel, so that's allowed,
 * but it usually means a new engagement nobody has registered yet. DM the
 * configured lead so the client gets set up. Deterministic (never the model's
 * call), deduped per client key, and best-effort: a failed DM never fails the
 * proposal.
 * @param {{ client: import('@slack/web-api').WebClient, conventions: import('../../config/index.js').Conventions, requesterId: string, channelId: string }} args
 * @returns {Promise<void>}
 */
async function maybeAlertUnregisteredClient({ client, conventions, requesterId, channelId }) {
  const alertTo = conventions.channels.registration_alert_slack_id;
  // No recipient configured, or the recipient did it themselves — nothing to say.
  if (!alertTo || alertTo === requesterId) return;
  const ctx = await resolveChannelContext({ client, conventions, channelId });
  if (ctx.kind !== 'client-internal' || !ctx.clientKey) return;
  if (conventions.clients[ctx.clientKey]) return;
  const last = registrationAlerts.get(ctx.clientKey);
  if (last && Date.now() - last < REGISTRATION_ALERT_TTL_MS) return;
  try {
    await client.chat.postMessage({
      channel: alertTo,
      text:
        `:bell: <@${requesterId}> just proposed a canvas in <#${channelId}> for *${ctx.clientKey}*, ` +
        `but \`${ctx.clientKey}\` is not registered in config/conventions.json. ` +
        `DM me "register ${ctx.clientKey}" and approve the card to set them up.`,
    });
    // Only a DM that actually went out claims the dedupe slot.
    registrationAlerts.set(ctx.clientKey, Date.now());
  } catch {
    // Best-effort: the proposal matters more than the nudge.
  }
}

/**
 * Proposal tools — the ONLY way the agent expresses a write. Each tool stores
 * structured JSON and posts a Block Kit approval card; deterministic code in
 * approvals/executor.js runs it after a human approves. The agent never
 * writes directly.
 * @param {{ client: import('@slack/web-api').WebClient, userId: string, channelId: string, threadTs: string, channelType?: string }} deps
 * @param {import('../../config/index.js').Conventions} conventions
 * @returns {any[]}
 */
export function createProposalTools(deps, conventions) {
  // The cards that were waiting in this thread when the person wrote. Ones posted while answering don't count.
  const waiting = proposalStore.waitingIn(deps.channelId, deps.threadTs);

  /**
   * @param {string | undefined} replaces - The card this one takes the place of, "none", or nothing.
   * @param {import('../../approvals/store.js').ProposalType} type
   * @param {any} payload
   * @param {string} [clientKey]
   * @param {string} [targetChannelId] - Defaults to the current thread.
   * @returns {Promise<{ content: [{ type: 'text', text: string }] }>}
   */
  async function postProposal(replaces, type, payload, clientKey, targetChannelId) {
    const sameType = waiting.filter((p) => p.type === type && proposalStore.get(p.id)?.status === 'pending');
    if (!replaces && sameType.length) {
      return asResult(
        `Nothing posted yet. This thread already has a card like this waiting (${sameType.map((p) => p.id).join(', ')}). ` +
          'If you are changing it, call this again with "replaces" set to its id. If this is something separate, set ' +
          '"replaces" to "none".',
      );
    }
    const old = replaces && replaces !== 'none' ? waiting.find((p) => p.id === replaces) : undefined;
    if (replaces && replaces !== 'none' && (!old || old.type !== type)) {
      return asResult(`Nothing posted: "${replaces}" is not a waiting ${type} card in this thread.`);
    }
    if (old && !canChange(old, deps.userId, conventions)) {
      return asResult('Nothing posted: only someone on the team can change this card.');
    }
    const channel = old?.channelId || targetChannelId || deps.channelId;
    // Hard rule: no bot messages in client channels — refuse in code even if
    // something upstream slipped through. Resolved by channel name and
    // fail-closed, so an unmapped or brand-new client channel is still refused.
    const post = await canBotPostInChannel({
      client: deps.client,
      conventions,
      channelId: channel,
      // Only meaningful for the current channel; a targeted channel is resolved by name.
      ...(channel === deps.channelId && { channelType: deps.channelType }),
    });
    if (!post.allowed) {
      return asResult(`Refused: approval cards can never be posted in client channels (${post.reason}).`);
    }
    // Writes need a confirmed client→ClickUp mapping. Reads work on any channel,
    // but a task has to land in a specific list, so an unregistered client goes
    // through the one-tap registration card first.
    if (clientKey && !conventions.clients[clientKey]) {
      return asResult(
        `"${clientKey}" is not registered yet, so there is no confirmed ClickUp list to write to. ` +
          'Leads: call propose_client_registration with the client name to get a one-tap registration card ' +
          '(it resolves their ClickUp folder, lists, and Slack channels automatically). Otherwise ask a lead ' +
          `to register them. Registered clients: ${Object.keys(conventions.clients).join(', ')}`,
      );
    }
    if (old) {
      const next = await postNewVersion({ client: deps.client, old, payload, clientKey });
      return asResult(
        next
          ? `Proposal posted for approval (id ${next.id}), as version ${next.version}. The old card is closed. Nothing is written until it is approved.`
          : 'Nothing posted: that card was approved, rejected or changed in the meantime. Tell them to look at it.',
      );
    }
    const proposal = proposalStore.create({ type, payload, requesterId: deps.userId, clientKey });
    const posted = await deps.client.chat.postMessage({
      channel,
      ...(channel === deps.channelId && { thread_ts: deps.threadTs }),
      text: 'Proposal awaiting approval',
      blocks: buildApprovalCard(proposal),
    });
    proposalStore.attachMessage(
      proposal.id,
      /** @type {string} */ (posted.channel),
      /** @type {string} */ (posted.ts),
      channel === deps.channelId ? deps.threadTs : undefined,
    );
    return asResult(`Proposal posted for approval (id ${proposal.id}). Nothing is written until it is approved.`);
  }

  const replaces = z
    .string()
    .optional()
    .describe(
      'Only when a card already waits in this thread: its id to change that card, or "none" for a separate one.',
    );

  const taskSchema = {
    client_key: z.string().describe('Client key from conventions.'),
    title: z.string().max(120),
    description: z.string().optional(),
    priority: z.string().optional().describe('Priority name from conventions.'),
    due_date: z
      .string()
      .optional()
      .describe(
        'YYYY-MM-DD. Use the date the client stated in their message, as-is. Omit it when the client named no ' +
          'date — code then defaults the task to the end of the current week (Friday).',
      ),
    stage: z
      .string()
      .optional()
      .describe('Project Stage board group: planning, visual design, content, dev, or qa. Infer from the task type.'),
    assignee_slack_ids: z.array(z.string()).optional().describe('Slack IDs to assign, from the team list.'),
    parent_task_id: z.string().optional().describe('Parent task ID — creates this task as a subtask under it.'),
    tags: z.array(z.string()).optional().describe('Tag names that already exist in the ClickUp space.'),
    time_estimate_minutes: z.number().int().positive().optional().describe('Time estimate in minutes.'),
    source_quote: z.string().optional().describe('Verbatim client message this task is based on.'),
    reference_urls: z
      .array(z.string())
      .max(30)
      .optional()
      .describe(
        'EVERY image, file, and link the client shared in reference to this task — copy the Slack file permalinks ' +
          'and URLs exactly as read_channel_messages reported them (a "label: url" form is fine). They are attached ' +
          'to the ClickUp task description.',
      ),
    replaces,
  };

  const proposeTask = tool(
    'propose_task',
    'Propose one ClickUp task for approval. Set stage so the task lands in the right board group. Always include ' +
      'source_quote when the task comes from a client message, plus reference_urls for every image/file/link the ' +
      'client attached. Capture major deliverables only — not small tweaks to work the client already briefed.',
    taskSchema,
    ({
      client_key,
      title,
      description,
      priority,
      due_date,
      stage,
      assignee_slack_ids,
      parent_task_id,
      tags,
      time_estimate_minutes,
      source_quote,
      reference_urls,
      replaces,
    }) => {
      const resolvedStage = resolveStage(conventions, stage);
      if (stage && !resolvedStage) {
        return Promise.resolve(
          asResult(
            `Unknown stage "${stage}". Valid stages: ${Object.keys(conventions.clickup.project_stage_field?.options || {}).join(', ')}.`,
          ),
        );
      }
      if (!isKnownPriority(conventions, priority)) {
        return Promise.resolve(
          asResult(`Unknown priority "${priority}". Valid: ${Object.keys(conventions.clickup.priorities).join(', ')}.`),
        );
      }
      return postProposal(
        replaces,
        'task',
        {
          clientKey: client_key,
          title,
          description,
          priority,
          // Client's stated date wins; with none given, the house rule is the
          // end of the current week (Friday) rather than an undated task.
          dueDate: snapDueDateToWeekday(due_date) || endOfWeek(),
          stageName: resolvedStage?.name,
          stageOptionId: resolvedStage?.optionId,
          assigneeSlackIds: assignee_slack_ids,
          assigneeNames: (assignee_slack_ids || []).map((id) => conventions.users[id]?.name).filter(Boolean),
          parentTaskId: parent_task_id,
          tags,
          timeEstimateMinutes: time_estimate_minutes,
          sourceQuote: source_quote,
          referenceUrls: cleanReferences(reference_urls),
        },
        client_key,
      );
    },
  );

  const proposeTaskUpdate = tool(
    'propose_task_update',
    'Propose changes to one or more existing ClickUp tasks (name, description, priority, due_date, status, stage, ' +
      'assignees). Batch ALL related changes into ONE call — the approver gets a single card and taps once.',
    {
      updates: z
        .array(
          z.object({
            task_id: z.string(),
            task_name: z.string().optional().describe('Task name, shown on the approval card.'),
            fields: z
              .record(z.string(), z.string())
              .optional()
              .describe(
                'Field → new value. Allowed: name, description, priority, start_date, due_date (YYYY-MM-DD), status, ' +
                  'stage (Project Stage board group: planning, visual design, content, dev, or qa). ' +
                  'Do NOT put assignees here — use assignee_slack_ids instead.',
              ),
            assignee_slack_ids: z
              .array(z.string())
              .optional()
              .describe(
                'Slack IDs from the team list to (re)assign the task to. Sets the task assignees to these users.',
              ),
            unassign: z
              .boolean()
              .optional()
              .describe('Remove ALL assignees from the task. Ignores assignee_slack_ids when true.'),
          }),
        )
        .min(1),
      replaces,
    },
    ({ updates, replaces }) => {
      const adjustedUpdates = [];
      for (const { task_id, task_name, fields, assignee_slack_ids, unassign } of updates) {
        // Weekend dates snap per the agency calendar rule before the card renders.
        const adjusted = { ...(fields || {}) };
        if (adjusted.due_date) adjusted.due_date = /** @type {string} */ (snapDueDateToWeekday(adjusted.due_date));
        if (adjusted.start_date) {
          adjusted.start_date = /** @type {string} */ (snapStartDateToWeekday(adjusted.start_date));
        }
        if (adjusted.stage) {
          const resolvedStage = resolveStage(conventions, adjusted.stage);
          if (!resolvedStage) {
            return Promise.resolve(
              asResult(
                `Unknown stage "${adjusted.stage}" on task ${task_id}. Valid stages: ${Object.keys(conventions.clickup.project_stage_field?.options || {}).join(', ')}.`,
              ),
            );
          }
          // Store the canonical name; the executor resolves it to the option ID.
          adjusted.stage = resolvedStage.name;
        }
        if (!isKnownPriority(conventions, adjusted.priority)) {
          return Promise.resolve(
            asResult(
              `Unknown priority "${adjusted.priority}" on task ${task_id}. Valid: ${Object.keys(conventions.clickup.priorities).join(', ')}.`,
            ),
          );
        }
        if (adjusted.status) {
          const canonical = resolveStatus(conventions, adjusted.status);
          if (!canonical) {
            return Promise.resolve(
              asResult(
                `Unknown status "${adjusted.status}" on task ${task_id}. Valid: ${knownStatuses(conventions).join(', ')}.`,
              ),
            );
          }
          // Store canonical casing; the executor validates again as a safety net.
          adjusted.status = canonical;
        }
        adjustedUpdates.push({
          taskId: task_id,
          taskName: task_name,
          fields: adjusted,
          unassign,
          assigneeSlackIds: assignee_slack_ids,
          // Names for the approval card; IDs resolve to ClickUp users in the executor.
          assigneeNames: (assignee_slack_ids || []).map((id) => conventions.users[id]?.name).filter(Boolean),
        });
      }
      return postProposal(replaces, 'task_update', { updates: adjustedUpdates });
    },
  );

  const proposeQaTasks = tool(
    'propose_qa_tasks',
    'Propose a deduped batch of QA tasks from a QA thread. One approval creates all of them in the QA list.',
    {
      client_key: z.string(),
      tasks: z
        .array(
          z.object({
            title: z.string(),
            page: z.string().optional(),
            device: z.string().optional(),
            severity: z.string().optional().describe('Priority name from conventions.'),
            description: z.string().optional(),
          }),
        )
        .min(1),
      replaces,
    },
    ({ client_key, tasks, replaces }) => {
      // No QA list mapped → don't propose; instruct the human workflow instead
      // (a lead duplicates the demo QA board in ClickUp, config gets the ID).
      const clientConfig = conventions.clients[client_key];
      if (clientConfig && !clientConfig.qa_list_id) {
        return Promise.resolve(
          asResult(
            `${clientConfig.display_name} has no QA list yet. Ask a lead to duplicate the "QA Board Demo" list ` +
              `(demo project folder in ClickUp) into the ${clientConfig.display_name} folder — duplicating keeps the ` +
              'QA statuses (reported → in dev fix → …). Then add the new list ID as qa_list_id in ' +
              'config/conventions.json and restart the bot. Once that is done, ask me again and I will create the tasks.',
          ),
        );
      }
      return postProposal(replaces, 'qa_tasks', { clientKey: client_key, tasks }, client_key);
    },
  );

  const proposeScaffold = tool(
    'propose_project_scaffold',
    "Propose the milestone tasks for a new engagement, added to the client's EXISTING engagement list (client folders are duplicated from the demo template, so the list already exists). Leads only.",
    {
      client_key: z.string(),
      tasks: z
        .array(
          z.object({
            title: z.string(),
            description: z.string().optional(),
            start_date: z.string().optional().describe('YYYY-MM-DD — when work on the milestone begins.'),
            due_date: z.string().optional().describe('YYYY-MM-DD'),
            stage: z.string().optional().describe('Project Stage group: planning, visual design, content, dev, or qa.'),
            blocked_by: z
              .array(z.string())
              .optional()
              .describe('Titles of OTHER tasks in this scaffold that must finish first.'),
            assignee_slack_ids: z.array(z.string()).optional().describe('Slack IDs from the team list.'),
          }),
        )
        .min(1),
      replaces,
    },
    ({ client_key, tasks, replaces }) => {
      // Permission gate lives in code (config role), not in the prompt.
      if (!isLead(conventions, deps.userId)) {
        return Promise.resolve(asResult('Only leads can trigger project scaffolding.'));
      }
      const titles = new Set(tasks.map((t) => t.title));
      const tasks2 = tasks.map((t) => {
        const stage = resolveStage(conventions, t.stage);
        return {
          title: t.title,
          description: t.description,
          startDate: snapStartDateToWeekday(t.start_date),
          dueDate: snapDueDateToWeekday(t.due_date),
          stageName: stage?.name,
          stageOptionId: stage?.optionId,
          // Only dependencies that reference tasks in this same scaffold.
          blockedBy: (t.blocked_by || []).filter((title) => titles.has(title) && title !== t.title),
          assigneeSlackIds: t.assignee_slack_ids,
          assigneeNames: (t.assignee_slack_ids || []).map((id) => conventions.users[id]?.name).filter(Boolean),
        };
      });
      // Priorities are a deterministic agency rule (closest due date urgent,
      // second high, rest low) — applied in code, not model judgment.
      applyDueDatePriorities(tasks2);
      return postProposal(replaces, 'scaffold', { clientKey: client_key, tasks: tasks2 }, client_key);
    },
  );

  const proposeClientUpdate = tool(
    'propose_client_update',
    'Propose a client update draft. Posts to the internal drafts channel for sign-off; a human sends it. Leads only.',
    {
      client_key: z.string(),
      draft: z.string().describe('The full update text, written in the agency voice.'),
      replaces,
    },
    ({ client_key, draft, replaces }) => {
      if (!isLead(conventions, deps.userId)) {
        return Promise.resolve(asResult('Only leads can trigger client-facing drafts.'));
      }
      const draftsChannel = conventions.channels.drafts_channel_id || undefined;
      return postProposal(replaces, 'client_update', { clientKey: client_key, draft }, client_key, draftsChannel);
    },
  );

  const proposeClientRegistration = tool(
    'propose_client_registration',
    'Register a new client: code finds their ClickUp folder/lists and Slack channels ({key}-pixelup, {key}-internal) and proposes the config entry. Leads only.',
    {
      client_name: z.string().describe('Client name matching their ClickUp folder, e.g. "Marker".'),
      replaces,
    },
    async ({ client_name, replaces }) => {
      // Permission gate lives in code (config role), not in the prompt.
      if (!isLead(conventions, deps.userId)) {
        return asResult('Only leads can register clients.');
      }
      try {
        const { clientKey, entry, notes } = await buildRegistration({
          clientName: client_name,
          slackClient: deps.client,
          clickup: clickupMcp,
        });
        if (conventions.clients[clientKey]) {
          return asResult(`Client "${clientKey}" is already registered.`);
        }
        return postProposal(replaces, 'client_registration', { clientKey, entry, notes });
      } catch (e) {
        return asResult(/** @type {Error} */ (e).message);
      }
    },
  );

  const proposeAutomationIdea = tool(
    'propose_automation_idea',
    'Log a process-automation idea to the internal Automation Ideas list (Operations space). Open to anyone on ' +
      'the team, not just leads — this is not client work.',
    {
      title: z.string().max(120).describe('Short, specific summary of the idea.'),
      description: z.string().optional().describe('The idea in more detail: what process, what it would save.'),
      replaces,
    },
    ({ title, description, replaces }) => {
      if (!conventions.internal_lists?.automation_ideas) {
        return Promise.resolve(
          asResult(
            'The Automation Ideas list is not configured yet — add internal_lists.automation_ideas.list_id in ' +
              'config/conventions.json and restart the bot.',
          ),
        );
      }
      return postProposal(replaces, 'automation_idea', { title, description });
    },
  );

  const proposePmAgentIssue = tool(
    'propose_pm_agent_issue',
    'Log a bug or feature request ABOUT THIS BOT to the PM Agent Bugs / Ideas list. Use this whenever a ' +
      'teammate reports that the agent did something wrong, or asks for behaviour it does not have yet. ' +
      'Open to anyone — no role needed. Always pass screenshot_file_ids for any image they attached.',
    {
      kind: z
        .enum(['bug', 'feature'])
        .describe(
          'bug = the agent misbehaved or failed to do something it should already do. ' +
            'feature = a request for behaviour it does not have yet. If genuinely unclear, ask before proposing.',
        ),
      title: z.string().max(120).describe('Short, specific summary — what broke, or what should exist.'),
      description: z
        .string()
        .optional()
        .describe(
          "Detail in the reporter's own words: what they did, what happened, what they expected. " +
            'Do not add a "reported by" line — code adds that.',
        ),
      screenshot_file_ids: z
        .array(z.string())
        .max(10)
        .optional()
        .describe(
          'Slack file IDs (the "id: F…" values shown for files shared in this thread) for every screenshot ' +
            'or image the reporter attached. They are uploaded as attachments on the ClickUp task.',
        ),
      replaces,
    },
    ({ kind, title, description, screenshot_file_ids, replaces }) => {
      const list = conventions.internal_lists?.pm_agent_issues;
      if (!list) {
        return Promise.resolve(
          asResult(
            'The PM Agent Bugs / Ideas list is not configured yet — add internal_lists.pm_agent_issues.list_id ' +
              'in config/conventions.json and restart the bot.',
          ),
        );
      }
      if (!list.kinds?.[kind]) {
        return Promise.resolve(
          asResult(`"${kind}" has no tag mapping — add internal_lists.pm_agent_issues.kinds.${kind} in config.`),
        );
      }
      return postProposal(replaces, 'pm_agent_issue', {
        kind,
        title,
        description,
        screenshotFileIds: Array.isArray(screenshot_file_ids) ? screenshot_file_ids.slice(0, 10) : undefined,
      });
    },
  );

  const proposeTaskMove = tool(
    'propose_task_move',
    "Propose moving an existing task into a different client's list. Moves into the client's engagement list by " +
      'default; set to_qa_list to move it into their QA list instead.',
    {
      task_id: z.string(),
      task_name: z.string().optional().describe('Task name, shown on the approval card.'),
      destination_client_key: z.string().describe('Client whose list the task should move into.'),
      to_qa_list: z.boolean().optional().describe("Move into the client's QA list instead of the engagement list."),
      replaces,
    },
    ({ task_id, task_name, destination_client_key, to_qa_list, replaces }) =>
      postProposal(
        replaces,
        'task_move',
        { taskId: task_id, taskName: task_name, destClientKey: destination_client_key, toQa: Boolean(to_qa_list) },
        destination_client_key,
      ),
  );

  const proposeCanvasUpdate = tool(
    'propose_canvas_update',
    'Create or edit a channel canvas. Target an internal channel ("{key}-internal"), a channel name, or a channel ID ' +
      '— NEVER a client channel (a bare client key resolves to the client channel and is refused). Content is ' +
      'Markdown. mode "replace" sets the whole canvas, "append" adds to the end, "prepend" adds to the top.',
    {
      channel: z.string().describe('Internal channel ("{key}-internal"), channel name, or channel ID.'),
      markdown: z.string().describe('Canvas content in Markdown.'),
      mode: z.enum(['replace', 'append', 'prepend']).optional().describe('Default replace.'),
      title: z.string().optional().describe('Canvas title — used only when creating a new canvas.'),
      replaces,
    },
    async ({ channel, markdown, mode, title, replaces }) => {
      const resolved = resolveChannelArg(conventions, channel);
      let channelId = resolved.id;
      if (!channelId && resolved.lookupName) {
        channelId = await lookupChannelIdByName(deps.client, resolved.lookupName);
      }
      if (!channelId) {
        return asResult(`No channel matching "${channel}" is visible to the bot.`);
      }
      const canvasTarget = await canBotPostInChannel({ client: deps.client, conventions, channelId });
      if (!canvasTarget.allowed) {
        return asResult(
          `Refused: the bot never creates or edits canvases in client channels (${canvasTarget.reason}).`,
        );
      }
      const result = await postProposal(replaces, 'canvas_update', {
        channelId,
        channelLabel: channel,
        markdown,
        mode: mode || 'replace',
        title,
      });
      // Canvas writes don't require a registered client (the guard is by
      // channel name) — but an unregistered `{key}-internal` target usually
      // means a brand-new engagement, so nudge the configured lead to run
      // registration. Only after the card actually posted.
      if (result.content[0].text.startsWith('Proposal posted')) {
        await maybeAlertUnregisteredClient({
          client: deps.client,
          conventions,
          requesterId: deps.userId,
          channelId,
        });
      }
      return result;
    },
  );

  const proposeChannelMessage = tool(
    'propose_channel_message',
    'Post a plain message in an INTERNAL Slack channel — reminders, nudges, heads-ups, "tell the team X". ' +
      'Use this, NOT propose_canvas_update, whenever the point is for people to SEE or be PINGED by something: a ' +
      'canvas edit is a silent document change that notifies nobody. Target an internal channel ' +
      '("{key}-internal"), a channel name, or a channel ID — never a client channel. Put the people to ping in ' +
      'mention_slack_ids (Slack IDs, as they appear in the message you read) and write text WITHOUT their names — ' +
      'code prepends the mentions so they actually notify. Never write "@name" yourself.',
    {
      channel: z.string().describe('Internal channel ("{key}-internal"), channel name, or channel ID.'),
      text: z.string().max(3000).describe('The message body. Do NOT include @mentions — use mention_slack_ids.'),
      mention_slack_ids: z
        .array(z.string())
        .max(20)
        .optional()
        .describe('Slack IDs to ping, copied exactly from the message you read. Code renders them as mentions.'),
      thread_ts: z
        .string()
        .optional()
        .describe('Post as a reply in this existing thread instead of as a new channel message.'),
      replaces,
    },
    async ({ channel, text, mention_slack_ids, thread_ts, replaces }) => {
      const resolved = resolveChannelArg(conventions, channel);
      let channelId = resolved.id;
      if (!channelId && resolved.lookupName) {
        channelId = await lookupChannelIdByName(deps.client, resolved.lookupName);
      }
      if (!channelId) {
        return asResult(`No channel matching "${channel}" is visible to the bot.`);
      }
      // Hard rule, re-checked at execute time too: by channel NAME, fail-closed.
      const target = await canBotPostInChannel({ client: deps.client, conventions, channelId });
      if (!target.allowed) {
        return asResult(`Refused: the bot never posts in client channels (${target.reason}).`);
      }
      const body = stripBroadcasts(text);
      if (!body.text) {
        return asResult('Refused: the message is empty once channel-wide pings are removed.');
      }
      const mentions = renderMentions(mention_slack_ids, conventions);
      return postProposal(replaces, 'channel_message', {
        channelId,
        channelLabel: channel,
        text: body.text,
        mentionIds: mentions.ids,
        mentionNames: mentions.names,
        ...(thread_ts ? { threadTs: thread_ts } : {}),
        ...(body.stripped ? { broadcastStripped: true } : {}),
      });
    },
  );

  const proposeClientChannels = tool(
    'propose_client_channels',
    "Ask for a client's Slack channels to be made, named our way: #<short name>-internal for the team and " +
      '#<short name>-pixelup shared with the client. Or for the full setup of a new client. Makes a card ' +
      'for approval; code makes the channels after an approver taps Approve. Open to the whole team.',
    {
      client_name: z.string().max(80).describe('As the client writes it, e.g. "Acme Labs".'),
      what: z
        .enum(['channels', 'internal_only', 'client_only', 'full_setup'])
        .describe(
          'channels = both channels with the team in them (use this when they just ask for channels). internal_only / ' +
            'client_only = just that one. full_setup = both channels, plus the Slack Connect invite to the client, ' +
            'the dashboard and the welcome message.',
        ),
      short_name: z
        .string()
        .max(60)
        .optional()
        .describe('Only if they gave one: lowercase letters, numbers, dashes, without "-internal" or "-pixelup".'),
      website: z.string().max(200).optional(),
      contact_email: z.string().max(200).optional().describe("The client's contact, exactly as they wrote it."),
      designer_slack_ids: z.array(z.string()).max(10).optional().describe('Slack IDs, only of designers they named.'),
    },
    async ({ client_name, what, short_name, website, contact_email, designer_slack_ids }) => {
      // Loaded here: at the top it would be a circle, since the schedules it uses import the agent.
      const { askForChannels } = await import('../../approvals/onboarding.js');
      const { channelNames, channelsOf, onboardingSettings } = await import('../../approvals/onboarding-record.js');
      const result = await askForChannels({
        client: deps.client,
        conventions,
        userId: deps.userId,
        typed: {
          name: client_name,
          key: short_name || '',
          website: website || '',
          email: contact_email || '',
          designers: designer_slack_ids || [],
          just: /** @type {const} */ ({
            channels: 'both',
            internal_only: 'internal',
            client_only: 'client',
            full_setup: '',
          })[what],
        },
      });
      if ('problems' in result) {
        return asResult(`Nothing posted. ${[...new Set(Object.values(result.problems))].join(' ')}`);
      }
      const { channelId, ts, record } = result.card;
      const names = channelNames(record.key);
      const made = channelsOf(record)
        .map((kind) => `#${names[kind]}`)
        .join(' and ');
      const link = await deps.client.chat.getPermalink({ channel: channelId, message_ts: ts }).then(
        (r) => r.permalink,
        () => '',
      );
      const { approvers, cardsTo } = onboardingSettings(conventions);
      const nameOf = (/** @type {string} */ id) => conventions.users[id]?.name || 'an approver';
      // Only the person who gets it can open a direct message, so a link would be a dead end for everyone else.
      const where = cardsTo
        ? `Card sent to ${nameOf(cardsTo)} as a direct message`
        : `Card posted in <#${channelId}>${link ? `: ${link}` : ''}`;
      return asResult(
        `${where}, for ${made}. Nothing is made until ` +
          `${(cardsTo ? [cardsTo] : approvers).map(nameOf).join(' or ')} approves it. ` +
          'They can change it by replying in its thread. Approving does all of it, so there is no next step to propose.' +
          (record.test ? ' New client setup is in test mode, so approving it will not make anything yet. Say so.' : ''),
      );
    },
  );

  return [
    proposeClientChannels,
    proposeTask,
    proposeTaskUpdate,
    proposeTaskMove,
    proposeQaTasks,
    proposeScaffold,
    proposeClientUpdate,
    proposeClientRegistration,
    proposeAutomationIdea,
    proposePmAgentIssue,
    proposeCanvasUpdate,
    proposeChannelMessage,
  ];
}
