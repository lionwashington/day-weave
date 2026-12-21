#!/bin/bash
# kb-retrieval status. Exit 0 + JSON if alive, exit 1 if down.
set -u
HOST="127.0.0.1"
ROOT="${KA_COMPONENT_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
CODE_ROOT="${KA_COMPONENT_CODE_ROOT:-$ROOT}"
export KA_COMPONENT_ROOT="$ROOT" KA_COMPONENT_CODE_ROOT="$CODE_ROOT"
export KA_DAEMON_DATA_DIR="${KA_DAEMON_DATA_DIR:-$ROOT}"
: "${KA_HOME:=$(cd "$ROOT/../../.." && pwd)}"
source "$KA_HOME/shared/ops/common.sh"
PORT="$(ka_kb_retrieval_port)" || exit 2
r=$(ka_local_curl kb -sf --max-time 2 "http://$HOST:$PORT/api/status" 2>/dev/null || true)
if [ -n "$r" ]; then
  echo "$r"
  exit 0
fi
echo '{"ok":false,"error":"daemon not running"}'
exit 1
