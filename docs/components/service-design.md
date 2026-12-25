# Managed deployment v2

See the [acceptance contract](service-acceptance.md) first. This is an opt-in
profile, not a new process supervisor. The installer ships code only. The
service account selects a published release, inspects a plan, then authorizes
a host-side activation. No install-time calls out of a pane. No host-specific
boot scripts, paths, accounts or credentials belong in the release.

## Invariants

* One native owner per long-lived role. A stable account + canonical installation
  digest namespaces jobs. One Channel from config (Telegram or Lark). Optional
  inbox server and read-only mount as separate jobs. Optional KB foreground
  process and dedicated foreground tmux server for Workshop. The latter preserves
  existing Workshop session and runtime bindings; it is not an always-successful
  boot shell. No system job per mate. No deployment of unrelated cloud mounts.
* System units (Linux), system-domain LaunchDaemons (macOS). A non-root user
  runs every job. Fixed binaries and argv, no shell interpolation of user
  commands. No root execution of KA application code. Installation uses only
  explicit host administrator operations on reviewed, enumerated targets.
  No privilege policy changes. No sudo in background jobs.
* A short scheduled check reconciles missing defaults via existing serial
  recovery and probes the real service owners. No unconditional minute starts.
  Failed checks never rotate a session or replay a message. Avoid restoring
  deliberately stopped mates. Storage outage degrades attachments, not text.
  Supervisor tracks exits, probe handles sustained loss of responsiveness.
  Healthy poll, application readiness and PID ownership are separate signals.
* A broken pipe is not a shutdown request. Channel (Telegram and Lark) and
  KB retrieval leave SIGPIPE ignored by Node. A failed write must not stop
  unrelated sessions or imply successful delivery. Use the service manager
  for intentional stops; SIGTERM still follows each daemon's cleanup path.
* cron.yaml stays the task catalog. Compile enabled jobs into systemd timers
  and paired oneshots or launchd calendar jobs, never duplicate an existing
  scheduler. Pass only a validated job key to cron-run; commands and env remain
  private. The job spans the actual foreground work. No catch-up replay is
  requested. Local wall-clock semantics; test DST, login and wake on target OS.
* V1 renderer / marker and unmarked development installs remain supported.
  No mixed lifecycle control in v2. Migration requires retiring the old boot
  entries and schedules and draining existing owners **before** activation.
  Do not infer authority to edit third-party units, private gate scripts or
  arbitrary user crontabs. Preserve custom prerequisites via host configuration.
* Desired state is derived from the same config, release files and enabled
  capabilities; receipts record hashes and identities, not secrets. Serialize
  changes, verify installed ownership and contents, publish marker before
  starting jobs, change only affected jobs, disable in reverse order. Refuse
  foreign files or unverified owners. Journal before mutation; compensate
  failed changes; fail closed when compensation is incomplete. Do not roll
  back business data. Service definitions and binaries have separate rollback
  boundaries; restore the retained code release for binary rollback.
* Host administrator interaction, real manager boot, native macOS sandbox and
  FUSE testing are explicit release gates. A Linux run of the macOS backend
  exercises its contract, not a Mac boot. No production migration in this change.

## Host contract

An optional [service agent](service-agent.md) permits specific existing
Channel/KB operations after explicit host enrollment. On systemd and launchd the separate
`all` grant controls the installed service/job catalog and adds socket-activated
Channel/KB deployment under the target UID. The broker never edits job
definitions or grants sudo. Standard deployment commands remain unchanged.

| Component | Activation | Readiness / failure boundary |
|---|---|---|
| serve, mount | private inbox config present, tools provisioned and initialized by host | PID + owned listener; verified read-only mount. If unavailable, do not make private fallback copies |
| kb | deployed KB launcher | PID + API ready; allow long index warmup. No index build or mode switch initiated by deployment |
| channel | exactly one supported kind, private config + corresponding installed bundle | PID + inbound health. Attachment availability is reported separately |
| workshop | workshop config present | tmux runs in foreground on a dedicated socket; verify default mate liveness separately |
| probe, recover | short OS jobs, roughly every minute; recover only with Workshop | same-owner unresponsive probes vs provider errors. Initial storage grace 120 s; existing panes never killed to remount |
| job.NAME | enabled business entry in cron.yaml | timer registered is **not** delivery or execution success; inspect task exit and private runner logs |

