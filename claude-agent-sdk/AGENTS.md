# AGENTS.md - claude-agent-sdk

JavaScript implementation of Pixelup Bot using the [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) (`@anthropic-ai/claude-agent-sdk`).

See the [root AGENTS.md](../AGENTS.md) for monorepo-wide architecture and shared patterns, and `.claude/CLAUDE.md` for the product spec and hard rules.

## Setup

```sh
cp .env.sample .env   # Fill in ANTHROPIC_API_KEY, SLACK_BOT_TOKEN, SLACK_APP_TOKEN
npm install
npm run auth:clickup     # One-time OAuth sign-in for the ClickUp MCP server
npm run auth:fireflies   # One-time OAuth sign-in for the Fireflies MCP server
npm start
```

MCP auth is OAuth (PKCE + dynamic client registration): the `auth:*` scripts walk the browser flow once, save tokens to `data/mcp-auth/` (gitignored), and the bot refreshes them automatically. The app boots and runs without `ANTHROPIC_API_KEY` or MCP authorization — unauthorized servers don't attach and writes fail with clear errors pointing at the auth scripts.

## Environment Variables

| Variable | Description |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Anthropic API key |
| `CLICKUP_MCP_TOKEN` | Optional static bearer override (skips OAuth for ClickUp) |
| `CLICKUP_MCP_URL` | Optional override (default `https://mcp.clickup.com/mcp`) |
| `FIREFLIES_MCP_TOKEN` | Optional static bearer override (skips OAuth for Fireflies) |
| `FIREFLIES_MCP_URL` | Optional override (default `https://api.fireflies.ai/mcp`) |
| `TLDV_API_KEY` | Optional; matches call recaps to clients by who was invited, and enables `read_link` on tl;dv meeting links (tl;dv → Settings → API keys, Pro/Business plan) |
| `TLDV_API_URL` | Optional override (default `https://pasta.tldv.io/v1alpha1`) |
| `DOCUMENT_MODEL` | Optional override for PDF reading (default `claude-sonnet-5`, the agent's pinned model) |
| `MCP_OAUTH_CALLBACK_PORT` | Localhost callback port for `npm run auth:*` (default 8976) |
| `DASHBOARD_BOT_KEY` | The client dashboard's bot key (its Worker's `BOT_API_KEY`). Without it the daily dashboard sync does not start |
| `DASHBOARD_URL` | Optional override (default `https://client-dashboard.design-eb6.workers.dev`); https only, or `http://localhost` for local testing |
| `CONTRA_MCP_URL` | Optional override (default `https://contra.com/mcp`) |
| `CONTRA_MCP_TOKEN` | Optional static bearer override (skips the Contra sign-in) |
| `MCP_AUTH_DIR` | Optional folder for the Contra sign-in. Default: `mcp-auth` on the Railway volume, or `data/mcp-auth` without one |
| `PUBLIC_URL` | Optional; the bot's own https address, for the Contra sign-in link. A Railway domain is found by itself |
| `WELCOME_ONBOARDING_FORM_URL`, `WELCOME_BRAND_FORM_URL`, `WELCOME_KICKOFF_URL` | Links in the welcome message for new clients. `{client}` and `{website}` are filled in. A missing one shows as "[add the … link]" on the card, which can't be approved until it is filled in |
| `SLACK_BOT_TOKEN` | Bot token (`xoxb-`) |
| `SLACK_APP_TOKEN` | App-level token (`xapp-`) for Socket Mode |
| `SLACK_CLIENT_ID` | OAuth client ID (for `app-oauth.js`) |
| `SLACK_CLIENT_SECRET` | OAuth client secret (for `app-oauth.js`) |
| `SLACK_SIGNING_SECRET` | Signing secret (for `app-oauth.js`) |
| `SLACK_REDIRECT_URI` | OAuth redirect URI (for `app-oauth.js`) |

## Commands

