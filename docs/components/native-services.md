# Native infrastructure services

**New installations:** the [unified v2 design and operator guide](service-design.md)
includes Workshop, KB and scheduling. Review the [release gates](service-acceptance.md)
before activating it. The instructions below are **v1** and do not apply to
v2. Do not combine a hand-written marker, external keepalive, or the two sets
of units. Installing newer CLI code alone does not migrate an existing site.

## Legacy v1

One host, one service user, one owner for each process. `ka services render NEW_DIR`
generates **system** jobs for this account and installation, never installs them.
The service user must not be root. No background KA supervisor, sudo rules, access
tokens, runtime profiles or mate names are added to these files. Existing installs
stay standalone until explicitly switched.

| Role | Foreground process | Readiness |
| --- | --- | --- |
| serve | pinned Copyparty | owned PID, birth identity and loopback listener |
| mount | rclone WebDAV | owned PID and read-only mount |
| channel | Telegram or Lark from config.yaml | HTTP status PID equals manager PID |

Without `copyparty-inbox.json` only Channel is generated. Channel does not depend
on a healthy inbox for text. Mount waits for its own verified server before
authenticating; launchd does not promise ordering. System jobs retry on exit.
The Channel remains a single poller. Workshop, its sessions, KB, scheduling and
subscription accounts do not move under these jobs.

## Prepare on the destination host

1. Install matching published `ka` and `daemon` components, Python 3.11+, Node
   and the selected platform dependencies. Set the same absolute KA_HOME,
   KA_CONFIG_DIR, KA_STATE_DIR for generation and operation. Use canonical paths.
   When enabling the inbox follow [the provisioning steps](copyparty-inbox.md)
   through `init` only; **do not** run standalone `ensure`.
2. Linux needs systemd, bwrap and FUSE3 as described in the Linux guide. macOS
   needs an rclone build with macFUSE mount support (not an NFS emulation),
   macFUSE already approved by the operator, and `/usr/bin/sandbox-exec` for
   scoped panes. The latter is deprecated: availability must be tested on the
   actual OS. Missing isolation fails closed; do not relax host security or
   publish the all-mate mount. Use a native profile on Mac; Linux-only
   bind-mount profile wrappers are not translated.
3. As the service user, run `ka services render /absolute/new/staging-dir`.
   Inspect each job, including user, executable paths and environment. Repeat
   generation after changing paths or enabling/disabling the inbox. Never
   copy job files from one machine to another.
4. Schedule cutover outside Workshop. Retain the old artifacts and boot
   configuration. Pause any legacy keepalive/boot actions that own these
   three roles, stop the old Channel, then idle panes and old mount/server
   (`copyparty-inbox.py shutdown` for standalone Linux). Verify no live poller
   or mount conflicts. Preserve original data and local account files.

## Install reviewed jobs (host administrator)

Use **only** the rendered filenames; do not install a directory of unreviewed
user-writable files. Each label includes the service UID and a digest of KA_HOME.
As the service user first create a plain file `$KA_CONFIG_DIR/native-services`
containing exactly `systemd` (Linux) or `launchd` (macOS). Wrong values, missing
jobs and denied control requests must not fall back to detached processes.

- **Linux:** validate all units together with `systemd-analyze verify`. Install
  each as root:root 0644 under `/etc/systemd/system`. Run `systemctl daemon-reload`,
  then `systemctl enable --now <label>.service` in serve, mount, channel order.
  Do not enable a private mount namespace on the FUSE job.
- **macOS:** lint each plist with `plutil -lint`. Install each root:wheel 0644 at
  `/Library/LaunchDaemons/<label>.plist`. Use `launchctl bootstrap system
  /Library/LaunchDaemons/<label>.plist` for each job. This is the system domain
  with an explicit non-root UserName, not a login session or transient submit.
  For changes boot out the old job before bootstrapping its replacement.
  Check storage availability before login (including FileVault and TCC).

Run `ka services status` as the service user **on the host**. Then start Workshop
and check `ka channel status --json`: verify platform inbound progress separately
from `attachments.ready`. The probe is cached briefly. It checks server ownership,
read-only mount, disk reserve and live leases, not the exact remaining volume
quota. A stale view is listed under `unavailable`; relaunch just those mates
when idle. Never replay a message automatically.

`ka channel start|stop|restart` addresses only the managed Channel; `ka services
start|stop|restart ROLE` addresses a single job. Control requires existing OS
authorization. If denied, an administrator must perform that operation on the
host using the named OS job. No root KA execution. An explicit stop is temporary
(bootout on macOS), not a permanent disable.

## Acceptance and rollback

Run `python3 -IB tests/native-services.py` on both platforms and the Channel
tests with synthetic data. Validate on a disposable host before cutover: cold
boot before login, start twice, restart only Channel, verify stable storage
PIDs, send identical synthetic originals to two mates, verify byte hashes and
dedup, deny writes and sibling/private directory reads from **inside** each
pane. Stop storage and check text delivery and degraded status. Recover storage,
verify old leases fail, relaunch affected idle panes and retest. Linux tests and
plist parsing alone do not establish macOS compatibility.

Rollback in reverse role order after draining panes. Disable and stop only
these units (`systemctl disable --now`) or `launchctl bootout system/<label>`
and move the reviewed job files out of the auto-load directory. Reload systemd
if applicable. Only then remove the marker, restore the previous artifacts
and boot actions, and repeat acceptance. Retain accounts, volume and inbox
configuration. Standalone shared-inbox boot is Linux-only.
