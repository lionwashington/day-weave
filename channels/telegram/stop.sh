#!/bin/bash
# telegram-channel graceful stop. POSTs /api/shutdown; daemon exits cleanly.
set -u
HOST="127.0.0.1"
ROOT="${KA_COMPONENT_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
CODE_ROOT="${KA_COMPONENT_CODE_ROOT:-$ROOT}"
export KA_COMPONENT_ROOT="$ROOT" KA_COMPONENT_CODE_ROOT="$CODE_ROOT"
export KA_DAEMON_DATA_DIR="${KA_DAEMON_DATA_DIR:-$ROOT}"
# Port = config.yaml channels.telegram.port (fall back to 9877 if absent).
: "${KA_HOME:=$(cd "$ROOT/../.." && pwd)}"
source "$KA_HOME/shared/ops/common.sh" || exit 1
if [ -e "${KA_CONFIG_DIR:-$KA_HOME/config}/native-services" ] || [ -L "${KA_CONFIG_DIR:-$KA_HOME/config}/native-services" ]; then
  export KA_HOME
  exec python3 -I "$KA_HOME/shared/ops/native-services.py" stop channel
fi
if [ -n "${KA_INBOX_SCOPED:-}" ] || { [ -f "${KA_CONFIG_DIR:-$KA_HOME/config}/copyparty-inbox.json" ] &&
   ! KA_HOME="$KA_HOME" python3 -I "$KA_HOME/shared/ops/copyparty-inbox.py" host; }; then
  echo "Use a host terminal outside Workshop or configure native services." >&2
  exit 78
fi
CONFIG_YAML="${KA_CONFIG:-${KA_CONFIG_DIR:-$KA_HOME/config}/config.yaml}"
PORT="$(awk -v kind=telegram '{match($0,/^ */);i=RLENGTH} i==0{k=$0;sub(/:.*/,"",k);gsub(/[ \t]/,"",k);c=(k=="channels")?1:0;s="";next} c&&i==2{k=$0;gsub(/^ +/,"",k);sub(/:.*/,"",k);gsub(/[ \t]/,"",k);s=k;next} c&&s==kind&&i>=4&&/port[ \t]*:/{v=$0;sub(/.*port[ \t]*:[ \t]*/,"",v);gsub(/[^0-9]/,"",v);if(v!=""){print v;exit}}' "$CONFIG_YAML" 2>/dev/null)"
[ -n "$PORT" ] || PORT="9877"
r=$(ka_local_curl channel -sf --max-time 2 -X POST "http://$HOST:$PORT/api/shutdown" 2>/dev/null || true)
if [ -n "$r" ]; then
  echo "$r"
  exit 0
fi
echo '{"ok":false,"error":"daemon not running or unreachable"}'
exit 1
