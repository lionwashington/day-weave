# KA CLI User Manual

> Use this guide for workflows and the [generated command reference](CLI_REFERENCE.md)
> for exact syntax. The reference and `ka help` use the same Commander definitions in
> `shared/cli/commands.ts`. Installed help reflects the installed version and host profile.

## Local authentication

For one Workshop per OS user, upgrade the CLI, active channel, KB (if present),
Workshop, cron and hooks together. Existing installations retain legacy TCP
until explicitly enrolled. Use the installation owner, not root:

1. Run `ka auth doctor` for a read-only data boundary, reader compatibility and
   credential check. Use `ka auth doctor --path /absolute/backup-directory`
   to include an external directory. Check each additional location separately.
   Issues use categories and 1-based workspace ordinals, not private paths.
   For `reader_versions`, redeploy the matching CLI and active component
   releases (including their shell entrypoints). For `socket_path`, shorten
   the state path; the byte limit includes the longest Codex socket name.
   `ka auth status` checks just the local key, not isolation or connectivity.
   Audit site-specific boot gates and scheduler dependencies separately. Replace
   anonymous TCP checks with the owner's authenticated status checks before
   enrollment. The installer does not rewrite host-maintained prerequisites.
   Preview `ka auth enable`; an incompatible or unsafe installation is refused.
2. Pause scheduled work and recovery, drain all clients and stop daemons via
   the existing service owner. From a separate terminal run
   `ka auth enable --drained --execute`. The flag attests you stopped readers;
   it does not stop them. Enrollment checks both historical KB `state_dir`
   and the runtime state directory for live PIDs, plus existing daemon locks.
   Repeat enrollment does not rotate a valid key.
3. Restore services and clients. Check `ka auth status` (configuration),
   `ka channel status --json` (look for `local_transport: ka-local-v1`),
   `ka kb status` if enabled, and actual tools. Update independent clients;
   old HTTP URLs are not valid in private mode.
4. Preview with `ka auth rotate`, then `ka auth rotate --execute` for atomic
   replacement. New requests require the new key; existing streams may finish.
   If compromised, drain and restart clients and daemons as well. For a missing
   or damaged key, inspect ownership first, drain again, preview `ka auth recover`
   and use `ka auth recover --drained --execute`. Never delete both marker directories.

See [upgrade and isolation checks (Chinese)](zh/local-instance-auth.md).
Private Channel and KB services bind per-installation Unix sockets. Their old
port numbers may coincide because they no longer bind TCP. Copyparty and any
other TCP listeners still require distinct addresses/ports. Only a read explicitly
rejected as an expired MCP session may be retried once after reinitialization;
never count on an automatic retry for sends. Private Claude notification
streams reconnect on their own after a daemon outage; this retries the
subscription, not previously sent messages. The installation key does not
authenticate a particular mate. Delegated shell approval also requires a verified
peer process descended from the uniquely named pane and the existing policy.
This covers local Channel and KB requests, not provider or Bot credentials.

## Usage

`ka` is the command-line entry point of Knowledge Assistant, used to:

- manage independent Claude Code (`cc`), `codex` and `antigravity` mates via Telegram, Lark or WhatsApp;
- run health diagnostics (`ka status` / `ka doctor`);
- manage declarative **cron** scheduled jobs (`ka cron`);
- trigger background knowledge-base distillation (`ka kb distill`).

