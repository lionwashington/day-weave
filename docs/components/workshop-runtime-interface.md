# Agent Runtime Adapter Interface

For unattended startup, use `ka workshop restore-defaults` after the channel
is ready. It uses the same configured order, channel aliases, runtime bindings
and default selection as `ka workshop start` with no arguments. It starts only
missing default mates, waiting for each before starting the next. A healthy
pane is left alone; an ambiguous or unhealthy existing mate is reported, not
restarted. An optional mate is neither started nor stopped.

`ka workshop startup-plan` prints only the session and selected mate
identities as JSON. `ka workshop check-defaults` checks those mates without
launching or messaging them. For Codex and Antigravity it verifies the matching
runtime registration and native session binding; only Codex requires a running
Codex TUI. This checks routing readiness, **not** a model turn. Boot supervisors
should call these commands instead of maintaining their own lists. Recovery
does not install runtime adapters; a missing mate still needs its configured
adapter to be available for launch.

Contract every runtime adapter (`workshop/ops/runtimes/<name>/`) must implement so
that the `ka` CLI can target it without any runtime-specific code in the top-level
commands.

> **Status**: implemented for **cc**, **codex**, and **antigravity**. The CC-specific logic lives behind sourced
> adapter files in `workshop/ops/runtimes/cc/` (`launch.sh`, `ready-signals.sh`,
> `send-prompt.sh`, `post-launch.sh`) plus `cc/bin/start-pane.sh`;
> `workshop/ops/runtimes/dispatch.sh` loads them. Codex uses a Workshop-owned App
> Server sidecar, selects the most recent thread whose cwd exactly matches the
> mate cwd, and connects both its TUI and Channel to that canonical thread;
> an `args:` block with `- resume` and `- <thread-id>` on separate lines is the validated override. If no matching session
> exists, the TUI creates a fresh canonical thread and Workshop adopts it instead
> of creating a separate Channel-only thread. [Antigravity](workshop-antigravity.md)
> runs the official `agy acp` CLI. `gemini` is a reserved **runtime name**, not
> an alias for Antigravity or a requirement to use a Gemini API key.

## Where ACP fits

