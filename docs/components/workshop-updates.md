# Workshop runtime updates — design and acceptance

## Mixed-runtime contract

One scheduler walks **live runtimes in Workshop configuration order**, even
when a mate has switched away from its default. Release sources and receipts
are separate; there is one controller lock, one interrupted step and at most
one exclusive upgrade hold at a time. Group installations by runtime and executable, not by
mate. A failure blocks even a filtered run for a different runtime.

An adapter supplies stable release lookup, installed/running version evidence,
installer, reload and verification. Codex respawns one verified process group.
Antigravity keeps its host, pane and private socket; after Channel freezes an
idle host, replace only its ACP child. Verify the replacement, original native
session, model, generation and cwd before release. Never rewrite a profile,
switch runtime, impersonate an owner or send a model prompt to test readiness.
Unsupported launchers must not be passed an update command.

Sandbox acceptance includes mixed order, independent source failures, busy
and offline peers, local version drift, two mates on the same binary, a
failed reload blocking both runtimes, recovery-only runs, and explicit
runtime filters. No production cron jobs, installs or credentials.

An installed version and a running version are different facts. A shared
installation can already be current while old panes (even ones without a
visible menu) still run earlier binaries. Channel liveness alone cannot
distinguish a usable console from a TUI waiting on an update menu.

## Operator guide (opt-in)

Run as the Workshop service account from a host terminal. Version checks
work without tmux, a Channel or runtime binaries. Rollouts require a running
Workshop and Channel. Use one controller per KA installation. Do not run
manual upgrades, restarts or runtime switches concurrently with a rollout.
Deploy and restart the matching Telegram or Lark daemon before enabling
execution. A daemon without the ownership protocol (`upgradeProtocol: 1`)
returns a `channel_update_required` preflight error in the worker before it
disables pane input. After updating Channel, retry normally.

```bash
ka workshop update-check
ka workshop upgrade --dry-run
ka workshop update-check --runtime antigravity
ka workshop upgrade --runtime codex
```

Without a filter, checks query both public sources. Failures are reported
independently, with a nonzero exit if any check fails. Each successful check
atomically writes only version and time under private
`state/workshop-updates/<runtime>.json`. A failed check does not replace the
previous receipt. A receipt older than 12 hours or dated in the future cannot
trigger a download. Newer locally installed versions can still be loaded.
`codex-check` and `codex-upgrade` are Codex-only shortcuts.

`upgrade` is a preview unless passed `--execute`. Inspect `plans` (one per
installation with runtime, installed version, target and freshness),
`candidates` (older processes, not necessarily idle), `deferred` and
`completed`. Paused, stopped and unsupported runtimes such as CC are not
started or changed. Preview can include runtimes not enabled for execution.

### Runtime adapters

Opt in separately by creating the corresponding empty marker under the
private KA configuration directory. No marker is installed automatically.
A filtered execution must be enabled; a general execution processes only
enabled runtimes. Unknown runtime filters are errors.