Each mate has a separate process, channel and runtime binding. Workdirs may be shared;
files in them are shared too. Bind different Codex threads in a shared cwd rather
than relying on latest. In chat, `to main` selects locally; `to main: hello`
selects and sends. See [routing and self-chat privacy](#telegram-lark-and-whatsapp).

## Installation

Follow the [install guide](INSTALL.md). Put the **installed**
`~/.knowledge-assistant/shared/bin/ka` on PATH. Do not point a production
symlink at a checkout. Use `ka help` to verify the CLI.

Use `ka help GROUP [VERB]`, `ka GROUP help [VERB]` or append `-h` or
`--help` to a command. Help never runs a probe, task, deployment or
restart. Ask for the most specific topic, e.g. `ka kb distill status --help`.
`ka cron --help` shows only commands for this host's scheduler profile.
Unknown switches, ambiguous scopes and missing required values exit 2
before dispatch. Only use
`--dry-run` where listed. Never paste raw diagnostic output into public
reports: it may identify private workspaces, channels and schedules.

## Quick start

From a normal terminal on the host, using the installation account:

```bash
ka workshop --help        # also works before configuration
ka status
ka workshop attach        # join an existing session, never starts mates
```

Detach with **Ctrl-b**, then **d**. Do not stop the session to disconnect.
Managed v2 runs tmux on its own socket under `$KA_STATE_DIR/service-tmux`.
Plain tmux may show **no sessions**. Leave any other tmux first, then use
`ka workshop attach` (also works standalone). If there is still no session,
check `ka services status`, `ka services doctor`, `ka workshop startup-plan`
and `ka workshop check-defaults`. A paused or empty Workshop may have no
session. Do not change the global socket or start a second server.

### In-chat turn controls

These are **chat messages**, not host CLI commands. In Telegram owner DMs,
authorized Lark chats or WhatsApp (including Message Yourself), address one
Codex or Antigravity mate explicitly by name or number. A bare command uses
the last single target. For example:

| Message | Effect |
|---|---|
| `to main: /queue` | Show this chat's current task, elapsed time and waiting messages in execution order, with numbers, previews, attachment counts and wait times. |
| `to main: /queue 2` | Show the full text or caption of waiting message **2**. Does not resend files. |
| `to main: /stop` | Request cancellation of the current chat turn; leave later messages intact. |
| `to main: /interrupt Use the revised dates` | Request cancellation and place the correction first, ahead of waiting messages. |
| `to main: /clear` | Discard this chat's waiting messages, not the current turn. |
| `to main: /clear 2` | Discard only waiting message **2**, without interrupting the current turn. |
| `to main: /stopall` | Stop the current turn and clear this chat's waiters for **this mate**, not the Workshop. |

Use the number printed beside a waiter, **not its row position**. Existing
waiters keep their numbers. New messages get one more than the largest
number still waiting for this chat and mate, or 1 if none are waiting.
For example, clearing 2 from 1, 2, 3 leaves 1, 3; the next number is 4.
Clear 4 and its replacement gets 4 again. Priority corrections can appear
first with a larger number. The active turn does not reserve a number.

`/queue N` and `/clear N` refer to the **current** waiter with that number.
If absent, the response is “not found”. Since numbers can be reused, check
`/queue` before repeating an old `/clear N` or changing targets. `/stop`
and `/stopall` do not take numbers.

Previews show up to 100 characters, followed by `......` only when truncated.
Details preserve line breaks. Both are posted back into the originating chat,
so **other group members can read them**. No other chat's text is included.

Send controls as standalone text, not captions, multi-target messages or
broadcasts. They do not stop another chat, a local console turn, a peer
delegation or cron. `/interrupt` does not clear older queued instructions;
use `/stopall` then send the corrected request if those are wrong too.
Acknowledgement means **requested**, not guaranteed stopped. Wait for the
turn result or recheck `/queue`. Already performed actions are not rolled back.
For runtime and upgrade limits see [turn control](components/workshop-runtime-interface.md#channel-turn-control).

For a configured **standalone** installation with no running server, use
`ka channel start`, optionally `ka kb start`, then `ka workshop`.
For managed deployments [follow the native runbook](components/service-design.md).

**Common-scenario cheat sheet**:

| Scenario | Command |
|---|---|
| Start all default mates (split-pane, one screen) | `ka workshop` |
| Start all default mates (one window per mate) | `ka workshop --window` |
| Start a single already-declared mate | `ka workshop start <name>` |
| Register a mate in Workshop configuration and start it | `ka workshop spawn-mates <name> <workdir>` |
| Stop the whole workshop | `ka workshop stop` |
| Stop a single mate | `ka workshop stop <name>` |
| Restart a single stuck mate | `ka workshop restart <name>` |
| Restart the whole workshop | `ka workshop restart` (run outside the session) |
| Restart the channel daemon (drain active turns first) | `ka channel restart` |
| Check / edit the channel daemon | `ka channel status` / `ka channel config` |
| Check / restart the kb retrieval daemon | `ka kb status` / `ka kb restart` |
| Check health | `ka status` |
| Deep consistency diagnostics | `ka doctor` |

---

## `ka workshop` — workshop lifecycle

`ka workshop` is the sole entry point for managing the workshop panes. It reads `workshop.yaml`, warns
if the channel daemon is down (it does not start it — see `ka channel`), then launches each declared runtime in its own tmux pane (or window).

```
ka workshop [<verb>] [<name> [<workdir>]] [flags]
```

**Verbs**:

| Form | Semantics |
|---|---|
| `ka workshop help`, `-h`, `--help` | print usage without launching or stopping anything |
| `ka workshop attach` | attach to the exact configured session on the correct socket |
| `ka workshop startup-plan` | read the default selection as JSON |
| `ka workshop check-defaults` | check defaults without launching; use exit status, not a fixed count |
| `ka workshop restore-defaults` | restore missing defaults serially; respect managed pauses |
| `ka workshop runtime-status <name>` | inspect configured and active runtime and session |
| `ka workshop new-session <name> --dry-run` | preview [Codex thread rotation](components/workshop-session-switch.md) |
| `ka workshop update-check [--runtime <name>]` | cache stable runtime versions; no pane, install or restart |
| `ka workshop upgrade [--runtime <name>]` | preview [automatic runtime updates](components/workshop-updates.md); add `--execute` only after opt-in |
| `ka workshop switch-runtime <name> <codex or antigravity> --dry-run` | preview [a runtime switch](components/workshop-antigravity.md) |
| `ka workshop peek <name> [lines]` / `poke <name> <keys…>` | read private pane text / send recovery keystrokes deliberately |
| `ka workshop` (bare) | = `ka workshop start` (no name): start all `default=true` mates |
| `ka workshop start [<name>]` | no name → start all default mates; `<name>` → start a single **declared** mate (checks an existing pane without rebuilding it). Pure launcher, won't register a new mate |
| `ka workshop stop [<name>]` | no name → stop the whole workshop (kill the session); `<name>` → stop only that pane |
| `ka workshop status` | backwards-compatible alias for `ka status` |
| `ka workshop restart [<name>]` | no name → restart the **whole** workshop (stop all → start defaults; run from a plain terminal); `<name>` → restart a single mate's pane. ⚠️ See the warning below |
| `ka workshop spawn-mates <name> [<workdir>]` | with `<workdir>` → register and start; without → equivalent to `start <name>` |
| `ka workshop remove-mate <name>` (alias `remove`) | the inverse of spawn-mates: stop the agent's pane if running, then delete its entry from `workshop.yaml`. An optional `main: true` alias is removable; `--dry-run` previews; interactive `[y/N]` confirm unless `--yes` |

`ka workshop` does **not** manage the channel daemon — it only warns if the daemon is down (the panes don't depend on it to launch). Daemon lifecycle lives in [`ka channel`](#ka-channel--the-channel-daemon).

**Start flags** (not universal):

| Flag | Effect |
|---|---|
| `--dry-run` | only print the tmux / daemon commands that would run, don't actually create anything |
| `--all` | include optional mates with `default: false` |
| `--only NAME[,NAME...]` | start only the specified mates (comma-separated) |
| `--skip-daemon` | don't even check the daemon (workshop never starts/stops it; this just suppresses the down-warning) |
| `--pane` | **default**: arrange all mates as split-panes in **one window** (all on one screen) |
| `--window` | one independent window per mate (switch with `Ctrl-b 0/1/2/w`) |

Choose **one** scope: defaults, a named mate, `--all` or `--only`.
Only start accepts the last two. Restart and spawn-mates accept the layout,
`--skip-daemon` and `--dry-run` switches. Stop accepts `--dry-run`;
`--skip-daemon` is tolerated for runtime hand-offs. In managed mode a stop
pauses automatic recovery; start the same scope to resume it. Use
`--recover` on new-session or switch-runtime to reconcile an interrupted
transaction, never with `--dry-run`. Switch-runtime also accepts `--model ID`.

### Workspace instructions and reload

Run commands as the OS user who owns this installation. A file-management
view does not grant control of another user's tmux server. Do not point your
own KA_HOME at another installation. The installed CLI has no cross-user switch.

For different roles, set a separate `cwd` per mate in `workshop.yaml`.
Place reviewed instructions in each workspace's `AGENTS.md`. Optional
`IDENTITY.md`, `SOUL.md`, `USER.md` and `MEMORY.md` are private workspace
documents, not files installed by KA. Reference the ones a role should
consult explicitly, e.g. `../main/SOUL.md` for sibling workdirs, where permitted.
Keep review notes, credentials and unapproved history out of all mate workdirs.
Roles under the same OS user are **not** a security boundary. Sharing KB
retrieval does not enroll every role in `kb.capture.mates`.

After an instruction change, wait for an idle mate, then check one at a time:

```bash
ka workshop runtime-status study
ka workshop restart study --dry-run
ka workshop restart study
ka workshop runtime-status study
ka workshop check-defaults
ka channel status
```

Compare runtime, cwd and saved thread locally. A never-used, empty Codex
thread may be recreated with a different ID. A saved conversation should
resume, not rotate. Test a harmless role question separately: registration
does not prove the model followed instructions. No Channel or KB restart is
needed for workspace text alone.

### Codex session selection and fresh startup

Each Codex mate gets a Workshop-owned App Server (private Unix socket when
local authentication is enabled, otherwise loopback). With no explicit
thread ID, Workshop resumes the newest session whose recorded cwd exactly matches
the mate cwd. A block `args:` list with separate `- resume` and `- <thread-id>` lines selects a specific same-cwd thread;
legacy `resume --last` and `resume latest` forms select the latest match.
Use block syntax (the Workshop reader does not parse inline arrays).
Replace the placeholder locally; never publish a real session identifier:

```yaml
session: workshop
runtime: codex
mates:
  - name: reviewer
    cwd: ~/workspace/demo
    args:
      - resume
      - <thread-id>
```

A binding created by [new-session](components/workshop-session-switch.md)
takes precedence over the startup fallback.

If that cwd has no prior Codex session, startup does not fail and does not create a
hidden Channel-only conversation. Workshop starts the TUI normally, adopts the
thread created by the TUI, registers it with Channel, and upgrades the same live
registration after its rollout becomes resumable. This transition is what enables
Telegram/Lark text deltas for a brand-new session. Restarting Channel does not
require restarting the Codex pane; the registration loop converges again.

For saved threads that a cold App Server reports as not loaded, Workshop tries
to resume the exact saved ID and validates its cwd. It does not treat that
response as evidence that the session is missing.

Codex startup reports success only after stable TUI readiness, including when
checking an already-existing pane. Pane exit or readiness timeout returns a
nonzero exit status, even if tmux initially accepted the launch. The default
timeout is 60 seconds; override it with `KA_WORKSHOP_START_TIMEOUT=<seconds>`.
`--dry-run` does not wait. Neither KB nor an online Channel daemon is required
for the Codex TUI to start.

Start/restart also checks the local App Server protocol and version. Installation
failures, a non-listening child, fallback shells and failed RPC probes return
nonzero. Ordinary `start` checks never confirm upgrade dialogs or restart an
existing pane. During an explicit `workshop restart`, a newly launched Codex
pane's recognized update menu selects **Update now** once (moving from a known
Skip option if needed, then checking the highlighted choice before Enter).
It waits for installer success and a verified newer executable,
then stops the verified mate process group and respawns the same pane with its
original command/cwd/arguments. Both TUI and App Server must pass readiness on
the new version. An installer error/timeout, unrecognized menu, unchanged
version, or repeated update prompt fails without a retry loop. Installer timeout
defaults to 300 seconds (`KA_CODEX_UPGRADE_TIMEOUT`); it never kills an unfinished
installer. No installation command is taken from pane text, no other running
mates are restarted, and Claude does not use this flow. Model authentication and
external-network availability require an actual turn; they are not established
by this startup check.

A passive release-notice banner is not an upgrade confirmation dialog: it does
not trigger keystrokes or block an otherwise usable composer.
After an upgrade timeout, inspect the installer before repeating `restart`;
an explicit restart stops that mate's process group, including its installer.

For unattended Workshop hosts, use the [two independent cron jobs](components/workshop-updates.md)
for Codex and Antigravity. Deploy the matching Channel daemon before opting in
each runtime. Only Workshop Codex launches suppress startup checks. The worker
defers busy mates, installs once per binary, verifies the original binding and
restores pane input after Channel accepts the queue, without waiting for model
completion. Neither a KA install nor a version check enables this feature.

Channel registration and the final ownership check share a 10-second
budget. Only these reads can be retried, never the queue release itself.
If final verification reports `"retry_scheduled":true`, let the next matching
`ka workshop upgrade --execute` recheck just that replacement. It does not
install or restart again. A preview cannot consume the retry. A successful
recheck returns `{"recovered":true}`; the following run resumes the rollout.
For other interrupted steps, inspect the failure first, then use
`ka workshop upgrade --recover --execute` to reconcile only that mate.
Manual intervention cancels any outstanding automatic recheck.

Hook-review modals cannot count as ready. The launcher's existing one-off hook
bypass is applied through exact invocation-local hook hashes, without changing
persisted trust or enabling disabled hooks. A bounded startup discovery process
exits before the real sidecar starts; no new resident supervisor is introduced.

### Examples

```bash
# bring up the whole workshop (split-pane, one screen)
ka workshop

# one window per mate
ka workshop --window

# temporarily register and start a new mate (written into workshop.yaml, default=false)
ka workshop spawn-mates dev2 ~/work/x

# stop a mate
ka workshop stop dev2

# restart a stuck mate
ka workshop restart demo-reviewer

# dry run: only print the commands, don't touch tmux
ka workshop --dry-run
```

### pane / window layout and isolation

Panes and windows are layouts, not security boundaries. Workshop sets each
mate's cwd and identifies existing panes by channel. The default is tiled
panes with channel labels; `--window` creates one window per mate.

### The dev-channels confirmation gate

When each new pane / window starts a CC, a dev-channels safety gate pops up (claude enforces it for `server:` channels,
with no bypass). The workshop **passes it automatically, condition-based** — it polls capture-pane and only sends Enter once it detects the gate's
text (not a timed blind send). In the rare case it doesn't auto-pass, attach and press Enter once manually.

### `ka workshop restart <name>` — ⚠️ loses runtime context

restart a single mate = stop that pane + re-start. **Restarting loses that agent runtime's in-memory context**
(`--resume` only restores the on-disk conversation history, not the in-memory working state).

> **If your channel merely dropped** (e.g. the CC went flat after a daemon restart and isn't receiving messages), **don't use
> restart** — in that CC's window, manually trigger one tool call to make it re-init, and you won't lose
> context (see `channels/telegram/ARCHITECTURE.md` A5). restart is only for when a CC is truly stuck / you need to change cwd /
> you need to clear state.

To restart the **whole** workshop use `ka workshop restart` (no name) — run it from a plain terminal, since stopping the session would otherwise kill the invoking pane.

---

## Managed service profile (opt-in)

See [service lifecycle and migration](components/service-design.md).
Linux uses systemd, macOS uses system LaunchDaemons. Do not add standalone
cron installation or keepalives to a managed host.

| Command | Effect |
|---|---|
| `ka services plan` | Preview the selected profile and definition changes as JSON |
| `ka services export NEW_DIRECTORY` | Write a reviewable definition set; do not activate |
| `ka services install` / `apply` / `uninstall` | Preview initial installation, reconciliation or removal. Append `--execute` **last**. Only an unchanged `apply` can run without host authorization. |
| `ka services status [ROLE]` | Check readiness, including Workshop defaults, or job registration |
| `ka services doctor [ROLE]` | Also verify integrity and detect drift; drift is checked globally |
| `ka services agent --help` | Optional [host-enrolled service agent](components/service-agent.md); limited Channel/KB grant, or systemd / launchd `all` for the pinned service and timer catalog and component releases |
| `ka services start\|stop\|restart [ROLE] [--execute]` | **Immediate**, not a preview. Optional `--execute` requests host administrator operation |

Choose a key shown by `status`, e.g. `workshop`, `channel`, `kb`, `serve`
or `mount`. No role selects **all** installed jobs. Drain active turns
before lifecycle changes. For legacy v1 only, use `render NEW_DIRECTORY`;
legacy controls require a role.

- `ready` or `ready (host probe + channel)`: verified now or from fresh
  matching host evidence plus live Channel. `scheduled` is registration,
  **not** proof of a successful run; inspect `ka cron history NAME`.
- On systemd, `doctor` reports `triggered-no-start` when the latest trigger
  since timer activation has no matching or newer service start after 60 s.
  Inspect the service dependencies and their journals. A manual `ka cron run`
  bypasses the timer and does not erase a missed trigger. Check delivery
  before retrying. `trigger-unverified` means the timestamps could not be
  checked. Neither result causes an automatic replay.
- `mates-degraded`: inspect `ka workshop check-defaults`. `starting`,
  `warming` and `unverified` are not ready. For `stale` or `degraded`
  check `ka channel status`. For `attachments-degraded` inspect storage.
- `apply required`: review `ka services plan` and `ka services apply`
  on the host; neither runs the deployment. Status/doctor exit nonzero
  for failed checks. Do not infer a successful repair from a preview.

## Resident daemons (standalone)

| Subsystem | Default loopback port | Configuration |
|---|---|---|
| Channel | Telegram 9877, Lark 9876 or WhatsApp 9875 | `channels.<kind>.port` |
| Optional KB | 7705 | `kb.retrieval.daemon.port` |

Standalone recovery requires a separately configured scheduler. Do not assume a
keepalive is installed. On a managed host, lifecycle verbs delegate to native
services. [KB opt-out](components/service-design.md#optional-knowledge-services)
persists across deployments; `ka kb status` then reports disabled rather than down.

## `ka channel` — the channel daemon

All channel-daemon operations live here (formerly `ka daemon`; before that the retired Workshop daemon flag).
`ka channel` acts on the **active** daemon — the kind comes from `config/config.yaml`
`channel_kind` (telegram | lark | whatsapp) and the port from that file's
`channels.<kind>.port`. There is no per-command kind override;
before changing kinds, drain work and stop the previous owner. Deploy the selected
adapter and review the managed plan (or start the new standalone Channel).
Rebind affected panes and test a real message.

| Verb | Effect |
|---|---|
| `ka channel start` | start the active daemon (idempotent) |
| `ka channel stop` | stop it |
| `ka channel restart` | restart the active daemon; verify registration and delivery afterwards |
| `ka channel status [--json]` | inbound, attachment readiness, registered mates and linked WhatsApp diagnostics; raw JSON on stdout only with `--json`, diagnostics on stderr |
| `ka channel login` | WhatsApp linked device only; stop Channel first and scan the QR in a private host terminal as the installation owner. Pairing does not start Channel. |
| `ka channel hook-report [--hours N \| --since "YYYY-MM-DD HH:MM"] [--log PATH]` | summarize local reply-safety activity |
| `ka channel config` | open `config/config.yaml` + `config/secrets.yaml` in `$EDITOR` (bot token / webhook in secrets, port in config); apply with `ka channel restart` |

```bash
ka channel status          # is the active daemon up?
ka channel config          # edit credentials/port, then:
ka channel restart         # after draining; then check readiness and delivery
```

> Use `ka channel restart` after deploying new daemon code (`./install.sh --only daemon`).
> Panes need not restart for a normal reconnect. Verify the result with `ka status`.
>
> **Do not run that restart from a workshop pane while it is answering a Channel
> message.** Re-adopt restores idle connections, but an in-flight Codex stream/final
> belongs to the old daemon process and will be cut off. Let the turn finish, then
> restart from a plain terminal.

> **`ka daemon` is gone** (renamed to `ka channel`, no alias) — "daemon" was too generic once a
> second daemon (`ka kb`) existed. **Top-level `ka start` / `ka stop` / `ka restart` / `ka spawn-mates`
> are also gone** — use the `ka workshop` verbs.

---

## `ka kb` — the kb retrieval daemon (+ index / distill)

`ka kb start|stop|restart|status` operate the shared dual-mode retrieval daemon,
backing `kb_search` over HTTP on port `7705`. `kb.retrieval.mode` selects
`fts5` (SQLite lexical, default) or `embedding` (LanceDB hybrid, opt-in); `kb_search` may override the mode per call.

`kb_read_topic` reads the current Markdown file on every call. Pass only
`topic`; a fresh read does not require a reindex or a new session. This
is independent of the turn snapshots used to track distillation progress.

| Verb | Effect |
|---|---|
| `ka kb start` | start the daemon (embedding warms the model; FTS5 does not) |
| `ka kb stop` | stop it |
| `ka kb restart` | stop + start |
| `ka kb status` | health check (`/api/status`: pid / ready / engine) |
| `ka kb capture status [--json]` | read-only policy key, legacy overlap, per-mate counts, last capture (UTC), freshness, pending and deferred work; no body text |
| `ka kb reindex [--full] [--mode embedding\|fts5\|all]` | rebuild the selected search index |
| `ka kb benchmark [fixture] [embedding\|fts5\|both]` | compare quality, latency, CPU and daemon RSS; defaults to both modes |
| `ka kb lint [--kb PATH] [--config PATH] [--json] [--fix]` | structural self-check; only `--fix` writes a catalog INDEX |

```bash
ka kb status               # is the kb retrieval daemon up & ready?
ka kb restart              # reload it (embedding mode may require warmup)
ka kb benchmark ./example-fixture.json both  # use a local, private fixture
```

Pass a private JSON or Markdown fixture as the first argument, or set
`KA_KB_EVAL_FIXTURE` and run `ka kb benchmark` without arguments.
An explicit path takes precedence. To select one mode, supply both positional
arguments: `ka kb benchmark "$KA_KB_EVAL_FIXTURE" fts5`. A lone `fts5` would be
interpreted as a filename. See [retrieval](components/kb-retrieval.md) and
[structural checks](components/kb-lint.md).

FTS5 does not warm an embedding model or run a startup vector reindex.
Deploy only retrieval with `./install.sh --only kb-mcp`. See
[retrieval](components/kb-retrieval.md) for refresh and fallback behavior.

## Telegram, Lark and WhatsApp

The active Channel handles owner messages and inter-mate routing. Tool
availability depends on the runtime and policy. See [Telegram](channels/telegram/README.md),
[Lark](channels/lark/README.md) and [WhatsApp](channels/whatsapp/SETUP.md) for routing and authorization.

In an authorized chat send `to main` without quotes, wait for the local
confirmation, then send a message or file. A selector alone does not start
a model turn. `to study hello`, `to study: hello` and `2 study：hello` select
and send. A leading apostrophe escapes routing. A multi-target message or
broadcast does not replace the last single selection.

**WhatsApp Message Yourself is not a private scratchpad once selected.**
Notes and uncaptioned files follow the last single mate across Channel restarts.
For Baileys, `ka channel status`, `ka status` and `ka doctor` show linked mode,
connection, pending and delivery failures. In self-chat compare `notify`,
`accepted`, dispatches and replies before and after a new test. Accepted
includes selectors and routing misses; an echo ignored is not a failed reply.
Keep raw JSON private. See [troubleshooting](channels/whatsapp/SETUP.md#if-connected-but-silent).

For [outbound originals and feedback](channels/outbound.md), `ka channel status`
shows transport receipt counters and last-turn timings when available. An
acknowledged preview does not imply successful text or file delivery.

## `ka status` — health summary

Read-only, no options. The header identifies the host profile. The summary
checks the configured Workshop session and adapter, tagged channels and the
actual default startup plan. It resolves the `main` alias, excludes optional
mates and lists intentionally paused managed defaults separately. An absent
session is still reported, even after a deliberate whole-Workshop stop.

- Channel: use the configured kind and port (Telegram 9877, Lark 9876 or WhatsApp 9875
  by default). HTTP reachability is separate from inbound polling / event
  health and attachment readiness. `starting` is not yet healthy.
- KB: use `kb.retrieval.daemon.port` (default 7705). `disabled by host profile`
  is intentional. Warming, failed warmup and unavailable retrieval are degraded.
  Idle client streams alone are not failures.
- Managed: includes business schedule status and native job readiness.
  Standalone: lists local scheduler records. Recent distill results and
  per-pane details are informational.

| Exit | Meaning | Next check |
|---|---|---|
| 0 | No failed health checks | Verify actual delivery after a change |
| 1 | Degraded | `ka channel status`, `ka kb status`, `ka cron status` or `ka workshop check-defaults` |
| 2 | Session missing or invalid arguments / Channel configuration | Inspect the error; on managed hosts start with `ka services status workshop`, not a second tmux server |

## `ka doctor` — deep consistency diagnostics

Read-only, no options. Checks the configured adapter (cc, codex or antigravity),
Channel and inbox, enabled KB, session, unique channel bindings, pane working
directories, live Channel coverage and default mates. It checks managed service
integrity and schedule drift or the standalone scheduler as applicable.
It checks the capture policy when KB is enabled and the registered mate for each
enabled `inject-prompt` job. Names must match running Workshop bindings exactly.
A conflicting older capture list is a warning. Duplicate, legacy-only and
unused routing keys produce migration hints, not a second policy. Inactive
prompts without a mate are reported separately, without checking for a live pane.
The final configuration and hook summaries are informational; hook arguments are not printed.

On hosts with the historical `state/require-published-main` marker, the
installer accepts a clean **local main** containing the last fetched
`origin/main`, even offline. Install the tested integration candidate,
activate only changed components, and verify production **before** pushing.
`ka doctor` compares the latest successful code install with the recorded
checkout's local main and a bounded, noninteractive live remote query.
It warns (exit 1) on a missing receipt, entrypoint mismatch, pending push,
unreachable remote or revision drift. An expected pending push alone is not
a failed smoke test. Push only the tested SHA; rerun the check afterwards.
The private `state/production-source.json` retains up to 30 scoped receipts
and selected entrypoint checksums. These identify the installation source,
not a complete inventory or proof that a running process reloaded.
Retain known-good artifacts and receipts for rollback. See
[release workflow](../CONTRIBUTING.md).

Exit 0 means all checks passed, 1 means warnings/errors, 2 means invalid
arguments or invalid Channel configuration. A reachable daemon can still
have stale inbound delivery. On managed hosts use `ka services doctor` for
details. On standalone hosts start each missing daemon with `ka channel start`
or `ka kb start`. Workshop alone never starts these daemons.
Doctor checks KB service readiness, not the contents of the knowledge base.
Run `ka kb lint` separately to check links, metadata and the distillation backlog.

---


## `ka cron` — declarative scheduled jobs

The private catalog is `~/.knowledge-assistant/config/cron.yaml`. Use
`ka cron help` for the commands available in this installation.

### Prompt routing (both profiles)

Each prompt job names **one** recipient. Use the exact Workshop registration
name (`main` for a mate bound by `main: true`; 1–64 characters from
`a-z`, `0-9`, `_` and `-`), not a pane number, directory,
runtime or transport. For example, an entry in the existing `jobs` list:

```yaml
  - name: daily-brief
    schedule: "daily 07:00"
    kind: inject-prompt
    mate: main
    command: "/daily-brief"
```

Workshop owns the binding, runtime and session. The runner resolves the live
route at execution time. Changing runtime does not require editing the job.
Telegram/Lark/WhatsApp settings stay in `channels.<kind>`. No KB installation or
[capture permission](components/kb-turn-capture.md) is needed to route a prompt.

Use `--mate` when creating a prompt or converting another job to one. An
offline or invalid explicit target never falls back to another mate. For
separate recipients create separate jobs. Check `ka cron list` (MATE) and
`ka doctor`; neither sends a test prompt.

#### Retiring old routing settings

1. Upgrade all runners first. A `(legacy)` entry has no job-level mate. Existing
   jobs of this kind still use the old `channels.inject` list (distinct names
   once each); a missing or invalid list fails closed. Review **all** entries,
   including disabled jobs. `target_pane` is ignored, never a routing fallback;
   managed updates remove this obsolete field when assigning a mate.
2. Assign one registered mate per prompt. For managed hosts preview
   `ka cron update JOB --mate NAME`, then repeat with `--execute` from the host
   terminal. On standalone hosts edit the private catalog. Set the recipient
   before re-enabling a prompt. Explicit assignment never grants KB consent.
3. Run `ka config migrate` to preview the [KB layout upgrade](components/config-routing-upgrade.md).
   It moves `knowledge_base_path` to `kb.path`, `distiller` to `kb.distill`
   and `retrieval` to `kb.retrieval`. The preview separates moved destinations
   (`fields`) from obsolete keys (`removed`). `ka doctor` flags the retired
   `memory.frozen_snapshot` boolean. Migration removes that key and its parent
   only if empty, retaining all other settings and historical logs. It never
   edits the catalog. A missing recipient blocks removal of an existing global list.
   If the entire KB section is absent, the old capture list moves to
   `kb.capture.mates`. Equivalent lists are safe; conflicting or malformed
   consent requires manual review. KB-disabled hosts need no KB installation.
4. Follow the [reader rollout](components/kb-turn-capture.md#retiring-the-old-capture-list).
   Drain work. Only after verifying the installed runners, hooks and resident
   readers, run `ka config migrate --readers-reloaded --execute` from the
   owning account. On managed v2, check `requires_host` in the preview. When
   true, use a host terminal outside Workshop and authenticate with `sudo -v`
   first. A retired snapshot flag or equivalent distill-only migration without
   service changes can run as the owner without sudo. The execution recomputes
   the decision under lock. Do **not** run ka as root. Only affected
   active Channel and KB jobs restart. Distill tuning needs no daemon restart.
   Standalone does not manage processes;
   legacy native v1 and ambiguous files require manual review.
5. Check that a second preview reports `changed: false`. Verify `ka doctor`,
   `ka cron status` and fresh authorized captures. A schedule is not evidence
   of delivery. Keep the [private rollback copy](components/config-routing-upgrade.md)
   outside Git. This command never sends a test message.

### Managed v2 (systemd / system LaunchDaemons)

`ka cron` manages business tasks; `ka services` owns registration, service
health and the separate probe/recover jobs. No second scheduler. Edits are
**previews** until repeated with `--execute`. If `requires_host` is true, use
a host terminal outside Workshop with the same account and administrator
approval. No-ops and description-only updates without timer changes need no
sudo. A command or recipient change still requires approval even if the native
timer is unchanged. Edits wait up to eight seconds for the deployment lock;
only acquisition is retried, never activation or delivery.
Manual `run` is **real**, not a preview.

```bash
# ka-profile: managed
ka cron list
ka cron status report
ka cron history report --limit 5
ka cron report
ka cron report --json
ka cron add --name report --schedule "daily 07:00" --command "echo demo" --disabled
ka cron update daily-brief --mate main
ka cron update report --schedule "daily 07:30"
ka cron update report --schedule "daily 07:30" --execute
ka cron disable report
ka cron enable report
ka cron remove report
```

These are independent examples. Add defaults to enabled `shell`; it also
accepts `--kind ka-cli|inject-prompt`, `--description` and repeated
`--env KEY=VALUE`. Only prompts accept `--mate NAME`; it is required for a new
prompt and when switching a non-prompt to a prompt.
Update changes supplied fields only, except switching away from a prompt
removes its recipient. Use single-line commands or a local wrapper script; do
not put credentials in CLI arguments. Removing a task preserves history.
For bulk changes review the catalog and use `ka services plan` and
`ka services apply` separately. Registration changes target one task;
command-only or mate-only changes do not restart its timer or any resident service.

`list` distinguishes registration from the last **scheduled** result.
Next plan is a local wall-time projection, not an OS delivery promise.
`status [NAME]` returns nonzero for scheduling drift, stopped enabled jobs
or a failed/incomplete latest scheduled run. Unknown means no recent
result, not success. History reads runner markers from the last MiB of
the private log (up to 100 entries), never job output. `ka cron run NAME`
executes an enabled job immediately; manual markers are separate from
scheduled results. Use `ka services doctor` for full native integrity checks.

`report` is a **current**, read-only morning snapshot, not a failure count
or a historical replay. It checks the latest due local slot of each configured
built-in (workspace backup, KB distillation, version check, rollout, previous
brief), KB capture when applicable, and service health. A new tick gets one
minute to start. While a scheduled run is active the preceding slot is assessed.
A verified manual catch-up in the same slot supersedes a failure, but does not
repair a stopped timer. A previous success never covers a missed slot.
The private runner log tail is bounded to 1 MiB per job; missing or incomplete
evidence is not success. Older manual runs without classified receipts may be
unverified. A stale capture can also mean an idle mate. Newly queued turns
within one batch are not by themselves an incident.

There is one scheduled job, `daily-brief`, with one target mate. Changing
its runtime does not create another timer. Both Codex and Antigravity use
the same workflow: attempt the authorized wellness refresh once in the
target workspace, read the local wake-date cache, validate all seven
sections, then append the one-line status outside the model. Missing
access or failed checks must be stated; an acknowledgement alone fails.
The runner does not retry the report or post a second status message.
JSON callers should inspect `ok` and `checks`: exit zero means the snapshot
was produced, not that every check passed. No job output is returned.
This check neither retries jobs nor sends an independent alert if the brief
itself cannot be delivered.

### Standalone only (crontab / LaunchAgents)

```
ka cron <subcommand> [args]
```

| Subcommand | Effect |
|---|---|
| `list` | list all jobs (schedule / kind / mate / last-run / status) |
| `add --name N --schedule S --command C [--kind K] [--mate NAME] [opts]` | add a job (also installs it unless `--disabled`); edit an existing prompt's recipient in the private catalog |
| `remove <name> [--purge-logs]` | delete from yaml + uninstall the OS unit; keep logs unless explicitly purged |
| `enable <name>` / `disable <name>` | mark enabled / disabled and install / uninstall (yaml kept) |
| `run <name>` | trigger once in the foreground immediately (for debugging) |
| `install [--dry-run] [--only NAME]` | sync yaml → OS units (idempotent, repairs drift) |
| `uninstall` | remove all ka cron units (yaml untouched) |
| `import` | import legacy plists; leave the daily brief plist in place if the catalog has no explicit recipient |
| `status` | a one-line summary used by `ka status` |

`add` also supports `--description D`, repeated `--env K=V` and
`--disabled` or `--enabled`. The default kind is `shell`.

```bash
# ka-profile: standalone
ka cron list
ka cron add --name example --schedule "daily 03:00" --kind shell --command "echo demo" --disabled
ka cron list
```

For managed deployment see [service design](components/service-design.md).

---

## `ka kb distill` — background knowledge-base distillation

Runs the configured distill worker (Claude Code or Codex) in the background.
No foreground mode is implied. [Turn mode](components/kb-turn-capture.md)
processes eligible captures across runtime and session changes. It does not
select a newest transcript. `ka kb capture status` inspects the queue;
`ka kb distill status` inspects the worker; `ka kb status` inspects retrieval.
An empty verified batch does not prove that any recent conversation was captured.

```
ka kb distill [--background] [--jsonl <abs path>] [--session-id <uuid>] [--dry-run]
```

| Flag | Effect |
|---|---|
| `--jsonl <path>` | explicit absolute transcript path; overrides automatic selection |
| `--session-id <uuid>` | requires `--jsonl`; specify the exact native ID for Codex recovery |
| `--dry-run` | print the plan but don't actually spawn |

**Snapshot protection**: a worker fixes its selected turns once, then checks each
acknowledgement. New arrivals and excess work remain for the next run.
Only legacy Claude uses a JSONL byte offset and UUID; explicit Codex recovery
selects matching legacy raw snapshots within the file size, not a full rescan.
`--dry-run` does not create jobs. Use `ka doctor` for capture freshness hints.

The worker state is written to `~/.knowledge-assistant/state/distill-current.json`, and each run also leaves a
`distill-<timestamp>.log`. Use `ka kb distill status [--json]` to view the status of the last / current background distillation.
If a worker is already running, it refuses to start another.

---

## Environment variables

| Variable | Default | Effect |
|---|---|---|
| `OPS_CONFIG` | `~/.knowledge-assistant/config/workshop.yaml` | override the workshop config path |
| `KA_HOME` | `~/.knowledge-assistant` | installed root; channel kind and port come from `config/config.yaml` |
| `TMUX_BIN` | `$(command -v tmux)` | specify the tmux binary (when multiple versions coexist) |
| `NO_COLOR` | unset | set to non-empty to disable ANSI colors |
| `KA_KB_EVAL_FIXTURE` | unset | private input path when `ka kb benchmark` has no positional arguments |
| `DRY_RUN` | `0` | `1` selects preview for Workshop actions supporting `--dry-run`: start (including bare Workshop), stop, restart, spawn-mates, remove-mate, new-session and switch-runtime |

Prefer the explicit `--dry-run` flag shown in each command's help.
`DRY_RUN=1` is not a global safety switch: it does not make `poke`,
`restore-defaults`, Channel, KB, Cron or service operations previews.
Do not combine it with `--recover`.

---

## workshop.yaml

`workshop.yaml` declares the session name and a single `mates:` list holding
equivalent agents. A `main` channel alias is optional:

```yaml
session: workshop
runtime: cc                # top-level default; can be omitted. cc, codex and antigravity are implemented
mates:
  - name: project-one
    cwd: ~/workspace/project-one
    # main: true           # optional: bind this agent to channel "main"
    # runtime: codex       # each entry can override individually with cc, codex or antigravity
  - name: demo-reviewer
    cwd: ~/workspace/knowledge-assistant
    description: Development and maintenance of the knowledge-assistant project
  - name: story-maker
    cwd: ~/temp/books
    description: Novel writing (on demand)
    default: false         # not started by default; needs --all or --only / start <name>
```

**entry fields**:

| Field | Required | Default | Description |
|---|---|---|---|
| `name` | ✔ | — | agent name (unique; English / underscore / hyphen); also the channel after sanitization |
| `cwd` | ✔ | — | startup directory (`~` is expanded) |
| `runtime` | – | Workshop default | per-mate runtime adapter |
| `model` / `models` | – | matching runtime default | single configured model or per-runtime mapping; see [template](../config/workshop.example.yaml) |
| `args` | – | `[]` | extra CLI args passed verbatim to the agent |
| `description` | – | `""` | one-line role description |
| `main` | – | `false` | zero or one entry may set `true`; it changes only that entry's channel alias to `main` |
| `default` | – | `true` | when `false`, `ka workshop` skips it unless `--all` / `--only` / `start <name>` |

> Legacy `panes:` + `telegram: true` configs migrate with
> `workshop/ops/migrate-workshop-yaml.py` (folds `panes:` into `mates:`, rewrites
> `telegram: true` → `main: true`).

The repo only ships the template `config/workshop.example.yaml`; your personal layout goes in `~/.knowledge-assistant/config/workshop.yaml`
(naturally per-machine). `ka workshop spawn-mates <name> <workdir>` upserts a new mate into the
yaml (default=false) and then starts it; an already-running mate is not modified — to change its workdir, `stop` it first, then spawn.

---

For contributors: after changing the command tree, run `pnpm docs:cli` and
`pnpm test:cli`. Tests reject stale generated documentation and parse single-line
`ka` examples in shell code blocks in the README and under `docs/` without
executing them. Put `# ka-profile: managed` or `# ka-profile: standalone`
above Cron examples. Keep syntax diagrams in untyped blocks; review prose,
placeholders and expected effects separately.
