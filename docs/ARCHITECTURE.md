# Day Weave architecture

Use the [CLI manual](KA_CLI_USAGE.md) for commands and the
[deployment runbook](components/service-design.md) for host operations.

## §1 Layers and responsibilities

The workspace contains the user's files and rules. The toolkit coordinates
work; a runtime owns its native conversation and provider login. The host
supplies processes, filesystems, tmux and scheduling. Installing KA does not
grant provider access or migrate sessions.

| KA component | Owns | Does not own |
|---|---|---|
| `workshop/` | Mate selection, panes, runtime launch, model preferences and session bindings | Channel polling or workspace contents |
| `channels/` | Telegram, Lark or WhatsApp transport, registrations, routing, delivery and attachment intake | Which model to launch |
| `kb/` | Optional knowledge pipeline plus independent skills and domain tools | Scheduling or credential provisioning |
| `cron/` | Business job catalog and runner | An independent watchdog on managed hosts |
| `shared/` | CLI dispatch, diagnostics, native service plans and lifecycle | User data or provider subscriptions |

### §1.1 Inside the Agent: KB + PA

An optional personal workspace can hold identity, rules and Markdown memory.
Its files are portable; a provider's conversation context is not. Two mates
using one directory can change the same files. Coordinate writes explicitly.

## §2 Optional knowledge pipeline

Capture adapters are runtime-specific. [Hook isolation](HOOK_RUNTIME_ISOLATION.md)
keeps transcript formats and offsets separate. A distill worker writes to
the configured [Markdown store](components/kb-data-model.md). Retrieval
indexes are derived state, not the original knowledge. The [daemon](components/kb-retrieval.md)
serves FTS5 by default, optionally LanceDB hybrid search. Clients can use
`kb_search`, `kb_status`, `kb_read_topic` and `kb_list_topics` if registered.