The CLI uses a non-root local service account, Python 3.11+, current Node and
tmux with `-D`, and canonical local code, config and state directories. Use a
short path for the tmux socket. Resolve provider CLIs via the host PATH before
generation. No interactive shell profile or inherited shell secrets in a unit.
Use a systemd host with systemctl, systemd-analyze, pidfd support, C.UTF-8
and (for attachments) FUSE and user namespaces. On Darwin, provision launchd,
plutil, en_US.UTF-8, and the approved read-only mount / sandbox per the
[inbox guide](copyparty-inbox.md). A system LaunchDaemon is not a GUI session;
verify pre-login storage, keychain and TCC access without relaxing permissions.

## Runbook (host terminal, never a mate)

1. Stage a tested published release using the existing component installer
   without switching. Retain the previous release and private config separately.
   Provision optional tools and credentials locally; no secrets in commands.
2. Inspect `ka services plan` and optionally `ka services export NEW_DIRECTORY`.
   Export is for local inspection only. Job identity depends on UID and code
   root. Do not rename that root under a deployment. On first install use a
   trusted service PATH. Future renders reuse the receipt-matched Channel
   definition's PATH, not a pane's transient tool lookup. This does not change
   the caller's PATH or conceal a different interpreter or job definition.
3. Review all local boot entries and dependencies. Drain old Workshop panes
   intentionally, retire old boot jobs plus their schedulers and verify ports
   and mounts are free. V1 must first be removed by its own host procedure,
   including its marker. Do not merely erase a marker. The installer detects
   known conflicts, not every possible host customization. Preserve host
   preconditions (e.g. encrypted volumes); stop if any are unresolved.
4. Preview `ka services install`. Only with explicit host approval and existing
   administrator authorization use `ka services install --execute`. Do not run
   KA as root. Use `status` for live health and `doctor` for integrity and
   desired-state comparison. `ka workshop attach` selects the managed server.
   The first successful recovery tick starts missing defaults serially; a
   deliberately stopped mate stays paused until manually started.
