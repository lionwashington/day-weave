# ka command reference

Generated from the Commander tree by `pnpm docs:cli`. Do not edit by hand.
See the [manual](KA_CLI_USAGE.md) for examples, prerequisites and operational safeguards.
Append `--help` to any command, or use `ka help GROUP VERB`. Mandatory options are bold.
Use the Cron section matching the installed host profile.

## Diagnostics

| Invocation | Behavior | Parameters |
|---|---|---|
| `ka status` | Read-only readiness summary. Exit 0 healthy, 1 degraded, 2 session down or invalid configuration. | — |
| `ka doctor` | Read-only consistency checks and recovery hints. Exit 0 OK, 1 issues, 2 invalid arguments or Channel configuration. | — |

## workshop

| Invocation | Behavior | Parameters |
|---|---|---|
| `ka workshop` | Manage mates; bare workshop starts defaults. Connect with ka workshop attach. | — |
| `ka workshop attach` | Join the configured tmux session. Detach with Ctrl-b d. | — |
| `ka workshop start [mate]` | Start one declared mate or the default set | `--dry-run` Show the plan without executing<br>`--pane` Split panes (default)<br>`--window` One window per mate<br>`--skip-daemon` Skip the Channel availability warning<br>`--all` Include optional mates<br>`--only <names>` Comma-separated selection |
| `ka workshop stop [mate]` | Stop one mate or the session. Managed stops pause recovery. | `--dry-run` Show the plan without executing |
| `ka workshop restart [mate]` | Restart one mate or the WHOLE session. Drain first. | `--dry-run` Show the plan without executing<br>`--pane` Split panes (default)<br>`--window` One window per mate<br>`--skip-daemon` Skip the Channel availability warning |
| `ka workshop spawn-mates <mate> [workdir]` | Register with a directory, or start by name | `--dry-run` Show the plan without executing<br>`--pane` Split panes (default)<br>`--window` One window per mate<br>`--skip-daemon` Skip the Channel availability warning |
| `ka workshop remove-mate <mate>` (alias: `remove`) | Stop and unregister; retain workdir | `--dry-run` Show the plan without executing<br>`-y, --yes` Skip confirmation |
| `ka workshop startup-plan` | Print the default selection as JSON (read-only) | — |
| `ka workshop restore-defaults` | Restore missing defaults serially, respecting pauses | — |
| `ka workshop check-defaults` | Verify default bindings and readiness (read-only) | — |
| `ka workshop update-check` | Cache stable runtime versions without installing or restarting | `--runtime <name>` Limit to one runtime (`codex`, `antigravity`) |
| `ka workshop upgrade` | Preview runtime updates; --execute rolls opted-in idle mates serially | `--dry-run` Show the plan without executing<br>`--recover` With --execute, manually recover only the interrupted mate; never run the installer<br>`--execute` Upgrade idle mates serially. After a transient Channel verification failure, the next matching run only rechecks that mate once<br>`--runtime <name>` Limit to one runtime (`codex`, `antigravity`) |
| `ka workshop codex-check` | Shortcut for update-check --runtime codex | — |
| `ka workshop codex-upgrade` | Shortcut for upgrade --runtime codex | `--dry-run` Show the plan without executing<br>`--recover` With --execute, manually recover only the interrupted mate; never run the installer<br>`--execute` Upgrade idle mates serially. After a transient Channel verification failure, the next matching run only rechecks that mate once |
| `ka workshop runtime-status <mate>` | Inspect the active runtime and its session | — |
| `ka workshop new-session <mate>` | Rotate the Codex thread for this mate | `--dry-run` Show the plan without executing<br>`--recover` Reconcile an interrupted transaction |
| `ka workshop switch-runtime <mate> <runtime>` | Keep workdir and separate native sessions | `--dry-run` Show the plan without executing<br>`--recover` Reconcile an interrupted transaction<br>`--model <id>` Target runtime model<br>`runtime`: codex or antigravity |
| `ka workshop peek <mate> [lines]` | Read private pane text (60 lines by default) | `lines`: Positive line count |
| `ka workshop poke <mate> <keys...>` | Send recovery keystrokes to a pane | — |
| `ka workshop status` | Alias for ka status | — |

## services