Follow a message to a mate: Channel routes it by mate identity; the runtime
adapter delivers it to that mate's native session. Only the second step is
runtime-specific. For Antigravity the host speaks the
[Agent Client Protocol](https://agentclientprotocol.com/get-started/introduction)
over stdio; for Codex the TUI and Channel share the native App Server thread.
MCP is a different interface: the running agent uses it for tools such as
`kb_search` and `send_to_channel`. The latter delegates delivery back to Channel;
it does not establish an ACP connection between mates. Switching runtimes
preserves the workdir, not a portable chat transcript or a billing identity.

[AgentConnect](https://github.com/agentconnect-md/agentconnect) is another host
of ACP agents, not a protocol dependency for Workshop. Its
[capability probe interface](https://github.com/agentconnect-md/agentconnect/blob/2ab1bcca9a8b17876ee21c3519db9510d376be35/packages/daemon/src/acp/probe-client.ts)
is a useful reference for future adapters. Distinguish a feature advertised
at handshake, one verified by a real operation, and one that is unknown.
For example, its [Antigravity 1.5.14 compatibility note](https://github.com/agentconnect-md/agentconnect/blob/2ab1bcca9a8b17876ee21c3519db9510d376be35/packages/daemon/src/runtime-defs/antigravity-runtime.ts)
records HTTP MCP support despite a missing declaration. A missing flag alone
should not mark KB offline; neither should a live ACP process mark KB healthy.

## Channel turn control

The [chat commands](../KA_CLI_USAGE.md#in-chat-turn-controls) are parsed on
authenticated platform ingress before normal model dispatch. There is one
in-memory Channel FIFO per runtime target. Controls do not enter the model,
MCP fanout, capture stream or switch journal. A correction is a new ordinary
turn with the same owner provenance. It does not inject input into a tool.
Queue counts exclude not-yet-received platform messages and local pane input.

Waiting numbers are allocated on enqueue, per authenticated chat within a
live runtime target. Assign one more than the highest number still waiting,
starting at 1 when empty. Never renumber survivors or fill internal gaps.
Priority insertions mean the last row need not have the highest number.
The current delivery is not a waiter. Numbers can be reused, so they are
not durable message identifiers or idempotency keys for retries.
`/queue N` and `/clear N` select the same chat's waiting entry synchronously
before any network I/O. Only withdrawal releases its delivery reservation;
neither operation invokes native cancellation. Adapters mark generated
attachment placeholders so previews do not copy file names or storage metadata.
Numbers and previews have no separate persistent store. Replacing a target
or restarting Channel starts a new queue.

- Codex cancels using the bound thread and the ID from the accepted
  `turn/start` response. An early stop latches until binding or withdraws
  the entry before submission. A late completion cannot retarget a stop.
- Antigravity uses the existing generation-checked private host socket and
  an opaque per-submission ID. The host either removes that waiting submission
  behind a console turn or cancels that exact active turn via ACP. A stale
  generation or ID is rejected. There is no terminal keystroke fallback.
- Session switches and upgrades protect durable held work: while a handoff
  is draining, only `/stop` can address the active delivery. Other controls
  are rejected rather than saved for a future session. Pre-upgrade stale
  commands are marked expired instead of being replayed.

Roll out matching Channel and Workshop code. Reload idle Antigravity hosts
and restart the active Channel to enable all controls. No special model,
new service, credentials or permission changes are needed. Never retry a
cancel against an unverified successor after a timeout or disconnection.

## Naming convention

Functions live in `workshop/ops/runtimes/<runtime>/<topic>.sh` and are named
`runtime::<verb>`. The dispatcher (`workshop/ops/runtimes/dispatch.sh`) chooses the
runtime from `workshop.yaml`'s `runtime:` field (top-level default, per-pane or
per-mate override) and `source`s the matching files before calling.

```
workshop/ops/runtimes/
├── dispatch.sh                      (the adapter loader)
├── cc/                              (the implemented CC adapter)
│   ├── launch.sh · ready-signals.sh · send-prompt.sh · post-launch.sh
│   ├── bin/start-pane.sh
│   └── (doc: docs/components/workshop-runtime-cc.md)
├── codex/                           (TUI and native App Server)
└── antigravity/                     (pane host and official ACP CLI)
```

## Required functions

### `runtime::ready_match <captured_text>`
Given the text captured from `tmux capture-pane -p -J`, return exit 0 if the
text indicates the runtime's TUI has finished booting and is accepting input,
exit 1 otherwise. No I/O — pure predicate. Must be fast.

**CC**: `workshop/ops/runtimes/cc/ready-signals.sh` (used by `workshop/ops/wait-ready.sh`) — matches `❯` /
`│ >` / bottom status-line hints.

### `runtime::inject_prompt <tmux_target> <text>`
Paste `text` into the runtime's input area at `tmux_target` and submit it.
Must handle runtime-specific quirks (CC needs `send-keys -l` + 0.5s sleep +
`C-m`, because `send-keys Enter` is eaten by the TUI under some locales).

**CC**: `workshop/ops/runtimes/cc/send-prompt.sh`.

### `runtime::launch_binary`
Echo the runtime's executable name (CC: `claude`). **CC**: `workshop/ops/runtimes/cc/launch.sh`.

### `runtime::launch_pane_script`
Echo the path to the per-pane launch script (guarantees cwd, sets the channel
via `KA_CHANNEL`, resolves `--resume`). The top-level `start-pane.sh` is only a
dispatcher. **CC**: `workshop/ops/runtimes/cc/bin/start-pane.sh`.

The Codex implementation also owns the App Server sidecar lifecycle. While the
pane is alive it registers the socket with Channel's loopback API and retries
registration after Channel restarts. Pane exit unregisters the target and stops
the sidecar.

For an existing session, the selector resumes either the explicit validated
thread ID or the latest exact-cwd thread (`resume --last` and `resume latest` are
accepted compatibility aliases). For a fresh cwd, Workshop launches the TUI
without `resume` in the pane foreground, while a background registrar waits for
its `thread/started`/`thread/list` result and registers that ID immediately.
Foreground ownership is required for reliable terminal input initialization.
Because the rollout may not yet be resumable, the first registration carries
`allow_unpersisted_thread`; after persistence the registrar
reposts the same runtime identity without that flag. Channel promotes the existing
client with `thread/resume`, preserving the active WebSocket and enabling delta
notifications used by platform streaming.

Default selection queries App Server `thread/list` with the mate's exact cwd,
ordered by `recency_at` descending. The runtime `state/codex-app-servers/<mate>.thread`
file is output-only: it records the selected ID for consumers such as distillation,
but never pins the next startup. An old or missing record cannot override latest.
Keep each mate's persistent sessions in its own cwd. Creating and persisting a
new session in that cwd makes it eligible on the next startup without editing
Workshop configuration. Explicit `resume <id>` remains an intentional override;
lookup errors or cwd mismatches fail closed rather than silently switching sessions.
The TUI and Channel registrar use the same selected ID for each startup. Switching
threads inside an already-running TUI is not a live Channel rebind mechanism.

### Codex cold startup and launch confirmation

An App Server can return `thread not loaded: <id>` when the selector reads a
saved thread before resuming it. Only that exact `-32600` response permits the
selector to continue with `thread/resume` for the same ID. The resumed cwd must
still match. An unloaded thread is not a missing thread. Default selection uses
the latest exact-cwd thread and does not read a saved implicit owner.
Explicit missing IDs, transport failures, timeouts and workspace mismatches
remain errors.

The Codex `runtime::post_launch` hook waits for stable TUI readiness using
`wait-ready.sh` before `start` reports success. This also validates an existing
pane without restarting it. A missing/dead pane, failed creation, hook failure
or readiness timeout returns nonzero instead of `launched`. A retained dead
pane's ready-looking screen does not count as readiness. Set
`KA_WORKSHOP_START_TIMEOUT` to a positive integer to override the default
60-second timeout. `--dry-run` does not wait. Channel registration and KB
availability are not prerequisites for TUI readiness.

The wrapper records `starting`, `running`, or `exited` in the pane option
`@ka_codex_tui_state`. An exited TUI is not ready even if its App Server and
fallback shell remain alive. Upgrade confirmation dialogs and legacy wrapper
exit messages cannot satisfy readiness through residual prompt text. This adds
no daemon or background process; panes launched before this marker was added
remain compatible through the existing screen signals.
Hook review/trust/skip dialogs also defeat readiness even if an ordinary
composer or status remains visible behind them. They fail promptly with an
actionable `/hooks` diagnosis rather than waiting for a generic startup timeout.
They are never auto-confirmed through synthetic keystrokes.

Launch confirmation also performs a bounded WebSocket `initialize` handshake
with the selected App Server. A listening TCP socket or a live process alone
is not proof that it can respond to the Codex protocol. Each probe has a one-second
budget, including connection shutdown; it sends only `initialize`/`initialized`,
never creates/resumes a thread or starts a model turn. It does not inspect
credentials, depend on Channel/KB, or add a persistent process.

The wrapper resolves the installed executable once before launch, checks
`--version`, and uses that path for both App Server and TUI, even if the public
installation symlink changes during startup. It records the selected version
in its local startup log and `@ka_codex_version`. Failure to open a listener stops before thread lookup.
The pane option `@ka_codex_app_server_endpoint` identifies new instances;
already-running wrappers can supply their endpoint through the last 40 log
lines. Missing metadata fails explicitly instead of trusting a screen alone.

The returned server version must match the currently installed CLI. A mismatch
fails immediately and recommends restarting only that mate; transport failures
and temporarily unresponsive servers are retried within the readiness timeout.
The probe reports only bounded reason codes and versions, never raw RPC errors,
user-agent metadata, credential values or remote messages. Claude's adapter
does not run this Codex-specific probe or version check.

`ready` confirms the foreground TUI and local App Server/version, not a successful
model response. Model authorization, quota and external-network failures can
still occur on a subsequent turn and must be reported separately. The readiness
probe itself never upgrades, reauthorizes, confirms modals or restarts.

Workshop model settings are startup defaults. After a session-only change via
Codex `/model`, the next Telegram or Lark delivery (including a scheduled turn)
uses that thread's selection without a restart or re-registration. The Channel
does not select a model on thread creation, resume or delivery. In Channel
status, `observed_model` is the last model Codex returned on creation/resume;
it is not a live readout of the TUI's current selection.

### Restart-time Codex updates

Only an explicit `workshop restart` opts newly created panes into update
recovery. Ordinary `start`, existing-pane checks and Claude remain unchanged.
`wait-ready` returns 4 for an update menu (not readiness). The short-lived
`upgrade-on-restart.mjs` requires an exact versioned menu, three known choices,
and a stable highlighted choice across two observations. If Skip is selected,
it moves Up to the built-in **Update now** choice and verifies that rendered
selection before sending one Enter. It never executes the displayed installation
command, and requires both the success marker and installed version advancement.
It leaves the installer/pane untouched on error or timeout (default 300 seconds,
bounded by `KA_CODEX_UPGRADE_TIMEOUT`). Unknown UI requires manual review.

On success, the post-launch hook temporarily retains the pane, invokes the
existing verified `stop-runtime.py` process-group shutdown, and respawns that
exact pane's original command. This reloads both pinned TUI and App Server,
preserving cwd/model/thread-selection arguments without rewriting config.
The temporary pane retention override is restored, and readiness/version checks
run again. Only one respawn is allowed; a second update prompt is a failure.
If a previous mate in the same restart already updated the shared installation,
the remaining old pinned process reloads once without reinstalling. This does
not add a resident process or restart other live mates. Failed recovery never
reports launch success.

Passive release-notice banners are not modals: observing one sends no keys and
does not block a live composer. The real-binary E2E checks this distinction using
only a synthetic version cache in an isolated Codex home; it never runs the real
host installer. Installation/restart E2E instead uses synthetic executables.

Regression checks:

```sh
node --test tests/workshop-thread-selection.test.mjs tests/workshop-start.test.mjs tests/workshop-health.test.mjs
bash tests/cases/16-runtime-cc-contract.sh
bash tests/cases/17-runtime-codex-contract.sh
```

### Slow Codex registration and retries

The registrar's short HTTP timeout does not cancel the daemon's background
`thread/resume`. Runtime registration is therefore serialized **per mate** across
the whole connect/resume operation, including retries from disconnected callers.
After success, same-instance retries reuse the existing connection; changed
instances are replaced in request order. Different mates remain independent.
Failed operations release the queue. Unregister/stop invalidate queued requests
and close an in-flight client so a late resume cannot resurrect a stopped mate.

This avoids duplicate history loading; it does not accelerate a single Codex
resume or shrink a rollout after `/compact`. No extra process, production port,
or increased timeout is required. The isolated regression uses real HTTP and
JSON-RPC sockets with synthetic responses and a held resume, including a caller
disconnect followed by multiple retries:

```bash
node --experimental-strip-types --test tests/channel-core/codex-registration-race.test.ts
```

### Codex registrar terminal isolation

The background registrar must redirect **all three** standard descriptors before
starting its Node children: stdin from `/dev/null`, stdout and stderr to the
existing private App Server log. This applies to both resumed and fresh threads.
Node may restore a saved terminal mode through inherited stderr on exit, even
without reading stdin; that can overwrite the foreground TUI's raw keyboard mode.

The registrar fix itself adds no process or terminal-mode watchdog. The sidecar
also drops its controlling terminal before exec: redirecting stdio alone leaves
`/dev/tty` accessible. `exec-without-tty.py` uses `TIOCNOTTY` only in the background
non-session-leader child, then replaces itself with the selected Codex executable.
It refuses to detach a terminal session leader, which could signal the pane.
PID, process group and session remain unchanged; no Python supervisor stays
resident and existing verified group stopping still reaches every child. The
TUI's terminal/raw keyboard mode is untouched.

### Invocation-only hook trust for remote resume

Real Codex 0.163.0 testing still reproduces hook review on remote resume despite
the existing launcher `--dangerously-bypass-hook-trust` argument. To honor this
existing one-invocation bypass intent, `hook-trust-overrides.mjs` discovers exact
enabled untrusted/modified hook identities and current hashes with Codex's own
`hooks/list`. It uses the same pinned executable and configuration overrides as
the real sidecar/TUI. The resulting `hooks.state` overlay applies only to their
CLI invocation, never to a user's persisted configuration. Already-trusted,
managed and disabled hooks are not changed, and no disabled hook is enabled.
This retains the existing launcher assumption that its hook sources are vetted
outside Codex; it is not a general policy to trust arbitrary third-party hooks.
See the official [hook trust and one-off automation guidance](https://learn.chatgpt.com/docs/hooks).

Discovery is a short-lived, terminal-detached stdio App Server, not another
resident daemon. It sends only initialize/initialized/hooks-list requests: no
business thread, turn, model call or config-write request. Errors and a bounded
20-second timeout fail launch before allocating the real listener. Cleanup is
bounded and kills its own process group, including TERM-resistant descendants;
the caller's signal listeners are restored. No raw RPC/config/plugin error,
hook command or private hook identity is printed to the pane. Hashes are never
reimplemented locally. If a hook changes after discovery, the old hash cannot
approve it; any resulting review dialog prevents a successful launch report.

For Codex 0.154 remote resume, the launcher removes the historical
`--dangerously-bypass-approvals-and-sandbox` / `--yolo` arguments from the TUI
resume invocation only. Otherwise Codex rejects it with `Permission overrides
are not supported when resuming a remote task`. The resumed TUI inherits the
existing server/thread permissions. Fresh-thread startup, App Server arguments,
model arguments, hook trust and persisted configuration are unchanged. Other
explicit permission options are not silently rewritten.

Regression checks:

```sh
node --test tests/workshop-registrar-stdio.test.mjs tests/workshop-sidecar-tty.test.mjs tests/workshop-codex-hook-trust.test.mjs tests/workshop-codex-ready.test.mjs tests/workshop-stop.test.mjs
bash tests/cases/17-runtime-codex-contract.sh
# Opt-in Linux full-launcher test, real Codex 0.163.0+, isolated mock model:
pnpm test:workshop:e2e
```

The PTY regression first reproduces stale-mode restoration using real Node with
inherited stderr, then verifies both redirected launch branches. The manual test
uses temporary configuration and its own tmux socket, no production credentials
or Channel connection; it checks raw mode, arrow editing, Enter and cleanup.
The installed-runtime E2E also covers fresh sessions, resumed/repeated launches,
untrusted/trusted/modified hooks, real post-launch protocol readiness, execution
of a synthetic Stop hook, unchanged config/hook files and verified runtime stop.
All model traffic stays on loopback. HOME, CODEX_HOME, config/state directories
and tmux sockets are isolated; no production authentication is copied.
After an approved installation, the change applies on subsequent mate launches.
No Channel daemon restart is required; existing mates are unaffected until restart.

### Lifecycle boundaries

For a named Codex stop, Workshop checks the registered process owner and
process group, not just the pane. A missing pane is not proof that the
App Server exited. Restart must abort on stop failure. Keep thread bindings,
rollouts and workspace data intact. See `tests/workshop-stop.test.mjs`.

Workshop selection and Channel subscription/recovery use `thread/resume` with
`excludeTurns: true`. This omits the response history, not the model's context
or the saved rollout. Never retry a rejected resume by selecting a fresh thread.

Completion snapshots are a fallback, not a progress transport. Telegram, Lark
and WhatsApp use the same Codex adapter. After notification inactivity it checks
`thread/read` with `includeTurns: false`. An active thread normally needs only
status; recheck identity on reconnect, a console takeover or a minute of silence.
Search at most eight recent turn headers per lookup with `thread/turns/list`
(`notLoaded`, descending, one per page). Only a matching completed turn needs a
`full` page: the summary can omit generated images. Recheck the ID after paging,
retain just text and image references, and allow queued streaming notifications
to win. The existing original-file checks still apply.

Never fall back to reading all turns, replaying `turn/start` or delivering the
latest unrelated answer. An unsupported lookup on an idle thread or a single
oversized WebSocket response is reported without exposing provider input. The
transport size limit is unchanged. To exercise the limit with a disposable
Codex home, private socket and loopback model, run
`node --experimental-strip-types tests/manual/codex-history.mjs --large`
(omit `--large` for a small fixture without the oversized negative control).

### `runtime::post_launch <tmux_target> <name> [restart_upgrade]` (optional)

Run runtime-specific convergence after a pane is created. The CC adapter uses
this hook to confirm the development-channel gate after its marker appears.
The optional third argument is 1 only for a newly created pane in an explicit
restart; Codex may perform the bounded update recovery above. It is 0 for
existing panes/ordinary starts, and ignored by Claude. The internal restart
handoff is consumed before spawning tmux, so it cannot leak into future panes.

> **Startup convergence (gen2)**: the old team/plugin verbs were RETIRED together
> with the CC team mechanism — `spawn_mate_prompt_template`,
> `list_registered_mates`, `describe_registered_mates`, `settings_path`,
> `telegram_status`, `flock_patch_status`. Mates are now independent CC
> processes in their own tmux panes (`ka workshop`), not Agent-spawned team
> subagents; Telegram goes through the daemon (not the plugin); there is no
> flock guard.

## Conventions

- **No side effects in predicates** (`ready_match`, `telegram_status`). They
  must be callable from `ka status` without touching tmux state.
- **Fail soft for optional capabilities**: if a runtime does not implement a
  concept (e.g. Gemini has no plugin system, no `telegram_status`), its
  adapter returns "none" / "n/a" or exits 0 quietly — not an error.
- **bash 3.2 compatible**. Target shell is the macOS default; adapters must
  avoid bash 4+ features (`mapfile`, associative arrays unless guarded, `**`
  globstar).
- **Stateless**: adapters read files / tmux state, but do not cache anything
  between invocations. Each `ka` command is a cold start.

## Adding a new runtime

1. `mkdir workshop/ops/runtimes/<name>`
2. Implement each required function in files at conventional paths (`launch.sh`,
   `ready-signals.sh`, `send-prompt.sh`).
3. Add contract tests under `tests/cases/<NN>-runtime-<name>-contract.sh`:
   for each function, assert that calling it against a known fixture produces
   the expected output.
4. Note which runtime / CLI version the adapter was validated against, and any
   gaps (e.g. "Gemini has no mate registry").