5. For a single business task use `ka cron add|update|enable|disable|remove`
   (see [CLI guide](../KA_CLI_USAGE.md#ka-cron--declarative-scheduled-jobs)).
   Review `requires_host` then repeat with `--execute`. It uses the same
   lock, receipt and rollback, and applies only the named schedule. The
   catalog is atomically replaced after activation while the lock is held.
   Pending changes to other roles stay pending. No-op and description-only
   edits without unit changes need no host authorization; edits to recipients,
   commands and schedules do. The foreground writer waits up to eight seconds
   for the lock; background readers never queue or replay jobs.
   After a release/bulk config change: `ka services apply`, review, then append
   `--execute`. An unchanged apply verifies integrity without sudo. Any native
   change requires host authorization. A credential-only rotation may need an explicit scoped restart.
   `ka services start|stop|restart [ROLE]` controls installed jobs directly;
   append `--execute` for host administrator operation. Without a role these
   commands affect the whole catalog. Stop is for the current boot; use
   `ka workshop stop` to pause defaults across recovery. Drain Workshop before
   changing its server or storage. Recheck sessions after any remount.
6. To retire, preview `ka services uninstall` and review before appending
   `--execute`. This removes managed definitions, not code, data or credentials.
   Restore the previous release/config and only one previous owner if needed.
   If a transaction is interrupted, stop further changes and compare
   `service-deployment/pending.json` under private state against the installed
   manifest hashes and native manager. Restore the matching prior generation
   under host review. Never delete the journal as a way to bypass verification.

### Optional knowledge services

For a fresh Workshop without local knowledge services, preview
`./install.sh --without-kb --dry-run`, then install with `--without-kb`.
This creates the empty, host-local `config/kb-disabled` marker. It persists
across upgrades. Do not infer this choice from a failed KB health check.

* A marked host skips the KB retrieval bundle, native dependencies, KB skill
  and capture bundles. The shared config CLI, inbox, reply safety, unrelated
  MCP servers and other skills remain available. A hooks switch removes KA
  capture handlers. The Antigravity broker filters KB sources at policy load.
  Independently configured MCP clients, existing discovery links and user data
  are not deleted. Review those independently when converting a host.
* Both native backends omit the KB service, its Workshop dependency, the
  standard distill job and `ka-cli` KB jobs (even with a different job name).
  The original catalog is retained. Arbitrary shell scripts are not parsed:
  review custom jobs, old external schedulers and site boot guards separately.
* For a managed conversion, drain active work first. Run the installer with
  the profile, review `ka services plan` and activate on the host with
  `ka services apply --execute`. Switching the Linux Workshop dependency may
  require draining panes. Installing files alone does not stop existing jobs.
* To opt back in, remove only the empty marker, then deploy the retrieval
  bundle with `./install.sh --only kb-mcp` (or the normal Node MCP group).
  Restore desired hooks/skills and client subscriptions, preview and apply
  the native changes. Neither direction rebuilds a knowledge store.

Boot checks must use the exit code of `ka workshop check-defaults` rather
than a fixed mate count. It resolves the current defaults and recognizes
deliberate pauses; only `restore-defaults` launches missing mates. A site
guard must still check the Channel when KB is disabled.

### Checking attachment health from a mate

On the host, `ka services status` and `doctor` check the service owners
directly. A confined mate cannot read the private PID records. The existing
minute probe now records successful storage checks in the private
`service-deployment/last-probe.json` alongside the Channel/KB results. A mate
can report `ready (host probe + channel)` only with a matching PID and service
generation, a probe no older than 150 seconds and a live manager-matched
Channel reporting attachment readiness. Linux also requires the pane's
read-only rclone view. Inbound polling health is reported separately.

After a reboot or storage restart, allow a fresh probe before interpreting
`unverified (host probe)`. If it persists, compare the host command, probe
timer, and Channel attachment health. Never expose the private directory
to a mate. These diagnostics do not grant lifecycle authority, replace
unit integrity checks, or trigger storage restarts.

On systemd the same probe checks ownership, permissions, content against the
installation receipt, loaded paths, reload flags and unexpected overrides.
Where a Linux user namespace hides host UID 0, `ka services doctor` requires
fresh host evidence for the current probe invocation and independently
rechecks the unit files, inode/ctime and loaded paths. A stale or missing
sample is not success. This is a same-account diagnostic, not a trust
boundary or authorization for native changes. An unchanged apply or a
permitted [private configuration edit](config-routing-upgrade.md) can use the
same intact evidence as a consistency check. Missing or stale evidence blocks
the edit. Host controls still require direct root-ownership checks. launchd
retains direct file checks.

### Schedule constraints

On Linux, a successful timer trigger need not reach the job: an ordering
dependency can fail before the runner starts. `services doctor` compares
the timer's last trigger in this activation with the service's last main
process start, allowing 60 seconds for startup. It does not impose a
completion deadline. A later direct service start can satisfy this timestamp
check; use runner history and delivery receipts for the business outcome.
The check uses `systemctl --timestamp=unix`; launchd keeps its existing
registration check. For custom boot gates test the dependency under its
actual service user after transport changes, not just a manual runner call.

Only supported single-line cron catalog fields are compiled. Use `jobs: []`
for intentional removal of all business schedules. Reject unsupported or
unbounded calendars; use the same host timezone for both backends. Neither
backend promises replay of missed work, and sleep/wake coalescing differs.
Do not use the scheduler for operations that require exactly-once semantics
without an application-level idempotency key.