The [no-KB profile](components/service-design.md#optional-knowledge-services)
omits retrieval and standard distillation without disabling Workshop,
Channel, unrelated skills or the scheduler. It is an explicit persisted
choice, not a fallback when retrieval fails. Custom clients, hooks and
schedules require review when converting an existing host.

## §3 Channel and Workshop

### §3.1 Communication

Only the selected adapter owns intake: [Telegram](channels/telegram/README.md),
[Lark](channels/lark/README.md) or [WhatsApp](channels/whatsapp/SETUP.md). The shared kernel routes to a registered
channel. A mate number is a routing shortcut, not a session ID. A peer
message and an owner reply are different operations. For Channel-owned Codex
turns the streaming/final bridge owns the reply; a tools-only MCP registration
must not create a second inbound consumer.

Check inbound health, runtime completion and outbound delivery separately.
A listening port is not proof of polling; a finished turn is not a receipt.
Drain active turns before a Channel restart: re-registration restores
connectivity, not an interrupted stream. See [batching](MULTI_ATTACHMENT_BATCHING.md)
and [optional private attachment storage](components/copyparty-inbox.md).
An attachment is not a public repository artifact.

### §3.2 Mate identity and sessions

`config/workshop.yaml` sets the session name, default runtime and optional
per-runtime models. Each mate can override the runtime and model. `default`
selects automatic startup; `main` is just an optional channel alias.
See the [template](../config/workshop.example.yaml) and [adapter contract](components/workshop-runtime-interface.md).

* **Claude Code** (`cc`, fallback when unset): CLI pane and MCP channel.
* **Codex**: TUI and a Workshop-owned App Server use the same thread. A saved
  binding takes precedence over directory discovery. For shared directories
  choose a distinct thread per mate; see [session rotation](components/workshop-session-switch.md).
* **[Antigravity](components/workshop-antigravity.md)**: official ACP process,
  native session, tool gateway and provider-specific authorization.
  The reserved `gemini` runtime name is not this adapter.

Switching runtime retains the workdir but uses separate native sessions.
Startup checks do not prove quota, authentication or delivery. For access
use `ka workshop attach` from a host terminal; managed v2 has its own tmux
socket. Use `ka workshop check-defaults` rather than counting panes.

## §4 Design and deployment

[Published main](../CONTRIBUTING.md) → [installer](INSTALL.md) → installed
artifacts under `KA_HOME` (default `~/.knowledge-assistant`). No nested
runtime directory. [Shared operations](components/shared-ops.md) describes
the paths. A source edit is not a deployment. Installing files does not in
itself register native services, reload an in-memory process or rotate a
session. Provider settings and discovery links belong to their host tools.

## §5 Design principles

1. Keep durable knowledge and operational state local by default.
2. Separate runtime, Channel and host responsibilities.
3. Reuse authorized subscriptions; verify availability and billing with the provider.
4. Keep workspace data, local credentials and public source separate.
5. Keep scheduling independent of any provider's cloud automation.

## §6 Capability inventory

| Capability | status | Path | Description |
|---|---|---|---|
| **kb core** | shipped | `kb/core/` + `kb/mcp-server/` + `kb/skills/kb.md` | capture / distill / store / retrieve + MCP + /kb skill (§2) |
| **workshop** | shipped | `workshop/ops/workshop.sh` + `workshop/ops/` + `config/workshop.example.yaml` | orchestrate independent runtime processes (§3.2) |
| **Channel** | shipped | `channels/{telegram,lark,whatsapp}/` (on `channels/core/`) | MCP-over-HTTP daemon, multi-channel routing + M6 self-healing (§3.1) |
| **distill scheduling** | shipped | `ka cron` + `kb/core/` | OS-level persistent scheduling (configured schedule) |
| **daily brief** | shipped | `kb/skills/daily-brief.md` | daily briefing (when configured in cron, delivered to a channel) |
| **shopping** | shipped | `kb/skills/taobao-native/` + `kb/skills/jd.md` | Taobao / JD.com shopping skills |
| **mail** | shipped | `kb/skills/mail.md` | send/receive email (gogcli backend), archive → KB |
| **calendar** | shipped | `kb/skills/calendar.md` | Google Calendar scheduling skill (gogcli backend) |
| **SecureLink renewal** | shipped | `kb/skills/securelink-renewal/` | renew the Windows-host SecureLink client from WSL with ephemeral, non-persisted TOTP handling |
| **market-data** | shipped | `kb/tools/market-mcp/` | quotes MCP (stock / crypto) |
| **hkprop** | shipped | `kb/tools/hkprop-mcp/` | Hong Kong property MCP (28Hse + Centanet) |
| **ibkr** | shipped | `kb/tools/ibkr-mcp/` | IBKR position / quote query MCP |
| **nutrition** | shipped (experimental) | `kb/tools/mcp-opennutrition/` | OpenNutrition nutrition-database MCP |
| **running and wellness** | optional | `kb/skills/coros-health/` | private local cache and offline analysis |
| **kitchen planning** | optional | `kb/skills/kitchen-planner/` | nutrition and inventory |
| **planning** | optional | [todo plan](components/todo-planning.md) | read-only execution plan |

## §7 Configuration and data

### 7.1 The Agent itself (inside your workspace)

| Path | Content |
|---|---|
| `<your-workspace>/AGENTS.md` | Workspace instructions; list the private context files a role should read |
| `<your-workspace>/SOUL.md` / `USER.md` / `IDENTITY.md` / `MEMORY.md` | Optional private identity and context; separate from KB capture settings |
| `<your-workspace>/memory/INDEX.md` / `topics/*.md` / `conversations/*.md` | the KB body |

The **private workspace** can version work products, personal data and reviewed,
redacted settings; it is not a credential vault. Do not mirror live configuration
trees, pairing/session stores, device keys or provider login profiles into it.
Use protected local credential storage, or a separately encrypted recovery
backup. An ignore rule does not remove credentials already tracked in Git.

### 7.2 KA products (the knowledge-assistant repo, design side, distributable)

| Path | Content |
|---|---|
| `kb/core/` | distiller / config / tokenizer / core CLI |
| `kb/mcp-server/` + `kb/tools/{market-mcp,mcp-opennutrition,hkprop-mcp,ibkr-mcp}` | MCP servers |
| `kb/skills/` + `kb/skills/kb.md` | skill sources |
| `channels/core/` + `channels/{telegram,lark,whatsapp}/` | channel daemon kernel + platform adapters |
| `kb/adapter-cc/` | CC capture/compact hook source |
| `shared/bin/ka` → `shared/cli/dist/ka.mjs` → component `ops/` | Stable launcher → Commander grammar and dispatch → existing executors. See [shared ops](components/shared-ops.md) |
| `install.sh` | unified deployment entry point |
| `docs/` | this document + channels/telegram/ARCHITECTURE + KA_CLI_USAGE + INSTALL |

### 7.3 Host state

`$KA_HOME/config/` contains private settings. Protect secrets (0600).
Keep provider credentials, deployment receipts, locks, attachment originals,
transcripts and `state/` out of the public checkout. Avoid logging private paths
and identifiers in diagnostics.

## §8 Scheduling and service ownership

[Managed v2](components/service-design.md) uses systemd system units and
timers on Linux or system LaunchDaemons on macOS. Infrastructure, optional
services, default recovery and business triggers share a deployment plan.
[Business tasks](KA_CLI_USAGE.md#ka-cron--declarative-scheduled-jobs) still
come from `config/cron.yaml`. Scheduled is not executed: verify the runner
exit status and any downstream delivery separately.

Standalone hosts can instead use crontab or LaunchAgents. Never stack the
two profiles. Existing installations require an explicit
[migration](components/service-design.md#runbook-host-terminal-never-a-mate). See [acceptance](components/service-acceptance.md).
