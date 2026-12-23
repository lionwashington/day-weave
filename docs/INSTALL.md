# Knowledge Assistant Installation Guide

[中文版](zh/INSTALL.md)

**Sharing a host?** Install separately as each ordinary OS user. Before granting
shell access to a second user, upgrade **both** installations and follow
[local authentication](KA_CLI_USAGE.md#local-authentication). Updating files
does not activate it. Separate port numbers alone do not isolate users.

Set up automatic conversation capture, MCP tools, scheduled jobs, and the
Telegram workshop. See also [Ubuntu/Lark](INSTALL_UBUNTU.md) and [WhatsApp setup](channels/whatsapp/SETUP.md).

**Choose one service owner before starting anything.** For unattended Linux
(systemd) or macOS (system LaunchDaemons), use [managed v2](components/service-design.md).
Stage code and private configuration only, then follow that runbook instead of
standalone start, full `--switch` or `ka cron install`. For no local KB use
`./install.sh --without-kb --dry-run`, then omit only `--dry-run`. This persists
`config/kb-disabled`; it does not delete old data, subscriptions or running jobs.
Follow [conversion steps](components/service-design.md#optional-knowledge-services)
on existing hosts. Production releases must follow [CONTRIBUTING](../CONTRIBUTING.md).

## How install works (design ↔ runtime)

KA keeps a hard boundary between **design** (this repo) and **runtime**
(`~/.knowledge-assistant`, i.e. `KA_HOME`). You build in the repo, then
`./install.sh` copies/bundles the build products into the runtime tree. **The
runtime never depends on the repo** — once deployed, the running `ka`, MCP
servers, hooks, and daemon are self-contained copies, not symlinks back into your
checkout. `KA_HOME` *is* the by-part tree (no `runtime/` wrapper); your live
config + state sit alongside the code in the `config/` and `state/` buckets.

```
clone + build  ──►  ./install.sh  ──►  ~/.knowledge-assistant/   (= KA_HOME)
   (design)          (deploy)            shared/bin/ka, {shared,workshop,
                                         channels,cron,kb}/ops, kb/{core/dist,
                                         mcp,hooks,skills,venvs},
                                         channels/<kind>-daemon
                                         + config/ + state/ (your data)
```

## Prerequisites

- **Runtime**: install and authorize your choice of Claude Code, Codex or [Antigravity](components/workshop-antigravity.md).
- **Node.js** >= 22.5 — runs the `ka` CLI, Node MCP servers, hooks and Channel daemon.
- **pnpm** >= 9 — builds the TypeScript packages.
- **uv** — builds the Python MCP venvs (`hkprop`, `ibkr`). Only needed if you
  use those MCPs.
- **tmux** — the workshop lays out each CC mate in its own pane.

## Step 1: Clone and build

```bash
git clone <repo-url> knowledge-assistant
cd knowledge-assistant
pnpm install --frozen-lockfile
pnpm build
```

`pnpm build` produces the `dist/` outputs that `install.sh` bundles into the
runtime (core CLIs, MCP servers, CC hooks). For the OpenNutrition MCP (native
`better-sqlite3` + bundled dataset) the installer runs its own `npm ci && npm
run build` the first time, so the first deploy of that component is slower.

## Step 2: Deploy to runtime — `./install.sh`

```bash
./install.sh --dry-run     # preview: prints every action, changes nothing
./install.sh               # deploy all components into ~/.knowledge-assistant/ (KA_HOME)
```

Always run `--dry-run` first. A plain `./install.sh` only **deploys** copies
into the runtime tree — it does **not** touch the registrations of anything you
are currently running (your live `~/.claude.json` MCP entries, the running
daemon, cron plists, `~/.claude/settings.json` hooks, skill symlinks). Flipping
those over to the freshly deployed runtime is a separate, explicit `--switch`
step (see Step 6).

### What lands in the runtime

All paths below are relative to `KA_HOME` (`~/.knowledge-assistant`).

| Component | Runtime path | How it's built |
|-----------|--------------|----------------|
| `ka` CLI + ops scripts | `shared/bin/ka`, `shared/cli/dist/ka.mjs`, `{shared,workshop,channels,cron,kb}/ops/` | bundle TypeScript + Commander, copy launcher and backends |
| Node MCP: kb, market | `kb/mcp/kb/dist/{index,daemon}.mjs`, `kb/mcp/market/index.mjs` | esbuild `--bundle` single file |
| Node MCP: opennutrition | `kb/mcp/opennutrition/` | build + copy (native sqlite + dataset) |
| Python MCP: ibkr, hkprop | `kb/venvs/{ibkr,hkprop}/` | `uv build` wheel → install into venv |
| Channel daemons (telegram + lark + whatsapp) | `channels/{telegram,lark,whatsapp}-daemon/` | esbuild `--bundle` + scripts (no secrets) |
| CC hooks (capture/compact) | `kb/hooks/` | esbuild `--bundle` (folds in `@ka/core`) |
| core CLIs (used by `/kb`) | `kb/core/dist/` | plain copy (tsup self-contained ESM + runtime `package.json`) |
| skills (kb, daily-brief, …) | `kb/skills/<name>/SKILL.md` | plain copy; `--switch` links both Claude and Codex discovery roots |
| config templates + data dirs | `config/` (`*.example.*` templates) + `state/` + `raw/` + `pending-topics/` | seeded, never overwritten |

`--only daemon` bundles all platforms. Use `--only telegram-daemon`, `--only whatsapp-daemon` or
`--only lark-daemon` to deploy just one platform. `--switch` starts or restarts
only the selected target when it is also the active `channel_kind`. Passing an
explicit `--channel-kind` with any daemon target persists that selector in the
shared `config/config.yaml` without changing platform settings or secrets.

### Single-component deploys and other flags

```bash
./install.sh --only node-mcp        # redeploy just one component
./install.sh --only daemon --dry-run
```

| Flag | Effect |
|------|--------|
| `--dry-run` | Print every action; change nothing. |
| `--only <component>` | Deploy a single component. Valid: `ka`, `node-mcp`, `kb-mcp`, `python-mcp`, `daemon`, `telegram-daemon`, `lark-daemon`, `whatsapp-daemon`, `hooks`, `core-cli`, `skills`, `config`. |
| `--without-kb` | Persist the [no-KB host profile](components/service-design.md#optional-knowledge-services). Unmarked hosts retain existing behaviour. |
| `--skill <name>` | With `--only skills`, deploy and switch only the named skill; unrelated skills remain untouched. |
| `--switch` | After deploying, flip live registrations to the runtime (MCP, ka link, cron, hooks, daemon, skills). See Step 6. |
| `--cleanup-old` | After a verified switch, remove the old standalone daemon dir and `.pre-switch` backups (irreversible). |

Each `--switch` step writes a `.pre-switch-*` backup first; there is **no
`--rollback` flag** — to undo, restore those backups by hand (see Step 6).

`KA_HOME=/tmp/ka-itest ./install.sh --dry-run` runs an isolated test against a
temp root, never touching your real runtime.

Resource-bearing skills, including `securelink-renewal`, are deployed as complete
directories. Each skill is built in a clean sibling stage and swapped with a
scoped rollback trap; a later run reconciles stage/backup remnants from a hard
interruption before replacing the runtime. The supported install is:

```bash
./install.sh --only skills --skill securelink-renewal --switch --dry-run
./install.sh --only skills --skill securelink-renewal --switch
```

The repository and deployed skill directory contain code and documentation only.
Do not put screenshots, logs, account identifiers, TOTP values, or machine-local
credentials under `kb/skills/`. Persistent credentials belong only in
`$KA_HOME/config/secrets.yaml` with mode `0600`; `securelink-renewal` needs no
persistent secret and deliberately never writes a TOTP there. See
[`docs/skills/securelink-renewal.md`](skills/securelink-renewal.md) for its data
boundaries and verification procedure.

## Step 3: Put `ka` on your PATH

`./install.sh --only ka` builds and checks the CLI bundle from the checkout's
locked dependencies. The installed CLI needs Node.js 22.5+ but no checkout,
pnpm or CLI `node_modules`. If a scheduler cannot find Node on PATH the launcher
also checks the local `shared/cli/node` link recorded at install time. Existing
Python and shell backends still need their usual prerequisites.
For checkout-only testing run `pnpm build:cli` then `KA_HOME="$PWD" shared/bin/ka help`.

The deployed CLI is `~/.knowledge-assistant/shared/bin/ka`. Either add its
directory to PATH or symlink it:

```bash
# Option A: symlink into a dir already on PATH
ln -sf ~/.knowledge-assistant/shared/bin/ka ~/.local/bin/ka

# Option B: add to PATH (append to ~/.zshrc or ~/.bashrc)
export PATH="$HOME/.knowledge-assistant/shared/bin:$PATH"
```

(During a `--switch`, `install.sh` also manages the `~/.local/bin/ka` symlink
for you.) Verify:

```bash
ka help
```

## Step 4: Telegram-channel daemon

The daemon is an independent background process that bridges your Telegram DMs
with one or more agent-runtime sessions (Claude Code, Codex or Antigravity).
It holds the bot token at a single exit point — **agent processes never touch
the token**. (This replaces the retired
Claude Code Telegram *plugin*; do not use `/plugin install telegram` or
`/telegram:configure`.)

The deployed daemon code lives at `~/.knowledge-assistant/channels/telegram-daemon/`,
but it holds **no config or secrets of its own** — it reads them from the shared
`config/` bucket: the port (and polling tuning) from `config/config.yaml`
(`channels.telegram.port`, default `9877`) and the token + owner id from
`config/secrets.yaml` (`channels.telegram.{token,owner_chat_id}`). The installer
may seed `config.yaml` and persist its top-level `channel_kind`; it never writes
platform configuration values or `secrets.yaml`.

1. Create a bot via [@BotFather](https://t.me/BotFather) and note the token.

2. Find your numeric Telegram user id (e.g. DM [@userinfobot](https://t.me/userinfobot)).

3. Configure secrets. Add the `channels.telegram` block to
   `~/.knowledge-assistant/config/secrets.yaml` (create it from the template if it
   doesn't exist — see [Service credentials](#service-credentials-optional)),
   `chmod 600`:

```yaml
# ~/.knowledge-assistant/config/secrets.yaml
channels:
  telegram:
    token: "<your bot token>"               # from @BotFather
    owner_chat_id: "<your numeric telegram user id>"   # only this user may reach the daemon
```

   The port is non-secret and lives in `config/config.yaml` under
   `channels.telegram.port` (default `9877`); edit it there only to change the
   port. The daemon **fails closed** — an empty/missing token or owner id means it
   will not start (run `ka doctor` to surface a misconfiguration).

4. **Standalone only:** after configuring the active adapter, run
   `ka channel start` and `ka channel status`. Workshop does not start it.
   Keep credentials private (0600). Never share raw status dumps.

### Optional native services and attachment inbox (before starting Workshop)

For a unified host see [managed deployment v2](components/service-design.md).
Stage the code and private configuration, provision the inbox if selected,
then preview with `ka services plan`. Do **not** follow the standalone
start/cron steps below or use `--switch` to stage a new managed host.
The profile is opt-in; activation requires a separate, reviewed host action.
An upgrade of a legacy installation never retires existing owners automatically.

On existing hosts, follow the [migration runbook](components/service-design.md#runbook-host-terminal-never-a-mate) before activation.

For deployments using Copyparty follow the [standard provisioning, boot and
acceptance procedure](components/copyparty-inbox.md#standard-linux-deployment).
Use [the shipping defaults](../config/copyparty-inbox.example.json) on each
new host: 128 MiB/file, 4 GiB logical volume, 10,000 files, 1 GiB reserve,
30 days retention, loopback port 39231. For unmanaged Linux run `ka channel
start` before Workshop at boot. For native jobs check `ka services status`
on the host before starting Workshop; do not start a second supervisor.
Do not transfer the old machine's service credentials.

## Step 5: First launch — `ka workshop`

Check `ka workshop --help` and `ka workshop startup-plan`. For managed
hosts wait for default recovery and run `ka workshop check-defaults`.
For standalone hosts select **one** layout after starting Channel:

```bash
ka workshop                 # bring the workshop up (split-pane layout)
ka workshop --window        # one tmux window per CC instead of panes
ka workshop --dry-run       # preview the layout without launching
```

`ka workshop` starts every mate declared with `default: true` in
`~/.knowledge-assistant/config/workshop.yaml` (seeded from
`config/workshop.example.yaml` on first install — edit it to declare your
panes/cwds), each as an independent configured runtime (`cc`, `codex` or `antigravity`) in a tmux pane. Workdirs may be shared;
pin separate Codex threads when sharing a directory. Telegram, Lark and WhatsApp
share the same routing rules. Send `to <name>` to select a mate without a model
turn, or `to <name>: <message>` to select and send together. The next plain
message or file follows the last single selection, including after restart.
In WhatsApp Message Yourself this applies to personal notes too; see
[WhatsApp routing and privacy](channels/whatsapp/SETUP.md#shared-routing-all-whatsapp-transports).

For a Codex mate, Workshop owns a per-mate loopback App Server. It resumes the
latest exact-cwd session (or an explicitly configured same-cwd thread). If no
session exists, the TUI creates the canonical thread and Workshop adopts it;
Channel registration is promoted after the rollout becomes resumable so a fresh
session receives the same streaming behavior as a resumed one.

From a plain host terminal run `ka workshop attach`. Detach with **Ctrl-b d**.
Managed Workshop has a dedicated socket: plain tmux can report “no sessions”.

Useful verbs:

```bash
ka workshop start <name>           # start one declared mate
ka workshop stop  <name>           # stop one pane (no name = whole workshop)
ka workshop spawn-mates <name> <workdir>   # register a new mate + launch it
ka workshop restart                # restart the whole workshop (no name = all)
```

## Step 6 (optional): Switch live registrations to the runtime

On a fresh machine you can register the runtime directly. On a machine that's
already running an older deploy, `--switch` flips your live registrations over
to the newly deployed runtime, backing up each target first:

```bash
./install.sh --switch --dry-run    # preview the switch
./install.sh --switch              # rewire MCP / ka link / cron / hooks / daemon / skills
```

`--switch` rewires `~/.claude.json` MCP entries to `$KA_HOME/kb/mcp/*`, points the
`ka` symlink at `$KA_HOME/shared/bin/ka`, repoints cron plists and CC hook paths at
the runtime, migrates any legacy daemon `state.json` into
`$KA_HOME/channels/<kind>-daemon/` and restarts the active daemon, and symlinks
`~/.claude/skills/<name>/SKILL.md` at the runtime copies. (Daemon **secrets** are
not migrated automatically — populate `config/secrets.yaml channels.<kind>` first.)
Each step leaves a `.pre-switch-*` backup. There is **no `--rollback` command** —
if anything looks wrong, restore the backups by hand: copy each
`~/.claude.json.pre-switch-*` / `~/.claude/settings.json.pre-switch-*` /
`*.plist.pre-switch` back over the original, re-point the `~/.local/bin/ka`
symlink at its `.pre-switch-target`, and restart the old daemon. (Don't run
`--cleanup-old` until you're sure — it deletes these backups.)

After verifying the switch is healthy, optionally reclaim the old layout:

```bash
./install.sh --cleanup-old         # remove old daemon dir + .pre-switch backups (irreversible)
```

For both profiles, use `channels.<kind>` for transport, `kb.capture.mates`
for capture consent, and `mate` on each `inject-prompt` job in `cron.yaml`.
Set `kb.path`, `kb.distill` and `kb.retrieval` for storage, execution and search.
The `kb-distill` job alone sets the schedule. Migration leaves KB data and
the host's `kb-disabled` marker in place.
Preview upgrades with `ka config migrate`. The `removed` list reports the
obsolete `memory.frozen_snapshot` setting. Topic reads always use the current
Markdown file; there is no replacement setting. Check `requires_host` in
managed previews: only private cleanup without service changes can be applied
from Workshop. Host operations need an authorized terminal. Follow the
[reader and recipient checks](KA_CLI_USAGE.md#retiring-old-routing-settings) before applying.

## Step 7 (standalone only): Scheduled jobs — `ka cron install`

KA's cron jobs (e.g. `kb-distill`, `daily-brief`) are declared in
`~/.knowledge-assistant/config/cron.yaml` and materialized into OS-level
launchd/cron units. After editing the yaml (or to fix drift), sync them:

```bash
# ka-profile: standalone
ka cron install --dry-run     # preview the OS units that will be created
ka cron install               # idempotent sync: yaml → OS units
ka cron list                  # show jobs with schedule / last-run / status
```

Other subcommands: `ka cron add --name N --schedule S --kind K --command C`,
`ka cron disable <name>`, `ka cron run <name>` (foreground, for debugging),
`ka cron uninstall` (remove OS units, keep yaml), `ka cron import` (pull in
legacy `com.knowledge-assistant.ka.{kb-distill,daily-brief}` plists). See
the [cron CLI manual](KA_CLI_USAGE.md#ka-cron--declarative-scheduled-jobs).

## Step 8: Verify

```bash
ka help services # append --help to any command to inspect it without running
ka status        # profile, mates, inbound / attachments, optional KB, schedules
ka doctor        # deeper diagnostics + fix hints; exit 1 if issues found
ka channel status --json  # Telegram, Lark or WhatsApp; keep the full output private
```

`ka doctor` checks daemon health, channel uniqueness, pane cwds, mate liveness,
and cron consistency. Then, inside a Claude Code session:

```
/kb status       # knowledge base path, topic count, pending items
/kb topics       # list topics (empty on first install)
```

## Google Suite (Gmail + Calendar)

The `/mail` and `/calendar` skills use [gogcli](https://github.com/steipete/gogcli)
to access Google Workspace.

```bash
brew install gogcli
gogcli auth credentials set /path/to/client_secret.json   # Desktop-app client JSON from Google Cloud Console
gogcli auth add user@example.invalid                            # opens browser OAuth; repeat per account
gogcli auth list                                          # verify
```

For a headless Linux file-keyring backend, keep the password in a mode-600
environment file such as `~/.config/gogcli/keyring-env.zsh`. The Google skills
load that file only inside each `gogcli` command shell; do not export the
password globally into Workshop or cron.

If you get "missing client_id/client_secret", flatten the JSON — move the
contents of the `installed` key to the top level. Configure which accounts serve
mail vs calendar in `memory/topics/tools.md`.

| Command | Description |
|---------|-------------|
| `/mail` or `/mail check` | Check unread email across accounts |
| `/mail search <query>` | Search emails |
| `/mail send <to> <subject>` | Send email (confirms first) |
| `/calendar` / `/calendar week` | Today's / this week's events |
| `/calendar add <title> <time>` | Create event (confirms first) |

## Service credentials (optional)

Some MCPs need keys/credentials. They live in
`~/.knowledge-assistant/config/secrets.yaml` (gitignored — never commit):

```bash
(umask 077; cp -n config/secrets.example.yaml ~/.knowledge-assistant/config/secrets.yaml)
chmod 600 ~/.knowledge-assistant/config/secrets.yaml
```

Edit only required keys on the host. COROS wellness uses official OAuth. Never paste tokens into reports, logs or workspaces.

If a key is missing, the corresponding feature is skipped.

## MCP tools (registered by KA)

| MCP | Tools | Auth |
|-----|-------|------|
| knowledge-assistant | `kb_search`, `kb_read_topic`, `kb_list_topics`, `kb_status` | none |
| market-data | `crypto_price(s)`, `stock_quote(s)` (CoinGecko / Yahoo) | none |
| opennutrition | `search-food-by-name`, `get-food-by-id`, `get-foods`, `get-food-by-ean13` | none |
| hkprop | `search_listings`, `get_listing_detail`, `list_districts`, `agent_contact`, `commute_to_school` | none (Python venv) |
| ibkr | `portfolio_positions`, `portfolio_pnl`, `stock_quote(s)`, `historical_*` | IBKR Gateway |
| amap | weather / geocode / navigation / POI | `amap_api_key` |

Shopping (`/taobao-native` via the Taobao Desktop app, `/jd` via Playwright) and
entertainment (Douban) skills/MCPs are also available; see their skill files for
specifics.

## /kb commands and the data pipeline

| Command | Description |
|---------|-------------|
| `/kb distill` | Process pending captures for the configured sources |
| `/kb search <query>` | Search the knowledge base |
| `/kb topics` / `/kb read <topic>` | List / read topics |
| `/kb status` / `/kb config` | KB status / current config |
| `/kb pause` / `/kb resume` | Pause / resume capture (persists across sessions) |
| `/kb suggest-topic` / `/kb approve-topic <name>` | Review / approve suggested topics |

Triggers feeding the pipeline:

| Trigger | What it does |
|---------|--------------|
| `/kb distill` (manual) | Process a snapshot of the pending queue into daily notes and topics; attempt an incremental index refresh |
| `kb-distill` cron | Same as manual — runs on schedule if there's unprocessed content |
| Codex Stop / Antigravity turn completion | [Capture by mate, session and turn](components/kb-turn-capture.md); check `ka kb capture status` separately from retrieval |
| Claude Code hooks | Use the Claude-specific incremental reader, not the Workshop turn queue |

Distillation uses the configured model runtime. The knowledge base
is plain Markdown, Obsidian-compatible, git-friendly, and portable.

### Knowledge base layout

```
workspace_path/               # parent of kb.path
├── SOUL.md  USER.md  IDENTITY.md  AGENTS.md  MEMORY.md (optional workspace notes)

memory/ = kb.path/    # ~/knowledge-base/ by default
├── INDEX.md                  # auto-synced topic index
├── raw/                      # per-turn captures or legacy source records
├── conversations/            # daily summaries (distill output)
├── topics/                   # distilled knowledge with frontmatter
├── pending-topics/           # topic suggestions awaiting approval
└── .vectors/
    ├── lancedb/              # embedding-mode LanceDB index (auto-generated)
    └── fts5/kb.sqlite        # FTS5 lexical index (auto-generated)
```

See [workspace instructions and reload](KA_CLI_USAGE.md#workspace-instructions-and-reload)
for per-role files, shared KB access and session continuity.

## Custom config (optional)

Review the installed config. Only seed a missing file; configure private credentials separately:

```bash
cp -n config/config.example.yaml ~/.knowledge-assistant/config/config.yaml
```

| Setting | Default |
|---------|---------|
| `kb.path` | `~/knowledge-base/` |
| `workspace_path` | parent of `kb.path` |
| State directory | `~/.knowledge-assistant/state` |
| Secrets file | `~/.knowledge-assistant/config/secrets.yaml` |
| Distillation schedule | Separate `kb-distill` job; inspect with `ka cron status kb-distill` |
| Max search results / min score | 5 / 0.7 |

## Migrating to a new machine

1. Build the published release and stage it on the new host (Steps 1–3).
2. Restore reviewed settings and workspaces separately. Check ownership,
   paths, model/session bindings and KB profile. Use private credential
   provisioning and reauthorize clients as needed; never commit keyrings.
3. Before activating, drain the old deployment and disable duplicate polling
   and scheduling. Keep rollback material private.
4. Start **one** profile. Verify `ka status`, `ka doctor`, `ka workshop attach`,
   a real round trip and the next scheduled execution separately.

## Testing

```bash
pnpm test                                   # unit tests across all packages
cd kb/tools/hkprop-mcp && uv run pytest      # hkprop MCP tests
```