| Invocation | Behavior | Parameters |
|---|---|---|
| `ka services` | Native systemd or system LaunchDaemon jobs. Bare services checks status. | — |
| `ka services plan` | Preview definitions and changes as JSON | — |
| `ka services export <directory>` | Write definitions to a new directory, no activation | — |
| `ka services render <directory>` | Legacy v1 only: render definitions | — |
| `ka services agent` | Optional, administrator-enrolled local service agent (v2) | — |
| `ka services agent export <directory> <roles> [operator-uid]` | Export channel, kb, channel,kb or all (systemd/launchd catalog + releases) for host review. No installation. | — |
| `ka services agent status <role> [instance]` | Check pinned service and PID; optional delegated instance | — |
| `ka services agent start <role> [instance]` | Preview scoped start of one enrolled service | `--execute` Append last to execute via the host agent |
| `ka services agent stop <role> [instance]` | Preview scoped stop of one enrolled service | `--execute` Append last to execute via the host agent |
| `ka services agent restart <role> [instance]` | Preview scoped restart of one enrolled service | `--execute` Append last to execute via the host agent |
| `ka services agent reset-failed <role> [instance]` | Preview scoped reset-failed of one enrolled service (systemd only) | `--execute` Append last to execute via the host agent |
| `ka services agent upgrade <role> [instance]` | Build from clean local main, install and health-check channel or kb, with rollback (all grant) | `--when-idle` Own Channel only: defer until idle<br>`--execute` Append last to deploy; preview never builds or switches |
| `ka services agent rollback <role> [instance]` | Restore the last verified channel or kb release (all grant) | `--when-idle` Own Channel only: defer until idle<br>`--execute` Append last to activate the retained generation |
| `ka services agent apply <role>` | Preview one verified code-only release (own installation) | `--when-idle` Channel only: wait outside the invoking turn for at most ten minutes<br>`--execute` Append last to activate, verify and roll back a failed release |
| `ka services install` | Preview install of managed service definitions | `--execute` Append last to perform this change with host authorization |
| `ka services apply` | Preview apply of managed service definitions | `--execute` Append last; only actual service changes require host authorization |
| `ka services uninstall` | Preview uninstall of managed service definitions | `--execute` Append last to perform this change with host authorization |
| `ka services status [role]` | Check readiness; scheduled does not mean executed | — |
| `ka services doctor [role]` | Check readiness, unit integrity and global drift | — |
| `ka services start [role]` | Immediate start; ALL jobs if role omitted. Drain first. | `--execute` Append last for host administrator operation; NOT a preview switch |
| `ka services stop [role]` | Immediate stop; ALL jobs if role omitted. Drain first. | `--execute` Append last for host administrator operation; NOT a preview switch |
| `ka services restart [role]` | Immediate restart; ALL jobs if role omitted. Drain first. | `--execute` Append last for host administrator operation; NOT a preview switch |

## auth

| Invocation | Behavior | Parameters |
|---|---|---|
| `ka auth` | Local Channel and KB authentication; not provider credentials | — |
| `ka auth doctor` | Read-only check of data boundaries, permissions, installed readers and credential health | `--path <directory>` Also inspect an external private data or backup directory |
| `ka auth status` | Inspect local credentials without showing their values (not a live service check) | — |
| `ka auth enable` | Preview: Enroll an existing or fresh installation in private socket mode | `--execute` Apply the change; default is read-only<br>`--drained` Confirm all old services, panes and jobs are stopped |
| `ka auth rotate` | Preview: Replace the local key atomically; new requests use it immediately | `--execute` Apply the change; default is read-only |
| `ka auth recover` | Preview: Replace a missing or damaged key in an enrolled installation | `--execute` Apply the change; default is read-only<br>`--drained` Confirm all old services, panes and jobs are stopped |

## config

| Invocation | Behavior | Parameters |
|---|---|---|
| `ka config` | Private configuration upgrades | — |
| `ka config migrate` | Preview KB consolidation, old Channel list retirement and removal of memory.frozen_snapshot | `--readers-reloaded` Attest that all runners, hooks and long-lived readers use the new policy<br>`--execute` Apply after draining; check requires_host in the preview |

## channel

| Invocation | Behavior | Parameters |
|---|---|---|
| `ka channel` | Configured Telegram, Lark or WhatsApp daemon; bare channel checks status | — |
| `ka channel start` | Immediate start; delegates to the manager when enabled | — |
| `ka channel stop` | Immediate stop; delegates to the manager when enabled | — |
| `ka channel restart` | Immediate restart; delegates to the manager when enabled | — |
| `ka channel status` | Check inbound, attachments and mates; show Lark polls and bot receipts or WhatsApp mode and connection | `--json` Print raw status JSON on stdout; keep private |
| `ka channel config` | Open config and secrets in the local editor | — |
| `ka channel login` | Pair WhatsApp via QR in a private host terminal as the installation owner (Baileys; Channel stopped) | — |
| `ka channel hook-report` | Summarize reply-safety activity | `--hours <hours>` Lookback, default 24<br>`--since <time>` Local YYYY-MM-DD HH:MM<br>`--log <path>` Private hook log |

## kb

