#!/bin/bash
# kb-retrieval graceful stop. POSTs /api/shutdown; the daemon exits cleanly.
set -u
HOST="127.0.0.1"
ROOT="${KA_COMPONENT_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
CODE_ROOT="${KA_COMPONENT_CODE_ROOT:-$ROOT}"
export KA_COMPONENT_ROOT="$ROOT" KA_COMPONENT_CODE_ROOT="$CODE_ROOT"
export KA_DAEMON_DATA_DIR="${KA_DAEMON_DATA_DIR:-$ROOT}"
: "${KA_HOME:=$(cd "$ROOT/../../.." && pwd)}"
marker="${KA_CONFIG_DIR:-$KA_HOME/config}/native-services"
if [ -L "$marker" ] || { [ -e "$marker" ] && ! grep -Eq '^(systemd|launchd)$' "$marker"; }; then
  export KA_HOME
  exec python3 -I "$KA_HOME/shared/ops/native-services.py" stop kb
fi
source "$KA_HOME/shared/ops/common.sh"
PORT="$(ka_kb_retrieval_port)" || exit 2
# shellcheck source=daemon-process.sh
source "$CODE_ROOT/daemon-process.sh"
pid="$(kb_daemon_pid "$PORT" 2>/dev/null || true)"
r=$(ka_local_curl kb -sf --max-time 2 -X POST "http://$HOST:$PORT/api/shutdown" 2>/dev/null || true)
if [ -n "$r" ]; then
  echo "$r"
  if [ -n "$pid" ] && ! kb_wait_pid_exit "$pid" 50; then
    kb_stop_daemon_pid "$pid" || { echo '{"ok":false,"error":"daemon acknowledged shutdown but did not exit"}' >&2; exit 1; }
  fi
  rm -f "$KA_HOME/state/kb-retrieval-health"
  exit 0
fi
if [ -n "$pid" ]; then
  echo "warning: shutdown API unreachable; stopping validated daemon pid $pid" >&2
  kb_stop_daemon_pid "$pid" || { echo '{"ok":false,"error":"failed to stop unresponsive daemon"}'; exit 1; }
  rm -f "$KA_HOME/state/kb-retrieval-health"
  echo '{"ok":true,"shutting_down":true,"forced":true}'
  exit 0
fi
echo '{"ok":false,"error":"daemon not running or unreachable"}'
exit 1
