# Shared read-only attachment inbox (opt-in)

[Managed deployment](service-design.md) handles unattended Linux and macOS
boot. On macOS use a system LaunchDaemon and macFUSE, not Linux's standalone
process manager. Complete the host acceptance checks before enabling ingress.

The presence of `$KA_CONFIG_DIR/copyparty-inbox.json` selects this mode at Channel
and Workshop startup. Without it the original Telegram workspace and Lark
delivery paths are unchanged. Deploy matching Channel and Workshop code. Never
point a test at a running installation.

## Ownership and path contract

1. Telegram, Lark and WhatsApp download **original bytes** into a fresh private staging
   directory per file. Filenames are sanitized and given opaque unique prefixes.
   The daemon accepts only files it staged itself; it never imports a caller's
   arbitrary path. Platform download errors retain the text/partial-batch notice.
2. After numeric/sticky/broadcast routing, the daemon submits the same ordered
   batch separately for each live name through the official **u2c** client.
   A shared lock serializes up2k submissions. No WebDAV PUT/COPY ingestion.
   Upload exit alone is insufficient: re-open through the shared mount, compare
   SHA-256 and recheck the live view before dispatch. Remove transient downloads
   on completion, failure or route miss. No extra cache in the working tree.
3. One Copyparty process owns the indexed volume and one rclone WebDAV mount
   exposes it read-only, with disk VFS caching off. All recipients use the
   same volume; deduplication is managed by Copyparty, not by a second database.
   Logical names can count separately towards quotas even if their contents
   share storage. An unindexed hidden anchor keeps an empty inbox mounted after
   expiration. Never edit or prune the backing files from outside Copyparty.
4. Workshop wraps the entire pane, including the Codex App Server, in a Linux
   mount namespace. Only its channel subdirectory appears at
   `$KA_STATE_DIR/copyparty-inbox/view`. Use the **exact absolute path** in the
   incoming message. On macOS this is instead an explicitly scoped
   `view/<channel>/<filename>` path beneath the same read-only mount.
   Antigravity inline previews read from the daemon view;
   Codex localImage paths resolve inside the pane. Images can have previews;
   original PDF/Office/audio/opaque files are not converted. Sharing a cwd
   does not share an inbox. A mate can explicitly copy a file elsewhere for
   editing or retention. Never commit it to a public workspace.
5. The shared storage is outside Git. Account configuration, ingest staging,
   all-mate mount and backend are hidden from ordinary pane paths. This is
   protection from accidental cross-mate browsing and edits, **not** a security
   boundary against hostile processes running as the same OS user. Do not
   use this as multi-tenant isolation. External MCP clients outside the pane
   namespace cannot resolve these paths. Keep owner checks in place.

During a session switch, the private Channel queue holds references, not a
second copy. At release it checks the original mate, canonical view names,
live mount and files, including after a daemon restart. Old queues require
matching indexed paths in addition to their original file array; a path in
message metadata alone never grants inbox access. An unavailable batch is
not fed to a document converter or replayed as text. The Channel attempts
a resend notice to the verified source chat and continues with later entries.

## Returning an original

Copyparty owns inbound storage, quotas and retention. Returning files does
not create an outbox or re-import generated files into that volume.
All three adapters use the [same turn-bound sender](../../channels/core/src/outbound.ts).
It can read a named attachment from the current turn through the daemon's
inbox view, an allowed workspace file, or a verified image from the bound
Codex thread. It snapshots bytes and deduplicates identical content within
the turn, then asks the platform for an explicit receipt. This is not a
second persistent file store or cross-turn deduplication.

Telegram and linked-device WhatsApp (Baileys) can send bytes. The separate
WhatsApp Agent API adapter has no original sender. Lark's CLI needs a relative path:
the adapter writes a mode-0600 file in a fresh private temporary directory,
then attempts cleanup even on failure. An abrupt process kill can interrupt
cleanup. An unknown receipt is not a safe reason to retry automatically.

## Standard Linux deployment

Use Linux with Python 3.11+, Bubblewrap with user and mount namespaces,
FUSE3 and rclone. Use local persistent storage outside every project, not
a RAM disk or the mates' cloud workspace. Keep the program and provider
accounts separate. This feature is **not enabled by installation**.