| Invocation | Behavior | Parameters |
|---|---|---|
| `ka kb` | Optional KB; FTS5 by default, embedding opt-in. Disabled is not down. | — |
| `ka kb start` | Immediate start; delegates to the manager when enabled | — |
| `ka kb stop` | Immediate stop; delegates to the manager when enabled | — |
| `ka kb restart` | Immediate restart; delegates to the manager when enabled | — |
| `ka kb status` | Check retrieval readiness or show disabled profile | — |
| `ka kb capture` | Inspect turn capture from kb.capture.mates independently of retrieval | — |
| `ka kb capture status` | Capture freshness, acknowledged/total turns, pending work and warnings | `--json` Emit counts and timestamps only, never turn text |
| `ka kb reindex` | Refresh the selected index | `--full` Full refresh<br>`--mode <mode>` Index selection (`embedding`, `fts5`, `all`) |
| `ka kb benchmark [fixture] [mode]` | Compare retrieval on a private fixture (default KA_KB_EVAL_FIXTURE) | `mode`: embedding, fts5 or both |
| `ka kb lint` | Check KB structure; read-only unless --fix | `--kb <path>` KB root<br>`--config <path>` Config file<br>`--json` Machine-readable report<br>`--fix` Regenerate the catalog INDEX only |
| `ka kb distill` | Distill pending mate turns or the configured legacy source | `--dry-run` Show the plan without executing<br>`--jsonl <path>` Explicit native transcript for legacy recovery only<br>`--session-id <id>` Override the derived session ID<br>`--background` Compatibility flag; background is already the default |
| `ka kb distill status` | Inspect the background run and verified batch progress | `--json` Emit JSON |

## Cron — managed v2

| Invocation | Behavior | Parameters |
|---|---|---|
| `ka cron` | Managed business jobs. Edits preview first; run is immediate. | — |
| `ka cron list` | List jobs, prompt recipients and latest results | — |
| `ka cron status [name]` | Check registration and last scheduled results | — |
| `ka cron run <name>` | Run immediately, not a preview | — |
| `ka cron enable <name>` | Enable a job | `--execute` Apply after preview; requires_host indicates whether host authorization is needed |
| `ka cron disable <name>` | Disable a job without removing it | `--execute` Apply after preview; requires_host indicates whether host authorization is needed |
| `ka cron remove <name>` | Remove a job, keeping its history by default | `--execute` Apply after preview; requires_host indicates whether host authorization is needed |
| `ka cron add` | Add an enabled shell job unless specified otherwise | `--execute` Apply after preview; requires_host indicates whether host authorization is needed<br>**`--name <name>`** Unique job name<br>`--disabled` Create disabled<br>`--env <key=value>` Repeatable, never pass secrets<br>**`--schedule <schedule>`** Interval, daily time or cron<br>**`--command <text>`** Job command or prompt<br>`--kind <kind>` Job type (`shell`, `ka-cli`, `inject-prompt`)<br>`--mate <name>` One registered Workshop name; required for new inject-prompt jobs only<br>`--description <text>` Job description |
| `ka cron update <name>` | Change supplied fields only | `--execute` Apply after preview; requires_host indicates whether host authorization is needed<br>`--schedule <schedule>` Interval, daily time or cron<br>`--command <text>` Job command or prompt<br>`--kind <kind>` Job type (`shell`, `ka-cli`, `inject-prompt`)<br>`--mate <name>` One registered Workshop name; required for new inject-prompt jobs only<br>`--description <text>` Job description |
| `ka cron report` | Current morning-brief checks: latest due results, freshness and unresolved issues | `--json` Include sanitized per-check status and local timestamps |
| `ka cron history <name>` | Manual and scheduled results without job output | `--limit <count>` 1..100, default 10 |

## Cron — standalone / legacy

| Invocation | Behavior | Parameters |
|---|---|---|
| `ka cron` | Standalone schedules. Changes are immediate unless explicitly previewed. | — |
| `ka cron list` | List jobs, prompt recipients and latest results | — |
| `ka cron status` | Check registration and last scheduled results | — |
| `ka cron run <name>` | Run immediately, not a preview | — |
| `ka cron enable <name>` | Enable a job | — |
| `ka cron disable <name>` | Disable a job without removing it | — |
| `ka cron remove <name>` | Remove a job, keeping its history by default | `--purge-logs` Also delete job logs |
| `ka cron add` | Add an enabled shell job unless specified otherwise | **`--name <name>`** Unique job name<br>`--disabled` Create disabled<br>`--env <key=value>` Repeatable, never pass secrets<br>**`--schedule <schedule>`** Interval, daily time or cron<br>**`--command <text>`** Job command or prompt<br>`--kind <kind>` Job type (`shell`, `ka-cli`, `inject-prompt`)<br>`--mate <name>` One registered Workshop name; required for new inject-prompt jobs only<br>`--description <text>` Job description<br>`--enabled` Create enabled |
| `ka cron install` | Sync the catalog to this host | `--dry-run` Show the plan without executing<br>`--only <name>` Sync one job |
| `ka cron uninstall` | Remove scheduled units, not the catalog | — |
| `ka cron import` | Migrate legacy jobs | — |
