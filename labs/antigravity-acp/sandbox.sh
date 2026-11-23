#!/usr/bin/env bash
# Offline integration runner. The installation, homes, workspace and processes are disposable.
set -euo pipefail
pkg=$(cd "$(dirname "$0")" && pwd -P)
binary=$(realpath -- "${LAB_AGY:?absolute path to the verified, sandbox-only Google binary}")
test -f "$binary" && test -x "$binary"
test "$#" -gt 0 || exit 2
# No host home, /run, Telegram socket, provider credentials or outbound network.
# No mounting rootfs wholesale. Runtime/dependencies and the binary are read-only.
exec bwrap --unshare-all --die-with-parent --new-session --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run --tmpfs /home --dir /home/lab --tmpfs /work \
  --ro-bind "$pkg" /src --dir /tools --ro-bind "$binary" /tools/agy \
  --setenv HOME /home/lab --setenv PATH /usr/bin:/bin --setenv LANG C.UTF-8 \
  --setenv XDG_CONFIG_HOME /home/lab/.config --setenv XDG_STATE_HOME /home/lab/.local/state \
  --setenv LAB_AGY /tools/agy --setenv DAY_WEAVE_ACP_LAB offline --chdir /work -- "$@"