```sh
npm install          # Install dependencies
npm start            # Start the app
npm run auth:clickup    # One-time OAuth flow for the ClickUp MCP server
npm run auth:fireflies  # One-time OAuth flow for the Fireflies MCP server
npm run dashboard-sync:coverage   # Which client channel feeds each dashboard, and which internal channel gets its card? (free)
npm run dashboard-sync            # Build today's dashboard cards and print them (sends nothing, changes nothing)
npm run dashboard-sync -- --only ultra --send # ...one dashboard, and post its card in #ultra-internal (never in the client channel; a lead still has to approve)
npm run silence-alert:coverage    # Which channels of the 24-hour silence alert is the bot missing from? (free)
npm run silence-alert             # Check every client for silence and print the alerts and drafts (sends nothing)
npm run silence-alert -- --only pvx --send # ...one client, and post it in the test channel (only while silence_alerts.dry_run or alert_dry_run is on)
npm run progress-updates          # Draft today's Tuesday/Friday client updates and print them (sends nothing)
npm run progress-updates -- --as-of "2026-12-22 21:00" --only cypen,pvx # ...as if it were then (IST), ignoring everything later
npm run progress-updates -- --send       # ...and post them in the test channel (refused while silence_alerts.dry_run is off, as it is now)
npm run progress-updates -- --reminder   # The midnight follow-up, for drafts already posted that day
npm run call-recaps               # Recap client calls from the last day and print them (sends nothing)
npm run call-recaps -- --as-of "2026-12-19 22:55" --only final # ...as if it were then (IST), one client
npm run call-recaps -- --send            # ...and post them in the test channel (refused while silence_alerts.dry_run is off, as it is now)
npm run daily-updates             # Draft today's Mon/Wed/Thu client updates and print them (sends nothing)
npm run daily-updates -- --only pvx --send # ...one client, and post it in the test channel (refused while silence_alerts.dry_run is off, as it is now)
npm run auth:contra               # Sign in to Contra on this computer only (the live bot has its own: Home tab → Connect Contra)
npm run contra:check              # What Contra returns and how the bot reads it (reads only, sends nothing)
npm run lint         # Biome lint and format check
npm run lint:fix     # Auto-fix lint and format issues
npm run check        # Type check JavaScript with tsc (checkJs)
```

## Testing

Tests use the Node.js built-in test runner (`node:test`) and assertion module (`node:assert`).

```sh
npm test             # Run all tests
```

### Conventions

- Test files live in `tests/` and mirror the source directory structure
- File naming: `<source-file>.test.js` (not `.spec.js`)
- Use `describe()` / `it()` / `beforeEach()` blocks from `node:test`
- Use `mock.fn()` from `node:test` for mocking — no external mock libraries
- Assertions use `node:assert` (`strictEqual`, `ok`, `deepStrictEqual`)
- Mock Slack client methods as `mock.fn()` objects with the needed nested structure
- Test files use ES module `import` statements (`"type": "module"`)
- No test may hit the network; integration modules are covered via missing-token error paths and injected fakes

## Architecture

### Folder map

