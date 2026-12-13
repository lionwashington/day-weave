# Service deployment: acceptance plan (before implementation)

A green manifest check is not a boot test. Use a fresh temporary root, disposable
system account or VM, unprivileged ports, synthetic messages and an independent
tmux server. Never import a real profile, credentials, bot, transcript, production
socket, mounted volume or scheduler. Deny outbound provider traffic in tests.

## Test-first matrix

| Contract | Stimulus | Required observation |
|---|---|---|
| Linux × Telegram/Lark | complete and minimal plans; names with space and % | systemd-analyze verify all units together, correct user, ordered jobs, one Channel, correct timer calendar |
| macOS × Telegram/Lark | same inputs | parse each plist, system domain, non-root UserName, throttle, calendar jobs not KeepAlive, no GUI dependency assumed |
| Scheduling | daily, hourly, intervals, cron Sunday, disabled, invalid, huge, duplicate, keepalive | matching local wall times, bounded expansion; reject ambiguous syntax and duplicate ownership; no legacy health-start loops |
| Least disclosure | synthetic env, shell payload, auth values, stderr | no private values in manifests, diagnostics, receipts, exceptions or diffs; no execution during plan |
| Lifecycle | first install, repeated apply, channel change, stop/restart, remove schedule, uninstall | one manager per job; stable storage and unaffected jobs untouched, jobs stop in reverse order, no accidental cascade or loss of data |
| Failure | missing manager, wrong account, foreign file/PID, bad marker, interrupted apply, control denied | fail closed, no standalone fallback, preserve prior generation, rollback or explicit recovery needed |
| Health | hung KB, warmup, PID turnover, stale/failed inbound, stale inbox lease | consecutive same-owner failures before intervention, no action on foreign services, degraded storage independent of text |
| Workshop | slow channel, optional/idle/active/absent mates, duplicate panes, orphan, stop | reuse defaults and bindings, no replay, no killing live mates as health repair, readiness separate from process life |
| E2E | install staged CLI, run actual foreground adapters on isolated ports, cron-run against synthetic job, exercise manager transaction twice | matching PIDs, compact health, no duplicate background spawn; test scheduler waits for long-lived worker |
| Regression | previous v1 and standalone, install, channel and Workshop suites | no forced migration, legacy plans keep their meaning, current public CLI compatible |

## Host gates (not satisfied by fakes)

In **disposable** Linux and macOS hosts only: start before interactive login,
verify actual job owners and fail/restart behavior, deliberate stop, no duplicate
scheduler after reboot, same-tick overlap, crash mid-apply, boot without external
mounts, credentials unavailable before unlock, FUSE remount + stale pane, tmux
reattach, no cross-mate read. Test both adapters with isolated providers. Confirm
selective updates do not interrupt a busy mate. On macOS test launchctl, macFUSE,
sandbox and privacy prompts on the native target; plist parsing is not sufficient.
Keep real external deliveries, billing and production cutover outside this suite.

## Repeatable checks

In a fresh checkout with the locked build dependencies installed, build core,
the Codex adapter and the FIT skill dependency first. Use an isolated temporary
directory, private tmux socket and a clean environment. No test needs a real
provider account.

1. Run `python3 -IB tests/scoped-health.py` for the confined-pane health path:
   synthetic host probes, a real loopback Channel, expired evidence, owner
   turnover, missing mounts, malformed responses and independent inbound health.
   Run `python3 -IB tests/service-deployment.py`. The matrix checks both
   adapters on both backends, manifest identity, strict input validation,
   deployment compensation at each activation step, timer drift, overlapping
   activations, initial storage delay, PID-based probe decisions, control
   commands and unchanged vs. partial deployment. Injected manager tests use a
   temporary fake OS directory; they never authorize host changes.
2. Run `python3 -IB tests/native-services.py` with `KA_TEST_INBOX_TOOLS`
   pointing to the pinned, verified tools in the lab. The Darwin-only sandbox
   check must run on Darwin. Run `python3 -IB tests/workshop-default-recovery.py`
   with tmux installed. It exercises both an empty foreground server and
   ordinary isolated servers, pause persistence, startup and duplicate guards.
3. In an empty staging root build the CLI and both daemon bundles. Run the
   Telegram and Lark adapter suites with `KA_TEST_TELEGRAM_BUNDLE` and
   `KA_TEST_LARK_BUNDLE` pointing to the staged artifacts. Include the
   Channel core, Workshop reliability, local cron, brief, component release
   and install-failure suites. Verify first-response timeout and later
   completion of the same probe, and do not let a failed poll discard a batch.
4. On an offline disposable guest create a synthetic unprivileged user, empty
   FTS5 store, provisioned inbox, optional non-default mate and one harmless
   every-minute job writing a sentinel under private state. Use a local mock
   HTTP provider for Telegram or a stub CLI returning valid empty Lark polls.
   Supply any mock endpoint only in the test harness, not production units.
   Boot the real manager as PID 1, check that the five foreground owners are
   nonzero and that three schedules are registered. Verify the sentinel,
   list the mount and attempt a **synthetic** write (must be denied).
   Terminate only the synthetic Channel process, wait for the manager's
   restart and assert its PID changes, the storage PID does not and the full
   health check returns to green. Check the real loaded units with doctor.
5. Before release separately exercise the privileged installer on disposable
   targets. Preview first, activate, reapply unchanged, compare running PIDs,
   update one schedule, verify no service restart, verify administrator denial,
   rollback on a failed activation and verify uninstall leaves private data.
   Neither manually loading generated manifests nor fake manager tests prove
   the host's authorization or rollback path. Do not run these steps on an
   active Workshop host as a substitute for a disposable lab.

## Evidence and limits of the Linux lab

* Offline QEMU, systemd as PID 1, actual foreground processes, loopback
  providers, compiled Channel bundles, FTS5-only retrieval and synthetic
  state. Both Channel kinds passed cold boot, timer sentinel, FUSE read-only
  check and isolated Channel crash/recovery. These boot fixtures loaded
  the generated jobs directly. The full Lark fixture also passed doctor.
* A separate disposable Linux guest ran the staged CLI from a non-root
  terminal using guest-only administrative authorization. With Lark, probe
  and one scheduled job it passed initial install, unchanged apply, a change
  only to the timer without Channel PID churn, doctor and uninstall with
  the private catalog retained. Failure compensation is covered by injected
  control failures; the real guest did not exercise every rollback point.
* Foreground tmux session recovery and intentional pause were also verified
  against a synthetic registration service. Real provider accounts, live
  delivery, privileged installation on macOS, and actual pre-login Mac
  storage/sandbox behavior are **not** implied by any of these results.
  FUSE read-only checks do not replace the independent cross-mate isolation
  suite on an OS that permits the required mount and namespace operations.
