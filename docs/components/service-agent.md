# Optional host service agent (v2)

## Acceptance contract

Test in an unprivileged disposable home with synthetic files, simulated native
commands and a real Unix socket. Never load a host job as part of a build.

| Case | Required result |
| --- | --- |
| No enrollment, old v1 or standalone | No implicit activation, sudo or standalone fallback |
| Different UID, other instance, unsolicited path/option, bad framing | No native mutation or payload in logs |
| Wrong user, symlink, writable unit, drift, stale PID, override | Reject before control |
| Matching unit | Only the exact pinned Channel or KB service, no shell, no environment from the request |
| Cross-account operator | Only the operator explicitly named at enrollment, no reverse grant |
| Preview, second apply, competing installer, busy mate | No restart |
| Code-only change | Verify component and prior generation, restart once, verify new PID and readiness, then commit receipt |
| Failure | Verify and restore previous generation on failed readiness; ambiguous transport or interrupted transaction requires review |
| macOS and Linux | Validate plist and systemd syntax, commands and policy in isolation; actual boot, OS credentials and manager behavior require disposable native hosts |

## Trust boundary

This is an opt-in, separate host installation. It does not change ordinary
`ka services apply`, grant sudo, change the Workshop sandbox or let a caller
edit system jobs. The grant is to a local OS identity, not a chat or a
particular mate. All processes running as that identity can use it. Treat
the service account as trusted to select its own **unprivileged** binaries.
Release manifests check integrity, not the publisher's identity.

## Full catalog grant (systemd and system LaunchDaemons)

Choose this **instead** of the restricted grant below. This is a high-trust
operator: every process under that UID can manage the target's installed KA
services and deploy code that runs with that target account's permissions.
Do not grant this in reverse or to an untrusted account. No root shell,
arbitrary command, policy edit, new job, reboot, SSH or sudoers access.
The protected broker speaks only lifecycle operations. The release worker
operates separately under the target account and cannot change the catalog.

1. Install the tested CLI and ops from clean main on both accounts. Confirm
   private local authentication, current Channel busy telemetry, versioned
   components and an empty service delta. With the target account run
   `ka services agent export ./review all OPERATOR_UID`. Save the instance
   identifier. No roles are inferred later: changes to the catalog, hashes or
   operator require another review. Only pre-existing v2 jobs are eligible.
2. Have the administrator review and pin the script and all exported files
   as in the limited enrollment below. Check command
   paths, environment, user, hashes, absence of overrides, names and owner.
   Compare against trusted source **outside** the target account. The agent
   must be root; the release service must be the non-root target. Do not
   execute a user-supplied unit as root without independent host review.
3. Stop the prior broker **and release endpoint** after verifying no active
   transaction or workers. Retain the old grant for rollback. Install reviewed
   root-owned files in the platform directories below. A limited grant stays
   limited until explicitly replaced. Do not mix a new broker and old worker.
4. **Linux:** install the service, both sockets and release template. Verify with
   `systemd-analyze verify`, reload systemd and enable/start the exact
   `.agent.socket` and `.release.socket` units. No need to enable the
   release template. No application or timer restart required for enrollment.
5. **macOS:** install the hash-named broker under `/Library/DayWeave` and
   both `INSTANCE.agent.plist` and `INSTANCE.release.plist` (keep the complete
   exported filenames) under `/Library/LaunchDaemons`. Validate both with
   `plutil -lint` and compare hashes to the reviewed export. Bootstrap each
   using `launchctl bootstrap system PLIST_PATH`. The agent runs as root;
   the release job uses the target's Python, UID and service PATH. The latter
   must be a working non-root interpreter for the installed KA runtime.
   Keep `/Library/DayWeave` root-owned, mode 0755. Both endpoints use that
   directory, not the potentially group-writable Darwin runtime directory.
   Re-export and re-enroll any earlier macOS grant before using the new CLI;
   do not change system directory permissions or link the old socket names.
   launchd listens at `/Library/DayWeave/day-weave.INSTANCE.release.sock`
   (operator UID, mode 0600). One request activates an unprivileged worker;
   it retrieves the listener with `launch_activate_socket`, accepts once,
   verifies the connecting UID and exits after the transaction. An idle
   release job with no PID is normal. Missing socket, wrong ownership, wrong
   peer or unsupported activation fails closed; no TCP, sudo or login fallback.
6. Use both accounts' previews and verify no reverse grant. To revoke, drain
   active transactions, disable both sockets and the broker on systemd or
   `launchctl bootout system/LABEL` for **both** release and agent on macOS.
   Verify both listeners are gone before removing those exact definitions.
   Reload where required and restore the retained prior enrollment if needed.

Examples (preview only; append `--execute` to change state):

