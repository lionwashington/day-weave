# Day Weave

Day Weave (`ka`) runs independent Claude Code, Codex and Antigravity
mates in tmux. Route messages through Telegram, Lark or [WhatsApp](docs/channels/whatsapp/SETUP.md). Mates can work on
the same files without sharing a runtime session. The optional knowledge
base captures conversations and distills them into local Markdown.

## Using an existing installation

From a regular terminal on the host, as the service account:

```bash
ka workshop --help
ka status
ka workshop attach
```

Detach with **Ctrl-b**, then **d**. Managed hosts use a dedicated tmux
socket: an empty default tmux session list does not mean the mates stopped.
Use `ka services doctor` on a managed host; do not start a second server.

---

## What's in here

Development and production use one published baseline; see the
[branch and release workflow](CONTRIBUTING.md).

A pnpm + sh monorepo, organized by **four functional parts** (capability /
orchestration / communication / scheduling) plus shared / config / tests:

| Path | Part — what it does |
|---|---|
| `kb/core` | **Capability.** The knowledge pipeline: capture, distill, retrieval, knowledge-store, daily-log / topic splitters (CJK-aware) |
| `kb/mcp-server` | KB MCP server: `kb_search` / `kb_read_topic` / `kb_list_topics` / `kb_status` |
| `kb/skills` | Agent skills: `/kb`, daily-brief, mail, calendar, and more |
| `kb/tools/*` | Domain MCP servers: `hkprop-mcp` (HK rentals · 28Hse + Centanet), `ibkr-mcp` (IBKR P&L), `market-mcp` (equity/crypto quotes), `mcp-opennutrition` (food lookup) |
| `kb/adapter-cc` | Claude Code runtime adapter (capture hook, scheduler, install) |
| `kb/ops` | Background distill worker scripts |
| `channels/core` | **Communication.** Platform-independent MCP-over-HTTP daemon kernel (sessions, routing, dispatch, re-adopt self-heal) |
| `channels/telegram`, `channels/lark`, `channels/whatsapp` | Telegram / Lark / WhatsApp platform adapters; `channels/ops/daemon.sh` is the `ka channel` CLI |
| `workshop/ops` | **Orchestration.** `ka workshop` (tmux panes / runtime adapters) + start-pane / wait-ready / tmux & yaml helpers |
| `cron/ops` | **Scheduling.** `ka cron` business schedules; managed systemd/LaunchDaemon jobs or standalone crontab/LaunchAgents |
| `shared/cli`, `shared/bin/ka`, `shared/ops` | Commander command tree, stable launcher, diagnostics and native services |
| `config/`, `tests/` | Bundled config templates; the Docker test harness |

## How it fits together

- **[Capture → distill → KB](docs/components/kb-turn-capture.md).** Authorized
  Codex and Antigravity mates share a turn queue, not a session. Check
  `ka kb capture status` separately from retrieval. Conversations are distilled into
  the configured knowledge workspace as Obsidian-compatible Markdown (daily logs auto-split when
  they grow past a threshold; topics get hub + sub-topic files).
- **MCP servers** expose the KB and the domain tools to any MCP-capable agent.
- **Channel daemon** (`channel-core` + one adapter) routes Telegram, Lark or
  WhatsApp messages to registered mates. In chat, `to main` selects without a model
  turn; `to main: hello` selects and sends. With [WhatsApp Message Yourself](docs/channels/whatsapp/SETUP.md)
  subsequent notes and files also follow that selection. Use `ka channel status`
  to check the connection and counters.
- **`ka workshop`** brings up multiple agent sessions in separate tmux panes.
  Mates may share a workspace or just a KB. For different people use
  [separate OS installations](docs/KA_CLI_USAGE.md#local-authentication), not just different mate names.
- **Design / runtime separation.** This repo is pure design-time source. `install.sh`
  builds and copies the artifacts into `~/.knowledge-assistant/`; at runtime
  everything runs the deployed copy and never points back at the repo.

## Getting started

```bash
pnpm install
pnpm rebuild esbuild   # pnpm 10+ gates native build scripts; daemon/MCP bundling needs esbuild
pnpm build
```

- **Installation (Linux/macOS):** see [`docs/INSTALL.md`](docs/INSTALL.md)
- **Ubuntu / WSL2 with a Lark daemon:** see [`docs/INSTALL_UBUNTU.md`](docs/INSTALL_UBUNTU.md)
- **[中文安装指南](docs/zh/INSTALL.md)** · [Managed services](docs/components/service-design.md) · [Without KB](docs/components/service-design.md#optional-knowledge-services)
- **Architecture overview:** [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- **`ka` CLI:** [user manual](docs/KA_CLI_USAGE.md) · [generated syntax and options](docs/CLI_REFERENCE.md)

Configuration and secrets live in `~/.knowledge-assistant/config/` (e.g. `config.yaml`,
`secrets.yaml`) and are never committed — see `config/secrets.example.yaml` for the shape.

## Tests

```bash
pnpm test                                   # JS/TS packages
cd kb/tools/hkprop-mcp && uv run pytest      # Python MCP
```

## Status & scope

Workshop defaults to `cc` when no runtime is configured. Select `codex` or
[`antigravity`](docs/components/workshop-antigravity.md) globally or per mate.
A model must be available to the selected runtime. Keep personal workspaces,
credentials and operational logs outside this source repository.

## License

[Apache License 2.0](LICENSE).
