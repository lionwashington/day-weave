#!/usr/bin/env bash
# Native ACP uses Workshop's subscription and native session store. Only this
# mate's view of the CLI settings is pinned; no OAuth data is copied or linked.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"
defaults="$here/../.default"
native="$(realpath -e "$defaults/profile/.gemini")"
view="$here/profile/.gemini"
[[ ${1:-} == acp && ${GEMINI_HOME:-} == "$view" ]]
exec /usr/bin/bwrap --die-with-parent --dev-bind / / \
    --bind "$native" "$view" \
    --ro-bind "$here/settings.json" "$view/antigravity-cli/settings.json" \
    -- "$defaults/peer" "$@"
