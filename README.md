# AgentXRay

**A local-first, multi-platform inspector for coding-agent sessions.**

Reads the session logs of 13 coding agents from disk and puts messages, tool calls, execution traces, token usage, and task context in one interface. No instrumentation and no changes to your agent workflow.

[Live Demo](https://alloevil.github.io/AgentXRay/) · [Quick Start](#quick-start) · [Core Workflows](#core-workflows) · [Supported Platforms](#supported-platforms) · [Data & Privacy Boundaries](#data--privacy-boundaries) · [中文](README.zh-CN.md)

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-22+-339933?style=flat&logo=node.js&logoColor=white" alt="Node.js" />
  <a href="https://github.com/alloevil/AgentXRay/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/alloevil/AgentXRay/test.yml?style=flat&logo=githubactions&logoColor=white&label=tests" alt="Tests" /></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/alloevil/AgentXRay"><img src="https://api.scorecard.dev/projects/github.com/alloevil/AgentXRay/badge" alt="OpenSSF Scorecard" /></a>
  <a href="https://github.com/alloevil/AgentXRay/releases/latest"><img src="https://img.shields.io/github/v/release/alloevil/AgentXRay?style=flat&logo=github&color=blue" alt="Release" /></a>
  <img src="https://img.shields.io/badge/license-MIT-00ccff?style=flat" alt="License" />
</p>

![Sessions workspace with a project list, conversation, and session overview](screenshots/main-view.png)

> All screenshots use synthetic data. The to-do board uses additional sample items to illustrate its status groups.

## What AgentXRay Is

AgentXRay brings different agent session formats into one interface for **inspection, debugging, and review**. You can use it to answer questions like these.

- Which tools did this session call, with what arguments and results?
- Was time spent on model inference, tool execution, or retries?
- When did a sub-agent start, and how is it connected to its parent?
- Where were tokens spent, and what was the approximate cost?
- Which tasks did a long session contain, and which are still unfinished?
- Which prompts are worth reusing, and can they be installed into an existing workflow?

For supported local sessions, you can also continue the conversation or send a follow-up from a to-do item.

## Core Workflows

| Workflow | What it does |
|---|---|
| **Session browsing and search** | Browse sessions, messages, and projects across 13 platforms; search historical messages, tool output, and archived sessions across platforms |
| **Tool-call inspection** | Expand tool arguments and results, inspect duration, errors, and pairing. Missing upstream fields are shown as missing rather than fabricated |
| **Execution Trace** | Build per-turn waterfalls that separate model inference from tool execution; jump from a span back to its message and inspect slow or failed steps |
| **Context and sub-agents** | Reconstruct system context before a selected message; trace spawn relationships, child sessions for Codex/OMP/DSH/Claude Code, and context-window use |
| **Tasks and follow-ups** | Group declared task records and user messages into tasks, show pending, in-progress, and completed work, and jump back to supporting messages |
| **Usage and quality** | Aggregate input, output, cache, reasoning, estimated tokens, and cost; inspect tool errors, daily trends, annotations, and optional LLM judging |
| **Prompt workflow** | Extract human prompts, group them by working directory, cluster similar templates, attribute session outcomes, generate rewrites, and keep installable slash-command assets |
| **Review and handoff** | Follow new messages live; export Markdown, standalone HTML, or OTLP JSON; copy a resume command or open the original session/app; back up session logs incrementally |

## Interface Guide

Use the menu next to the AgentXRay logo to switch between Sessions (会话), To-do (待办), Analysis (分析), and Prompt. The screenshot above shows the session list, conversation, and overview. In the conversation, expand **执行过程** to inspect individual tool calls.

### From tasks to evidence

Expand a stage to see locally generated Chinese action labels, results and original tool descriptions. For recognized Botmux sends in Claude Code, the reader distinguishes submission from confirmed delivery. Use the Tasks panel to jump from progress and anomaly indicators to their source records.

Opening the reader or task panel does not invoke a model. In a local parent session, explicitly confirm an analysis or question to send selected redacted excerpts and your question to the configured OpenAI-compatible service. This feature never falls back to a command-line agent or posts to the original conversation. New activity does not automatically trigger analysis.

### Session trace

Select **轨迹** in a session to see when the model responded and how long each tool ran. Select a span for its details.

![Session trace showing model and tool spans on a timeline](screenshots/tool-calls.png)

![Expanded stage showing locally generated Chinese action labels](screenshots/session-intelligence.png)

### To-do

The board groups work across sessions by status. Open an item to see its linked session and supporting evidence. **介入记录** shows send receipts and follow-up progress.

![To-do board with five status columns](screenshots/todo-board.png)

### Analysis

Start with **全局分析** for tool counts, error clusters, and token totals on the current platform. The same workspace also provides session analysis and daily usage.

![Global analysis with tool statistics, error clusters, and token totals](screenshots/analysis-overview.png)

### Prompt

**发现** groups prompts from session history by working directory. Use **分析** to cluster similar prompts, and **已安装资产** to manage reusable prompts.

![Prompt discovery showing prompts grouped by working directory](screenshots/prompt-workflow.png)

**Frameworks** opens a reference dialog for platform log formats, storage locations, and capabilities. The desktop pet is maintained as an independent Electron package under `desktop/`.

## Quick Start

**1. Try the live demo**

Open [alloevil.github.io/AgentXRay](https://alloevil.github.io/AgentXRay/). The demo uses synthetic sessions and is read-only; features that require local files, an LLM backend, or persistent writes are unavailable.

**2. Inspect your own logs**

Requires Node.js ≥ 22:

```bash
npx @alloevil/agent-xray
```

Open [http://localhost:3800](http://localhost:3800). The server binds to `127.0.0.1` by default. AgentXRay discovers each platform's standard directory automatically; custom locations can be configured in Settings.

**3. Run from source**

```bash
git clone https://github.com/alloevil/AgentXRay.git
cd AgentXRay
npm ci
npm start
```

**Platform notes**

- DeepSeek Harness `.jsonl.zstd` logs require Node.js ≥ 22.15 for built-in zstd; plain JSONL logs work on any supported Node version.
- The first Doubao refresh needs `dfindexeddb` or `uv` for read-only Chromium IndexedDB parsing.
- Online speech is optional and requires network access; `@andresaya/edge-tts` is not needed when speech is disabled.

## Multiple servers in one window

![Shared conversation layout with source-qualified projects and independent server and platform filters](screenshots/federated-sessions.png)

Run the same complete AgentXRay build on each server (Node.js 22+ and `frontend/dist`), listening on `127.0.0.1:3800`. For a source checkout, run `npm ci`, `npm run build:ui`, then `npm start` on that server. A distribution that already includes the UI build does not need rebuilding; no separate remote agent package is required. The local UI does not install or start remote services.

On the local machine, configure a dedicated alias such as `agentxray-example` in `~/.ssh/config`, without inherited forwarding rules. Verify its host key and noninteractive access in your terminal. In **Settings → Server management (服务器管理)**, add its display name, SSH alias and remote AgentXRay port, then connect. AgentXRay opens and owns a loopback-only SSH tunnel; it never opens a public HTTP listener for the remote source.

Open **Sessions** to start on this machine. The server dropdown switches to one server, all servers, or a selected subset; the platform dropdown independently supports all platforms or a single platform. Every source uses the same project/session sidebar and conversation layout, with an expandable details panel. Rows and conversation headers identify their source, and projects from different servers remain separate. Remote conversations reuse message rendering, folded execution steps, find, reading order and the conversation outline. Search traverses the full matching session set and pages beyond 100 hits. One unavailable source is reported alongside the results from healthy sources. The selected conversation receives live updates and refetches missing pages after reconnecting.

Remote viewing is read-only. Selecting a local session retains its existing sending, deletion, export and analysis capabilities. Remote sessions show a read-only hint and do not expose local actions. Each server reads its own standard platform directories (or startup environment overrides); the local directory settings do not change remote roots. An older AgentXRay without federation protocol version 1 is reported as incompatible.

Only connection settings are saved locally, in `~/.agentxray/federation/sources.json`. Retrieved remote messages and query snapshots stay in memory, and these API responses use `Cache-Control: no-store`. Query snapshots expire after five minutes and are capped at 64 MiB per store; if a query exceeds the limit, narrow its scope. There is no SFTP transcript mirror and no offline remote history. Each remote instance still maintains its own normal AgentXRay caches and settings on that server.

## Typical Use Cases

- **Diagnose a failure**: start with the failing tool and slow spans in Trace, then inspect arguments, results, and reconstructed context.
- **Check completion state**: review tasks and follow-ups, then jump to the messages that support a conclusion.
- **Compare agents**: inspect session structure and token usage under the same interaction model across Claude Code, Codex, Cursor, Gemini CLI, and others.
- **Build a prompt library**: extract real prompts from history, cluster and rewrite them, then install selected entries as Claude Code, Codex, or OMP slash commands.
- **Share a review**: export Markdown, HTML, or OTLP for a teammate, issue, or downstream observability system.

## Supported Platforms

| Platform | Primary local data source |
|---|---|
| OpenClaw | `~/.openclaw/agents` |
| Codex | `~/.codex/sessions` + `~/.codex/archived_sessions` |
| Claude Code | `~/.claude/projects` |
| Claude Desktop Agent/Cowork | `~/Library/Application Support/Claude-3p/local-agent-mode-sessions` |
| Hermes | SQLite: `~/.hermes/state.db` |
| OMP | `~/.omp/agent/sessions` |
| DeepSeek Harness | `~/.dsh/sessions`; also honors `DSH_HOME` |
| Gemini CLI | `~/.gemini/tmp` |
| Cursor | `~/.cursor/projects` |
| Doubao | Chromium IndexedDB + `.sessions/*/agents/*/system/trajectory.jsonl` |
| WorkBuddy | `~/.workbuddy/projects` |
| Trae CN CLI | `~/.trae/cli/sessions`; encrypted Trae IDE databases are not supported |
| GitHub Copilot | `~/.copilot/session-state`; reads the event stream shared by Copilot CLI and the VS Code agent host |

Private log formats change over time. When a record is unsupported or incomplete, AgentXRay shows an error, empty state, or missing marker instead of guessing absent arguments, results, or token counts.

### Platform capabilities

The adapter registry exposes capabilities per platform. A blank cell means the operation is unavailable for that platform.

| Platform | Search | Context | Backup | Spawn | Watch | Open | Send |
|---|---:|---:|---:|---:|---:|---:|---:|
| OpenClaw | ✓ |  | ✓ | ✓ | ✓ |  |  |
| Codex | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Claude Code | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Claude Desktop | ✓ | ✓ | ✓ |  | ✓ | ✓ |  |
| Hermes | ✓ |  |  |  | ✓ |  |  |
| OMP | ✓ |  | ✓ | ✓ | ✓ | ✓ |  |
| DeepSeek Harness | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |  |
| Gemini CLI | ✓ |  | ✓ |  | ✓ | ✓ |  |
| Cursor | ✓ |  | ✓ |  | ✓ | ✓ |  |
| Doubao | ✓ |  | ✓ |  | ✓ | ✓ |  |
| WorkBuddy | ✓ |  | ✓ |  | ✓ | ✓ |  |
| Trae CN | ✓ |  | ✓ |  | ✓ | ✓ |  |
| GitHub Copilot | ✓ |  |  |  | ✓ |  |  |

`Send` is the intervention path that writes a user request into the monitored session. This intervention path supports Codex and Claude Code. The session composer and Feishu check availability separately for each session. `Open` may launch the owning app, resume a CLI session, or reveal the source file depending on the platform and operating system.

## Data & Privacy Boundaries

- **Local parsing by default**: parsing, search, Trace, tasks, and usage aggregation run on your machine. No SDK, plugin, or hosted observability backend is required.
- **Read source logs by default**: browsing, search, Trace, tasks, and analysis do not rewrite platform logs. An explicit intervention send can write a user request to a Codex or Claude Code session. Search indexes, usage rollups, task caches, prompt assets, lifecycle records, and backups live under `~/.agentxray/`.
- **LLM features are opt-in outbound**: prompt rewriting, semantic task grouping, and LLM judging send only the required text to the configured OpenAI-compatible endpoint after the user triggers them; a local `claude` CLI can also be used.
- **Speech is opt-in outbound**: server-side synthesis sends the text to Microsoft Edge online TTS and caches audio locally. The default “Fixed Edge” policy reports failures; “Allow fallback” explicitly enables system speech with a voice-change warning. The policy is shared with the desktop pet.
- **Remote access requires HTTPS and login**: AgentXRay always binds to `127.0.0.1`. For phone access across networks, put Tailscale Serve, Cloudflare Tunnel, or another HTTPS proxy in front and set `AXR_HTTPS_ORIGIN` plus a random `AXR_AUTH_PASSWORD` of at least 12 characters. Never expose port 3800 directly.
- **Feishu notifications need no remote port**: if installing Tailscale on the phone is inconvenient, use the standalone Feishu bot. The computer connects outbound to Feishu, so the phone never connects directly to the computer.
- **Completeness depends on upstream logs**: missing thinking, arguments, results, timestamps, or usage cannot be reconstructed. Cost is estimated from recognized tokens and built-in prices, not the actual bill.

## Configuration

### Remote phone access (Tailscale recommended)

```bash
AXR_HTTPS_ORIGIN=https://your-tailnet-host.ts.net \
AXR_AUTH_PASSWORD='a-random-password-at-least-12-chars' \
npm start
```

The proxy must forward to `http://127.0.0.1:3800`, preserve `Host`, and set `X-Forwarded-Proto: https`. Login uses an `HttpOnly` session cookie; state-changing requests also require same-origin CSRF protection. Configure Tailscale separately with `tailscale serve https / http://127.0.0.1:3800`.

### Feishu notifications

![Feishu settings showing recovery and chat links for synthetic sessions](screenshots/feishu-topics.png)

The setup command creates a new standalone Feishu app by QR code and never reads or overwrites another project's bot:

```bash
npm run feishu -- setup              # notifications only
npm run feishu -- setup --replies    # enable owner-only inbound messages and replies
npm run feishu -- test               # send a content-free test message
```

After restarting AgentXRay, follow the current session in Settings → Feishu notifications. Following a session creates a baseline and does not replay history. Notification text is redacted and length-limited. Every followed session gets a private session group, and all followed sessions are summarized in one cockpit group. The QR creator can continue a session with ordinary text or an @ mention in its session group. A direct bot DM is also accepted when there is exactly one reply-capable session. With multiple sessions, use `/sessions` and then `/send <binding> <prompt>` in a bot DM or the cockpit to target a specific session. Credentials and cursors live under `~/.agentxray/feishu/` and are not committed.

For Doubao Work and WorkBuddy, select a local main session in Feishu settings and choose notifications only. Run the self-check before enabling replies on that binding. The first scan never replays history. WorkBuddy also has an AgentXRay MCP connector for WorkBuddy-initiated status queries and supported session sends.

- Doubao Work uses `DOUBAO_DIR` or the current desktop profile with legacy support. Restart AgentXRay after a profile switch. Notifications require no CLI login. Replies require a separate official Doubao CLI login with access to the same conversation export. The default executable is `~/.local/share/agentxray/tools/doubao/node_modules/.bin/doubao`. Set `AGENTXRAY_DOUBAO_CLI` to override its absolute path. Sessions without a project path use a private empty working directory.
- Run `node scripts/install-workbuddy-mcp.js` to update `~/.workbuddy/mcp.json` while preserving other connectors. Review and trust `agentxray` in WorkBuddy under Connectors → Custom connectors. CodeBuddy CLI uses a separate file at `~/.codebuddy/.mcp.json`. The connector is named `agentxray` and exposes Feishu status, session discovery, binding, and explicit send tools. MCP is a WorkBuddy-to-AgentXRay tool channel. It cannot inject a Feishu message into the current WorkBuddy conversation by itself. Native host availability is still required before marking a WorkBuddy session reply-capable.

Before leaving the computer, open Settings → Feishu notifications and review the monitor heartbeat, Feishu listener, readable session logs and confirmed live agent count. On macOS, `Prevent idle sleep` can keep the service running while allowing the display to turn off for a bounded lease. Closing the lid or manually sleeping the computer still pauses local work. After wake, AgentXRay checks the gap, reconnects Feishu and refreshes `/queue`. Do not resend an uncertain command until its original session is checked.

When the computer must remain available during sleep, run both AgentXRay and the target agents on an always-on node and set `AXR_FEISHU_RUNTIME_MODE=always-on`. The status becomes sleep-safe only after the node heartbeat, Feishu listener and every bound session pass the current checks. Local mode reports that the service is unavailable while the computer sleeps. A sleeping local process cannot be treated as an always-on service.

When using the built-in deployment script, pass `--feishu-runtime-mode always-on` to write this setting into the target service configuration. Omitting the flag preserves the existing service environment.

DM `/adopt` to pick and confirm one of the ten most recently active sessions on a card. The card opens with a legend explaining the two group types, then lists one row per session in three columns: the sanitized session title and activity state, an `ordinary group` button, and a `topic group` button. Ordinary groups send every message to the session for high-frequency single-session work; topic groups isolate sessions by topic so one group can manage several sessions without crosstalk. Choices expire after five minutes, with ordinary groups as the default. The Settings binding control has the same choice. Codex and Claude Code bindings return a private group link; DSH desktop sessions also support manual follow-ups with the authenticated local `@agentxray/dsh-bridge` plugin running. Existing notification-only bindings require explicit opt-in. Use `/sessions` to open the binding management card, which lists the session title, last eight ID characters, platform and group type per row, and click `Unbind` on the target session. Send `/help` for the full command list. Existing apps need the `card.action.trigger` long-connection callback and `im:chat:create` permission. Publish changes if required. Mention the bot if only `im:message.group_at_msg:readonly` is granted. Use `/adopt text` if callbacks are unavailable.

New private group names and cockpit topics use the session list title followed by the platform. This title may come from the first user prompt. AgentXRay shortens titles, redacts common secrets and filters home paths. If the title is unavailable, the platform and last eight characters of the session ID identify the session. Existing groups keep their names.

Feishu's unread count does not indicate whether an instruction reached the agent. Check the latest inbound result in Feishu settings for agent acceptance. When a session is busy, AgentXRay sends one status card and updates that same card as the command is submitted, runs, replies, or fails. Use `/queue` to list all commands. Each queued instruction shows a redacted preview of up to 24 characters so you can tell which message is which, while the plain text stays only in the encrypted payload.

The bot reacts to each follow-up with 👌 (`OK`) on the original message to acknowledge receipt. DMs and session groups show the redacted reply in a card with headings, lists, code blocks and tables (up to 1,500 characters). An explicit card content rejection falls back to text. Busy, failed and uncertain submissions still get a short explanation. Reactions require the app scope `im:message.reactions:write_only`. If a reaction fails, the request still goes through.

Each tracked session has one topic in the cockpit. Reply inside that topic to continue it. Use `/status` for a routing check without starting an agent. Unknown topics, conflicting selectors and ambiguous IDs cannot dispatch. To receive ordinary group messages, explicitly run `npm run feishu -- permissions --group-messages`. This grants the app access to messages in every group it joins. The bridge accepts commands only from the owner in bound chats or private messages. For mentions alone, run

```bash
npm run feishu -- permissions
```
The cockpit shows the result status, a redacted preview of up to 160 characters and a session group link. Use `/sessions` in a DM or the cockpit to list issues first and then recent activity. Each page shows up to eight sessions. Send `/sessions 2` for the second page. Actions expire after five minutes.

For real-time alerts subscribe to `im.chat.disbanded_v1` and `im.chat.member.bot.deleted_v1` with the required app permissions. Without subscriptions, some failures only surface on delivery. The bot attempts a private alert to the owner. In Settings or `/sessions`, confirm rebuilding a disbanded group. For lost access, restore the bot or posting permission and verify the original group. Recovery posts a group notice. Check the original session for missed results. Healthy groups continue receiving updates.

After unbinding, both the session group and its cockpit topic receive an unbind notice stating that rebinding within 7 days reuses the original group. The groups remain available but no longer accept continuation commands. Detached bindings are archived for 7 days; rebinding the same session within that window reuses the original group and cockpit topic, and falls back to creating a new group if the old one was deleted. You can also send `/unbind <platform>:<full session ID>`, though the `/sessions` card is the recommended flow. Typing management commands such as `/adopt`, `/unbind`, `/sessions` or `/check` inside a bound session group returns directional guidance to use a bot DM or the cockpit instead of dispatching the text to the agent.

Claude Code continuation uses an AgentXRay-owned inbox hook and local Unix socket registry. A running session with a registered socket receives prompts directly, while an exited session falls back to `claude -p --resume`. Older Claude Code processes or sessions that have not restarted since the hook was installed may not expose an inbox socket and need a restart for live continuation.


This opens a Feishu web login QR code for the developer console, preserves the current online visibility scope, adds AgentXRay's tenant scopes and long-connection event/callback settings, reuses an existing draft or creates a new version, and submits only after the approval flow is verified as auto-approved. A version requiring a human admin is reported and never bypassed. The web session is stored separately at `~/.agentxray/feishu/web-session.json`; no other project's session cookies are imported. These console endpoints are internal and may change; the command reports safe manual fallback steps on failure.

The standard platform directories usually need no configuration. Override them in Settings or with environment variables:

```bash
OPENCLAW_DIR=/custom/openclaw CODEX_DIR=/custom/codex CLAUDE_CODE_DIR=/custom/claude-code CLAUDE_DESKTOP_DIR=/custom/claude-desktop HERMES_DIR=/custom/hermes OMP_DIR=/custom/omp DSH_DIR=/custom/dsh/sessions GEMINI_DIR=/custom/gemini CURSOR_DIR=/custom/cursor DOUBAO_DIR=/custom/doubao/.sessions WORKBUDDY_DIR=/custom/workbuddy TRAE_DIR=/custom/trae/sessions COPILOT_DIR=/custom/copilot/session-state npm start
```

Directories configured in the UI are stored in browser localStorage and need no restart. Session list and detail endpoints also accept `?dir=/absolute/path`.

## API & Integration

The web UI is built on a local HTTP API. Common entry points:

| Capability | Endpoint |
|---|---|
| Cross-platform search | `GET /api/search` |
| Session list / detail / paging | `GET /api/:platform/sessions`, `GET /api/:platform/sessions/:id` |
| Live follow | `GET /api/watch` (SSE) |
| Spawn relationships | `GET /api/spawn-map`, `GET /api/spawn-tree` |
| Tasks and triage | `GET /api/:platform/sessions/:id/tasks`, `GET /api/tasks/index` |
| On-demand analysis and Q&A | `GET /api/:platform/sessions/:id/intelligence` for cached results; `POST` to analyze, ask or clear |
| Context and composing | `GET /api/:platform/sessions/:id/context`, `GET|POST /api/sessions/:sessionId/compose` |
| Session lifecycle and memory | `POST /api/:platform/sessions/:id/archive`, `/restore`, `/memory-preview`, `/memory-archive`; `DELETE /api/:platform/sessions/:id` |
| Attention and interventions | `/api/attention`, `/api/attention/:id/handoff`, `/api/attention/:id/target`, `/api/attention/prompt/optimize`, `/api/attention/:id/interventions`, `/api/attention/interventions/:handoffId/send` |
| Work Items | `/api/work-items`, `/api/work-items/events`, `/api/work-items/:id/history`, `/advance`, `/api/work-items/:id/approvals/:handoffId/approve`, `/merge`, `/split` |
| Aggregate insights and tool audit | `GET /api/insights`, `GET /api/tools/audit` |
| Token usage | `GET /api/usage/daily` |
| Prompts and prompt library | `/api/prompts`, `/api/library` |
| LLM settings and evaluation | `GET|PUT /api/settings/llm`, `/api/evals` |
| Voice | `/api/settings/voice`, `/api/voice/voices`, `/api/voice/speak` |
| Backup | `POST /api/backup`, `GET /api/backup/status` |
| Export | `GET /api/:platform/sessions/:id/export?format=md\|html`, `GET /api/otlp/:platform/:sessionId` |
| Health check | `GET /health` |

The prompt library reads regular Markdown files only. Linked files are skipped. Installation returns HTTP 409 if a destination is linked, or if a rename would overwrite another command. Choose a different name or use a regular file and directory.

The server limits requests per IP address per minute. The prompt library allows 120 reads, 60 other writes or actions, and 6 Fabric imports in separate pools. Backup status allows 120 checks and manual backup allows 6 runs. On HTTP 429, wait for the number of seconds in `Retry-After` before retrying.

## Architecture

- **Data layer**: Express server + platform adapter registry; SQLite FTS5 search indexes, daily usage rollups, lifecycle metadata, Work Items, interventions, and a read-only task cache.
- **Frontend**: React + Vite; SSE follows appended records while list/detail reconciliation repairs dropped streams.
- **Analysis layer**: pure functions build Trace, context, task, and aggregate views; optional LLM backends are used only for semantic operations.
- **Attention** preserves the user's request and treats session state as reference only. Preview the target, resolve any questions and confirm the final text. AgentXRay creates a local intervention record and sends through the native Codex or Claude Code session transport.
- **Work Item decisions** use the OpenAI-compatible model configured for `sessionTasks` or the active profile. An explicit advance and subsequent watched turns send a bounded, redacted task summary and selected session excerpts to that model. No usable model stops advancement. The decision path never launches a CLI for inference.
- **Approval** stays in AgentXRay. Only ordinary low-risk steps with valid evidence can proceed automatically. Missing evidence, invalid output, conflicts and protected actions require review. Use the returned `approval_url` with the confirmed message, target, both snapshot versions and an idempotency key. A changed target blocks delivery. Check the session before retrying an unknown delivery. Set `AXR_TURN_WATCH=0` to disable follow-up automation.
- **Tests**: Node's built-in test runner with temporary `HOME` directories and synthetic fixtures; real sessions are not read during tests.

## Development

```bash
npm ci
npm test
npm run build:ui
```

Adding a platform usually means:

1. Implement list / find / parse / normalize in `lib/platforms/<name>.js`.
2. Register the adapter and capabilities in `lib/platforms/index.js`.

Search, watch, export, tasks, and aggregate views resolve platforms through the same registry, so each feature does not need another integration path.

## Documentation

- [Project instructions](AGENTS.md)
- [Roadmap](docs/ROADMAP.md)
- [Desktop pet shell](desktop/README.md)
- [Pet state design](docs/pet-state-prd.md)
- [Pet shell design](docs/pet-shell-design.md)

## License

[MIT](LICENSE)