* **Codex** — `config/codex-auto-update`. Check the
  [stable release used by Codex](https://github.com/openai/codex/blob/main/codex-rs/tui/src/updates.rs).
  Use one shared standalone installation on the scheduler and panes' PATH.
  Only that installation can run `codex update`, not npm or Homebrew.
  The marker sets [`check_for_update_on_startup=false`](https://developers.openai.com/codex/config-reference/)
  for future Workshop launches, not other terminals or already-open dialogs.
  Do not suppress startup checks without a replacement policy. After updating,
  stop the verified process group and respawn its pane on the original thread.
  Verify the composer and App Server version before releasing messages.
* **Antigravity** — `config/antigravity-auto-update`. First load the new
  [Workshop ACP host](workshop-antigravity.md) in a planned restart. Old
  hosts without version and instance evidence cannot be upgraded in place.
  Check the platform manifest used by the [Google installer](https://antigravity.google/cli/install.sh).
  The configured `peer` must resolve to a trusted, user-owned `agy` or
  `antigravity` binary, or the shipped settings-isolation wrapper pointing
  to the default binary. Use the same launch configuration as the running host.
  Linux Copyparty Inbox may run the shared peer inside the scoped mount
  instead of the wrapper. In this case the worker verifies the scoped host,
  the exact mate profile, the shipped wrapper contents and the effective
  shared launcher under the resolved launch directory.
  Do not put wrapper scripts under vendor executable names. The worker uses
  [`agy update`](https://antigravity.google/docs/cli/reference/) only if
  needed. The CLI may also update itself. Check the ACP version from the
  handshake against the installed CLI; unrecognized versions are not guessed.
  Reload only the ACP child while frozen. Require an unchanged host generation,
  exact native session and model, and a new child instance on the target version.
  No profile, subscription, credits policy or OAuth changes.

### Scheduling

Example **previews** for managed v2. Review each and append another
`--execute` **outside** the quotes to register the job. The flag inside
the quoted command authorizes the future rollout, not job creation.

```bash
# ka-profile: managed
ka cron add --name runtime-check --kind ka-cli --schedule "every 6h" --command "workshop update-check"
ka cron add --name runtime-rollout --kind ka-cli --schedule "every 5m" --command "workshop upgrade --execute"
ka cron history runtime-rollout --limit 5
```

These independent jobs run around the clock. If they coincide, the next
rollout can pick up the new receipt. Use `--runtime` in the job command
to limit scope. No extra daemon or KB service is needed. An idle mate may
load a new release while a busy sibling stays on the previous version.
The worker acquires Channel's idle check and hold on the exact thread,
rechecks the installed version after any installer, verifies the replacement
and waits for Channel to take responsibility for the buffered messages.
This is **not** a wait for a model response. After durable handoff the
worker restores pane input and can process the next mate. Normal messages
stay in order; Codex `/stop`, `/approve N` and `/deny N` can reach the
active turn through its usual controls while the queue drains. On daemon
restart only pending entries resume, and only on the original runtime,
working directory and thread. An interrupted delivery is uncertain and
never automatically replayed.
An installer may fetch a newer release than the check saw; a mismatch stops
the rollout before the first reload. No downgrade or automatic rollback.

### Recovery and disabling

After local runtime readiness, Channel registration and the final read of
the exclusive hold share **one 10-second deadline**. Each read uses a fresh
loopback connection and at most 2.5 seconds or the remaining time, whichever
is shorter. A late reply cannot authorize handoff. Before retrying the
final read, the worker checks the replacement process and input lock again.
The third transport failure across both reads or an expired deadline stops
the pass. Identity or ownership mismatches never qualify for a retry.
Errors report `phase: verify`, `attempts`, `elapsed_ms` and `retry_scheduled`
without exposing the session. Elapsed time also includes local readiness.

When `retry_scheduled` is true, the next matching `upgrade --execute` spends
its entire pass rechecking that one replacement. It must still be enabled,
on the pinned process (and ACP child), at the target version, with input
disabled, the original session and the same exclusive Channel hold. It
never reinstalls or restarts. Only a successful check permits queue handoff
and input restoration. Other mates wait for the following pass. Preview and
unrelated runtime filters cannot consume the retry. A failed recheck,
interrupted worker, old record without replacement evidence, readiness
failure or uncertain handoff still requires manual recovery. The worker
records `release` only after both reads pass, before sending the handoff;
no automatic retry ever repeats that write.

Inspect history and the current phase in private
`state/workshop-updates/pending.json`. Do not publish this file. Resolve an
installer error or fix the underlying startup problem before attempting:

```bash
ka workshop upgrade --recover --execute
```

Before disabling pane input, the worker journals a unique hold ID. If the
begin or release response is lost, it checks Channel's ownership and handoff
state rather than repeating the operation. If the check also fails, use the
recovery command above. During the hold phase recovery verifies the original
process and session, releases only its own hold and restores input without
installing anything. Manual session switches and older untagged holds are
not adopted.

This only reconciles the interrupted mate. A missing ACP child can be rebound
once on its original, frozen host. Recovery never runs the installer, continues
to other mates or manually resends messages. A failed identity check, ambiguous
hold, live installer or live controller requires operator inspection; do not
delete a pending record or force-release a queue.

For a Codex failure at **verify** only, after manually restoring the original
thread in a new pane, the same explicit recovery can verify the replacement.
Both the previous pane and original PID must be gone. It requires the same
enabled runtime, executable, target version, channel, directory, exact thread
and owned hold. It checks the new PID, readiness and disabled input before
handoff. A timer never performs this reconciliation. If any check fails,
inspect the binding rather than editing the journal.

Subsequent scheduled passes
may proceed only after successful recovery. Before disabling, stop the jobs,
wait for in-flight work, reconcile any failure, then remove the corresponding
private marker. Running processes keep their current versions.

### Extending support

Register the provider in `runtimes/update-host.mjs` and the CLI filter.
Implement discovery, installed version, stable lookup, identity checks,
installation, reload and verification. Keep vendor logic out of the queue.
Test interleaving, independent receipts, busy deferral and the global
failure latch in `pnpm test:workshop:upgrade` using synthetic providers.
