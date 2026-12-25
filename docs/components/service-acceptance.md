# Service deployment: acceptance contract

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

### Full service-agent gate

Build the CLI and run `python3 -IB tests/service-agent.py`. On Linux the
launchd tests use synthetic plists, a simulated manager and a real Unix
stream; they do **not** prove launchd activation. On an isolated Mac also:

1. Run that suite as an ordinary user, then from a disposable Mac desktop
   run `python3 -IB tests/manual/launchd-agent-socket.py --execute`. This
   temporarily loads a unique user-domain listener, verifies the native
   activation ABI, ownership, mode, two connections and peer credentials,
   then unloads it. It neither enrolls an operator nor touches a KA socket.
2. In a disposable VM follow [full enrollment](service-agent.md) with two
   synthetic accounts. Test before login. Verify system socket peer UID 0,
   operator-only 0600 file, worker UID equal to the target, no reverse access.
   Check the limited profile cannot deploy and a modified plist is rejected.
3. With a harmless sentinel job, test idle timer pause/resume, refusal while
   running, one manual start and SIGTERM with schedule intact. Check no
   business replay on resume. Test each service and verify actual health.
4. Stage a changed Channel and KB, verify role-specific PID turnover,
   repeat unchanged, roll back and force a readiness failure. Verify recovery
   of the prior link, receipt and roster. Reboot and repeat status; revoke
   both endpoints and verify no access. Do not count a preview as a switch.

### Lark and original files

Run `pnpm --filter lark-channel test` and
`node --experimental-strip-types --test tests/channel-core/restart-fence.test.ts`.
The latter uses the real Python client and an isolated authenticated Unix
listener. Check refusal during a held batch, an active download and an upload,
a mismatched PID, detached mate work and auto-expiry. Verify reads still work
while mutating MCP and HTTP requests are refused, and that a failed notification
isn't reported as a successful broadcast. Test Lark target loss during download
and immediately after delivery, same-page duplicates and dormant group queues.
Force the state rename to fail, verify the cursor does not advance, repair the
fixture and check single delivery. Missing message IDs must not trigger a turn.
The socket release lab runs Lark under both manager doubles, including blocked
upgrades and automatic rollback. Test an explicit rollback with a stale but
responsive Channel, slow pre-control checks, and fleet upgrade → targeted
apply → rollback. A timeout after switching must retain the journal.

On a disposable host also check a long polling interval, the service user's
pre-login credentials, an explicit permission denial, and recovery without
advancing a pending cursor. Check the card, text fallback and a synthetic
file separately. Compare original bytes, then confirm no second delivery.
No external API permission can be certified by the local doubles.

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
