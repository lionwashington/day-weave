#!/bin/bash
# whatsapp-channel status check. Returns exit 0 + JSON if alive, exit 1 if dead.
set -u
HOST="127.0.0.1"
ROOT="${KA_COMPONENT_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
CODE_ROOT="${KA_COMPONENT_CODE_ROOT:-$ROOT}"
export KA_COMPONENT_ROOT="$ROOT" KA_COMPONENT_CODE_ROOT="$CODE_ROOT"
export KA_DAEMON_DATA_DIR="${KA_DAEMON_DATA_DIR:-$ROOT}"
# Port = config.yaml channels.whatsapp.port (fall back to 9875 if absent).
: "${KA_HOME:=$(cd "$ROOT/../.." && pwd)}"
source "$KA_HOME/shared/ops/common.sh" || exit 1
[ "$(ka_channel_kind)" = whatsapp ] || { echo "Inactive channel" >&2; exit 1; }
PORT="$(ka_channel_port)" || exit 1
r=$(ka_local_curl channel -sf --max-time 2 "http://$HOST:$PORT/api/status" 2>/dev/null || true)
if [ -n "$r" ]; then
  echo "$r"
  exit 0
fi
echo '{"ok":false,"error":"daemon not running"}'
exit 1