- In an isolated Linux test runtime (or an approved, published release),
  place the [1.20.29 release](https://github.com/9001/copyparty/releases/tag/v1.20.29)
  `copyparty-sfx.py` as `$KA_HOME/lib/copyparty/copyparty.py` and the matching
  [official client](https://raw.githubusercontent.com/9001/copyparty/v1.20.29/bin/u2c.py)
  alongside it as `u2c.py`. The helper verifies pinned SHA-256s before use.
  Do not substitute an unverified download or silently upgrade.
- Review `config/copyparty-inbox.example.json`. Provision a local copy named
  `copyparty-inbox.json` in the active configuration directory. Standard deployment limits
  are 128 MiB per file, 4096 MiB logical volume, 10,000 files, 1024 MiB free
  space reserve and 30 days TTL. Adjust to fit the host. The reserve and
  quotas are ingestion guards, not a hard OS disk quota for temporary files,
  metadata or other writers. Keep headroom for transport staging. Empty files
  are rejected; at most 20 members per delivery. Use an isolated filesystem
  quota when a hard disk ceiling is required.
- As the service user run `python3 -I "$KA_HOME/shared/ops/copyparty-inbox.py" init`.
  This provisions local 0600 service credentials under
  `$KA_STATE_DIR/copyparty-inbox/private/accounts.conf`; never export, log or
  commit them. Re-running init retains them. Keep the entire private directory
  out of project backups. Set identical KA_HOME, KA_CONFIG_DIR, KA_STATE_DIR
  for both services, Channel and Workshop.
- On a new host install the matching published KA code and Channel bundles
  first. After staging the two pinned binaries as above, run the following as
  the unprivileged service user **outside Workshop**. The installer ships the
  [default profile](../../config/copyparty-inbox.example.json) but never
  enables it or replaces a local profile automatically. Use a new host's
  own service credentials, not another machine's data directory.

  ```bash
  set -eu
  ka_root="${KA_HOME:-$HOME/.knowledge-assistant}"
  cfg="${KA_CONFIG_DIR:-$ka_root/config}"
  helper="$ka_root/shared/ops/copyparty-inbox.py"
  cp -n "$cfg/copyparty-inbox.example.json" "$cfg/copyparty-inbox.json"
  python3 -I "$helper" init
  python3 -I "$helper" ensure
  python3 -I "$helper" status
  ka channel start
  ka workshop start
  ```

- Standalone Linux boot contract (no native-services marker): run `ka channel start` before Workshop as the same
  account from a persistent service that allows child processes to survive.
  It calls `ensure` on start/restart: serialize starts, verify the Copyparty
  loopback listener belongs to the recorded process, then start the read-only
  rclone mount. Repeated starts reuse both PIDs. This is startup, **not** a
  continuous watchdog. Do not add a second supervisor or run the low-level
  `serve`/`mount` commands in parallel. No extra account subscription.
  If storage fails, text still works; a healthy Channel alone is insufficient.
- Upgrading an existing host: pause ingress during cutover, run `init`,
  `ensure`, `status` as above, **restart** the Channel instead of merely starting
  it, then restart live mates one at a time (operator last). Check inbound
  polling and online/alive state. Confirm the read-only view inside each
  pane, deliver synthetic identical originals to two mates, verify their
  hashes, physical deduplication and absence of workspace copies. On failure,
  stop the rollout. Do not send personal files as test data.
- A file may expire while a long task is running. Retain needed documents
  explicitly; TTL is **not** a task lease. The channel reports publication
  failure to the originating chat rather than giving out a cache path. A
  partial upload may remain subject to server cleanup. No automatic replay.
  After an unclean kill, audit stale staging directories under `private/spool`
  while delivery is stopped; normal returns clean these automatically.
- Mount unavailable at pane startup: text-only view. A stale mount must not
  accept new attachments. After remounting, relaunch affected mates to bind
  the new view. Losing the shared mount is different from a normal expired
  file. If bubblewrap or secure provisioning itself fails, do not start an
  unprotected pane.
- Rollback: stop ingress and the affected panes, run `shutdown` (mount first,
  then server), disable the opt-in file, then restart the previous delivery mode.
  Retain storage and account files for recovery. No migration or deletion of
  legacy caches. Previously issued inbox paths require the corresponding mount.

## Antigravity profile compatibility

Use the official shared launcher directly for standard mates. If a mate needs
a private read-only settings overlay on a shared native profile, the optional
[profile-peer.sh](../../workshop/ops/runtimes/antigravity/bin/profile-peer.sh)
is the canonical per-mate `peer` template. For this exact executable template
only, the inbox launcher combines the existing profile, read-only settings and
inbox mounts in a single namespace. This avoids nested user namespaces on
restricted Linux hosts. The mate's settings link must already point to its
own settings file. Versioned sibling launch directories selected by symlink are supported;
targets outside the launch root are rejected. Custom launchers are not replaced. Never copy OAuth state,
change namespace policy or remove the subscription preflight to make it start.
Verify the native ACP child and the host, not just the outer pane.

## Verification

`python3 tests/manual/copyparty-e2e.py /path/to/verified-tools` exercises the
real pinned server, upload client, two pane namespaces, live rclone mount,
mocked Telegram and Lark, both request adapters, and fault recovery. A private
tmux server also checks Codex lock ownership across two launches, rejects a
stop for the wrong pane and verifies that a sibling stays alive. Use a
writable disk-backed temporary parent for the tools directory. Optionally
provide KA_TEST_TELEGRAM_BUNDLE and KA_TEST_LARK_BUNDLE to exercise packaged
daemons. The final executable in each test pane is a deterministic probe:
no real chat, subscription or production credentials. Run the Channel and
Workshop regressions in an isolated test namespace as well.