```sh
ka services agent status workshop INSTANCE
ka services agent restart kb INSTANCE
ka services agent stop timer.job.sample INSTANCE
ka services agent start job.sample INSTANCE
ka services agent stop job.sample INSTANCE
ka services agent reset-failed job.sample INSTANCE
ka services agent upgrade channel INSTANCE
ka services agent rollback kb INSTANCE
ka services agent upgrade channel --when-idle
```

- Services: serve, mount, kb, channel, workshop (where present). A remote
  lifecycle request confirms native state only. Drain before interrupting
  a service, especially storage or the Workshop running the requester.
  Restore storage before Workshop. Never count a PID as business success.
- Jobs: probe, recover, job.NAME. Start submits a single invocation without
  waiting for completion. Inspect job history. Stop targets a running PID.
  Never restart a job implicitly. Prefix with `timer.` to control scheduling.
  A stop is not a persistent boot disable. On Linux both unit digests must
  match; `reset-failed` is systemd-only.
- On macOS a logical timer and its invocation pin **the same** plist.
  Timer status means loaded, task status means a live verified PID. Start
  an invocation with plain kickstart (no kill); stop sends SIGTERM without
  removing the schedule. A paused timer must be explicitly started before
  manual invocation. Timer stop uses bootout only when idle, timer start
  uses bootstrap, and timer restart is rejected. Avoid the trigger instant:
  launchd does not offer atomic check-and-unload. Calendar jobs do not run
  on bootstrap; maintenance probe/recover retain their RunAtLoad semantics.
- Upgrades: run from a trusted, clean local main containing fetched origin/main
  with locked dependencies installed. No periodic Git pull. Only Channel and
  KB are versioned. Build into a private temporary home. Only the manifest
  and component files travel over the local socket. Data, settings, cron,
  skill files, account credentials and root definitions are not in the bundle.
  Target verifies its own deployment, old manifest and entrypoints. It needs
  idle Channel telemetry for Channel upgrades. Use `--when-idle` for your
  own Channel; a queued operation is not a completed release. Target state
  is recorded under `$KA_STATE_DIR/service-deployment/release-ROLE.json`. The
  installer's separate checkout receipt, when present, stays at
  `$KA_HOME/state/production-source.json` even with a custom state directory. Rollback
  selects the retained prior generation. A subsequent verified targeted
  `agent apply` also advances existing fleet history after readiness, keeping
  the previously active generation as the rollback target. A mismatch blocks
  activation; do not overwrite history manually. Failed readiness after a confirmed
  switch attempts one recovery. A lost reply or unconfirmed switch leaves
  `pending.json` for reconciliation, never an automatic destructive retry.
  Do not interleave the legacy installer with a fleet transaction.

## Limited enrollment (host administrator, once per instance)

1. Use a healthy, fully applied v2 installation. When upgrading an older
   Channel, activate its new busy telemetry using the **existing host path**
   first. Keep the previous component release and installation receipt. Set
   up the new CLI via the normal reviewed main install. The broker is not
   automatically installed, even by a full upgrade.
2. As the service account, run `ka services agent export ./review channel`.
   Use `channel,kb` to enroll both, or `kb` alone. The last optional operand
   is a **numeric operator UID**, replacing (not adding to) the default
   owner grant. For a second account, export from that installation with
   the administrator's UID. Do not grant the reverse direction. One
   operator per installation. Save the public instance key shown at export.
3. As host administrator, review the standalone Python file and the single
   unit or plist. Use the trusted source checkout to confirm the script
   digest. Compare each pinned job digest and non-root identity with the
   native file. Check operator UID, canonical /usr/bin/python3 availability,
   arguments, root-only writable ancestors and the entire unit, not just
   the digest supplied by the export. Do not run the file in the export
   directory as root. Copy the two regular files into private administrator
   staging, review those exact copies, and install from there. Never update
   enrolled files by symlinking into a user's home.
4. Install the script (root-owned, 0644) at the exact digest-named
   `executable` path in the export result. Its parent must be a root-owned
   0755 directory. Install the reviewed definition root-owned 0644 under
   the original basename. Verify both installed hashes again. Use these
   platform-specific locations and host lifecycle commands:

   | Host | Script directory | Definition directory | Activate | Revoke before removing definition |
   | --- | --- | --- | --- | --- |
   | Linux | `/etc/day-weave` | `/etc/systemd/system` | `systemctl daemon-reload`, then `systemctl enable --now UNIT.service` | `systemctl disable --now UNIT.service`, remove definition and reload |
   | macOS | `/Library/DayWeave` | `/Library/LaunchDaemons` | `launchctl bootstrap system /Library/LaunchDaemons/UNIT.plist` | `launchctl bootout system/UNIT`, remove definition |

   Replace UNIT with the exported agent label, **not** a managed job label.
   Stop the old agent before replacing an enrollment. Check that its PID
   is gone. An old runtime socket without a listener grants nothing; a
   new broker replaces a refused socket. Keep shared digest-named scripts
   until no enrollment uses them. Revoke before deleting or reassigning
   either UID. Do not grant a shared group, relax ownership checks, use
   writable third-party interpreters or install a passwordless sudo rule.