| Directory | Purpose |
|-----------|---------|
| `agent/` | `pixelup.js` (agent + system prompt) and `tools/` (tool factories) |
| `approvals/` | Proposal store, Block Kit card builder, deterministic executor; client drafts with their versions, buttons and thread replies (`draft-record.js`, `draft-thread.js`), and the only code that posts in a client channel (`client-send.js`); new client onboarding: the card (`onboarding-record.js`), recognising clients we have (`onboarding-match.js`), the welcome message (`onboarding-welcome.js`), and the only code that creates channels or invites people (`onboarding.js`); changing a waiting card from its thread (`card-replies.js`, `onboarding-thread.js`, `dashboard-thread.js`, `proposal-versions.js`); drafts the designer sends by hand (`hand-sent.js`) |
| `config/` | `conventions.json` (non-derivable conventions + per-client overrides), validated loader/helpers, and `resolver.js` (runtime channel↔client and client→ClickUp resolution, memoized) |
| `integrations/` | Client dashboard bot endpoint (`dashboard.js`), MCP server config (`mcp-servers.js`), OAuth provider/token store (`mcp-auth.js`), executor's MCP write client (`clickup-mcp.js`), document text extraction (`document-reader.js`), tl;dv read client (`tldv.js`), Contra: read-only client (`contra.js`), making sense of its answers (`contra-payments.js`), sign-in (`contra-signin.js`) and its two web pages (`signin-server.js`) |
| `scripts/` | `authorize-mcp.js` — one-time interactive OAuth flow (also prints the server's real tool names) |
| `listeners/` | Bolt listeners: `events/`, `actions/`, `shortcuts/`, `views/` (`events/tldv-sales-thread.js` copies tl;dv call notes into the matching #sales booking thread) |
| `schedules/` | Daily client dashboard sync (`dashboard-sync.js`); hourly 24-hour silence alert with a drafted client update (`silence-alert.js`, drafting in `agent/silence-draft.js`); main client update drafted every Tuesday and Friday (`progress-updates.js`, drafting in `agent/update-draft.js`); call recaps from tl;dv notes (`call-recaps.js`, client matching in `call-matching.js`, reading in `call-notes.js`, writing in `agent/call-recap.js`); short client update on Mon/Wed/Thu (`daily-updates.js`, writing in `agent/daily-draft.js`); what those share: reading and posting (`draft-pipeline.js`), start times (`due-runs.js`), who owns what and which dates are safe (`agent/work-items.js`, `agent/draft-dates.js`), wording (`agent/draft-rules.js`); watching Contra for new payment links and payments (`contra-watch.js`); older ClickUp-based Tue/Fri drafts (`client-updates.js`, off); reading what was said in a channel (`channel-activity.js`) |
| `thread-context/` | `SessionStore` for Claude session IDs |

### Agent Layer

The agent is defined in `agent/pixelup.js`:

- `runPixelupAgent(text, sessionId, deps)` wraps `query()` from the SDK
- Model pinned to `claude-sonnet-5`; `maxTurns` capped to bound token spend
- System prompt + conventions summary are built once at module load so the prompt stays stable for Anthropic prompt caching
- Local tools are factories in `agent/tools/` wrapped in an in-process MCP server (`pixelup-tools`) via `createSdkMcpServer()`
- ClickUp and Fireflies attach as external HTTP MCP servers when their tokens are set; the agent may only call the **read-only tools named in the allowlist** (no wildcards) — every write/delete tool those servers expose is denied
- `permissionMode: 'default'` + explicit `allowedTools` is the enforcement mechanism; do not switch to `bypassPermissions` (it would unlock external write/delete tools)

### Approval pipeline

Agent `propose_*` tool → structured JSON in `approvals/store.js` → Block Kit card (`approvals/card-builder.js`) → Approve/Reject buttons (`listeners/actions/approval-buttons.js`, permission-checked against config roles) → `approvals/executor.js` performs the ClickUp write deterministically via `integrations/clickup-mcp.js` (an MCP client calling named create/update tools — no delete calls exist). Client updates execute as a no-op: approval marks the draft ready for a human to send. Two proposal types write to Slack rather than ClickUp — `canvas_update` (channel canvas) and `channel_message` (a plain message in an internal channel, for reminders and heads-ups). Both re-check `canBotPostInChannel` in the executor, and `channel_message` renders its `<@ID>` mentions there from IDs code validated at propose time.

### Changing a card by replying to it

Every card that waits for approval can be changed by replying in its thread. A reply never approves anything: that is always the button. Who reads the reply depends on the card:

| Card | Read by | What happens |
|------|---------|--------------|
| New client, or channels for a client | `approvals/onboarding-thread.js` | Approvers only, also in a direct message. The card changes in place, through the same checks as the Edit form. The welcome message is changed like any client draft, and "use this:" takes it word for word |
| Dashboard changes, client channel summary | `approvals/dashboard-thread.js` | A new version in the thread. Unmentioned changes are copied by code; all go through `checkChanges` again |
| Everything the agent proposes | the agent (`listeners/events/message.js`) | It is told which cards wait in the thread (`describeWaiting`) and proposes again with `replaces` |
| Call recaps, daily updates | `approvals/draft-thread.js` | A new version in the thread |
| Tuesday and Friday updates, silence drafts | `approvals/hand-sent.js` | The draft changes where it stands, so the message to copy is always the right one. "undo" goes back one change |

**Edit button on every client draft.** It opens the draft in a formatted text box (`listeners/views/draft-form.js`, converted by `approvals/draft-richtext.js`), for the same people as the replies. Saving does what a reply does and sends nothing. On Tuesday and Friday updates and silence drafts the button is on the note above the draft (`postNote`), so the draft stays plain text to copy; `asMessage` posts one over 4,000 characters as blocks, because Slack can't change a longer plain message.

- **One live card per thing.** `postNewVersion` closes the old card before it posts the new one, and reopens it if posting fails. A second card of the same type in a thread is refused until the agent says whether it is a change (`replaces: <id>`) or separate (`replaces: "none"`).
- **The requester stays the same**, so asking for a change never gives anyone the right to approve.
- **One answer per reply.** Slack sends a tagged reply as a message too, so `app-mentioned.js` stays out of threads the message listeners answer.
- **After a restart** proposal cards are gone (they are kept in memory). A reply under one gets one line saying so. New client cards live in Slack: replies missed meanwhile are answered at startup.

### New client onboarding

`schedules/contra-watch.js` looks at Contra every 10 minutes. A new payment link becomes a card, unless it is for a client we have. So does a payment from someone new that came another way (a project, an invoice). A payment from a client we have becomes a one-line note. The Home tab's "Set up a new client" makes the same card by hand, and so does asking the bot (`propose_client_channels`): "create the channels for Acme". An approver edits it, then approves, and `approvals/onboarding.js` does the rest, writing each step to the card as it finishes, so Try again only does what is missing.

- **Who gets the card:** `onboarding.cards_to`, one of the approvers, as a direct message. Only they can see and approve it. Without it, and always in a test run, cards go to a channel (`cardPlace`, `isCardPlace`). News about the Contra connection always goes to `onboarding.channel`.
- **The welcome message** is on the card in full, and what is on it is what the client gets. It is written from `approvals/onboarding-welcome.js` until someone changes it (`welcome_own`); after that only the client's name and website in the form's link follow the card. `sendWelcome` in `client-send.js` posts it, before the invite goes out.
- **A link and its payment are one card.** The card keeps the link's slug (`links`), and `addPayment` puts the payer's name and email on it when the link is paid.
- **Which links count:** made since `payments_since` and not archived. Published or not makes no difference. The name comes from the title: "Acme: Brand sprint" is certain, "Acme milestone 2" is a guess (`guessed`), and "Brand sprint" names nobody, so the card asks.
- **Anyone on the team may ask, only an approver approves.** `just` on the card says what to make: '' is the full setup; `both`, `internal` or `client` makes only those channels and adds the team, with no client invite, dashboard or welcome message. Names always follow `{key}-internal` and `{key}-pixelup`; the bot makes no other channels.
- **A client can host the shared channel themselves.** Slack only shows it to the bot once the bot is in it, so until then a card would make a second one.
- **State is the card.** Its metadata holds everything, and `rev` ties each button to what the person saw. Slack keeps 4,000 bytes of metadata on a message and silently drops all of it when there is more, so the data is packed and checked (`approvals/hidden-data.js`). No storage is used except for the Contra sign-in, which needs a Railway volume to survive a deploy.
- **`onboarding.dry_run`** (on unless exactly `false`): cards go to `silence_alerts.test_channel` and approving creates nothing. When turning it off, set `payments_since` to that day, and make sure the app has `channels:manage`, `groups:write` and `conversations.connect:write`.
- **Reading only:** the bot never writes to Contra. Its login can't be limited to reading, so `integrations/contra.js` refuses any tool that isn't in `READ_TOOLS` or that Contra doesn't mark as read-only.
- **What Contra tells us** (checked 2026-12-24): payments come from `list_contractor_transactions`, which says what was paid for but not by whom. The name is looked up in the project, invoice or payment link it came from. Only payment link buyers have an email, and not all of them; for the rest the approver types it on the card. Links come from `list_payment_links` (at most 50 a page), and have a title, a date and no client. Invoice numbers repeat, so an invoice is matched by number and title.
- **Recognising a client:** by email domain, website, company name or, when a payment names no company, by what the same person paid for before. If that says nothing certain, there is a card, and it says what they paid for before.
- **A new kind of entry or status** is reported in Slack, never guessed at: run `npm run contra:check` and add it in `contra-payments.js`. A project counts from its first payment, because Contra gives projects no date.
- **Dashboard:** it has no way to create a project yet, so `dashboard_owner` is asked to. `create_dashboard` turns on `createDashboardProject` once it does. The daily sync picks up channel pairs the bot created and starts when the dashboard exists.
- **Not covered:** the lists in `silence_alerts`, `progress_updates` and the other client drafts.

### Conversation Management

`thread-context/store.js` exports a `SessionStore` that stores **session IDs only** (not full message history). The Claude Agent SDK manages conversation history server-side. The store passes `{ resume: sessionId }` on subsequent turns to continue a conversation.

The store uses a `Map` keyed by `${channelId}:${threadTs}` with TTL-based cleanup and a max entry limit. `approvals/store.js` follows the same pattern for proposals.

### Permission & safety gates (in code, never in the prompt)

- `listeners/events/*` drop any event in a client-facing channel — the bot never posts there, except an approved draft or welcome message through `approvals/client-send.js`. The check is `canBotPostInChannel` (`config/resolver.js`): by channel name (`{client}-pixelup`), not by config ID, and fail-closed on an unidentifiable channel. Requires `channels:read`/`groups:read`
- Writes need a registered client: `propose_*` refuses an unknown client key and points at `propose_client_registration` (lead-only)
- `propose_project_scaffold` / `propose_client_update` require the `lead` role
- Approval buttons re-check roles before executing
- The agent's external MCP allowlist is read-only; `integrations/clickup-mcp.js` implements no delete call
- `read_link` fetches http(s) only and refuses private/internal addresses — re-checked after redirects, so a public URL cannot redirect into the private range. Everything it and `read_shared_file` return is wrapped as untrusted data, never instructions

### Tool Definitions

Tools are created by factories in `agent/tools/` using `tool()` from the Claude Agent SDK with Zod v4 schemas, returning MCP `CallToolResult` format:

```js
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

export function createMyTools(deps, conventions) {
  return [
    tool('tool_name', 'Terse description.', { query: z.string() }, async (args) => ({
      content: [{ type: 'text', text: 'result' }],
    })),
  ];
}
```