## Day-to-day control

Run `ka services agent status channel` and confirm `health=ready`. If an
operator is enrolled instead of the service account, use the specific
instance key as a final operand before flags, for example
`ka services agent status channel INSTANCE`. This other-account view is
native lifecycle only: PID, no credentials, configuration, readiness,
idle assertion or release writes. Drain that account independently.
`start`, `stop` and `restart` preview exactly one role, require
`--execute` last and never change enablement. Stop does not disable on boot.

For a self-managed release, install only the individual component from clean
tested main, then use:

```sh
ka services agent apply channel
ka services agent apply channel --when-idle --execute
ka services agent status channel
ka services doctor channel
```

Use `apply kb --execute` for KB. Only one code change, from an individually
receipted platform daemon or kb-mcp install, can activate. KB needs a previous
receipt with a daemon checksum. For older KB installations only, at host
enrollment before changing code, verify the active PID, deployment fingerprint
and complete component manifest. The host can then pin the existing component
in private mode 0600 at `state/service-deployment/agent-kb-baseline.json`:
`prefix` and KB `version` from the installed v2 receipt, relative `release`
link and `sha256` of that generation's dist/daemon.mjs. This is not an install
receipt and never supersedes a recorded digest. Missing
or corrupt manifests, combined installs, altered config affecting the
service fingerprint, missing prior receipts or unit drift require host review.
Application readiness is checked against the native PID; existing live
Channel names must return. Verify an actual message separately.

`--when-idle` starts a single unprivileged waiter for the selected generation,
not a permanent timer. It waits up to ten minutes for two idle observations
then acquires the deployment lock and rechecks. The agent checks pending
attachment batches, queued messages, active transfers, busy and held mates.
On updated private Telegram and Lark daemons a final PID-bound check also
pauses consumption of new poll results before cursor advancement for up to
30 seconds, until process replacement or expiry. While held, Channel rejects
new automation deliveries, hook repair sends, runtime registrations, mutating session switches,
MCP `reply` (including file staging) and `send_to_channel`. Status and roster
queries still work. In-flight calls and detached runtime turns block the
reservation. Registrars retry; unregistering remains possible. An abandoned
reservation expires automatically. With updated components, slow handoffs
are refused before submitting a stop/restart: the worker, operator's pin
lookup and broker's native identity check each have an 8-second budget.
This is not a deadline on service startup or an atomic OS-wide lock. A stall
after the journal was written requires reconciliation. This does not
pause remote senders, other tools or the WhatsApp event stream. Legacy installations
use available activity counters only. This is not exactly-once delivery.
Direct other-account lifecycle controls remain native-only; full catalog
upgrades run the checks under the target UID. Drain manually for host actions.

For Lark, the first user poll runs immediately even with a long configured
interval. A known user authorization failure blocks a fleet upgrade before
switching; `ka doctor` distinguishes user polling from bot card/file attempts.
The watchdog does not kill a responsive process for a provider denial.
An explicit fleet `rollback channel` may recover a responsive `stale` or
`degraded` poller. The current PID, pinned unit, retained generation, idle
telemetry and reservation (where supported) are still required. This exception
does not cover known Lark authentication/permission denials, an unresponsive
or foreign service, a new upgrade, or KB. Success still requires readiness
and the original live roster after rollback.
If a new build fails readiness, the agent attempts at most one rollback;
it will not knowingly restart a busy responding replacement. A rollback
is not verified until the prior build is healthy and the roster returns.
After confirmed recovery from a failed fleet upgrade, only that worker's
freshly received candidate is returned to temporary storage for cleanup.
Explicit rollback never consumes a retained generation. Unconfirmed recovery
keeps the candidate and journal for inspection.
Check deferred status and timestamp; queued is not activated. In particular
a reboot can terminate the waiter. A crash or ambiguous receipt during
activation leaves `state/service-deployment/pending.json`: inspect the native
job, current link, installation receipts and journal on the host. Do not
blindly retry or clear it. A confirmed readiness failure attempts one
verified rollback. No automatic replay of business tasks or messages.

The host accepts no paths, arguments, environment, command lines, passwords or
configuration from a peer. Only fixed lifecycle operations on pinned, already
installed native jobs. A human still reviews first enrollment, privilege
changes, unit drift, schedules, mounts and Workshop changes.
