#!/bin/bash
# An inject-prompt job must not report success when no configured pane exists.
set -euo pipefail

REPO="${REPO:-/repo}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/logs"

cat > "$TMP/cron.yaml" <<'EOF'
version: 1
jobs:
  - name: missing-pane
    schedule: "daily 07:00"
    kind: inject-prompt
    command: "/daily-brief"
    enabled: true
EOF

# Only config-cli should report a target; an empty runtime status has no route.
cat > "$TMP/bin/node" <<'EOF'
#!/bin/bash
case "$1" in */config-cli.js) printf '%s\n' main ;; esac
EOF
chmod +x "$TMP/bin/node"

set +e
ln -s /bin/false "$TMP/bin/curl"
out="$(HOME="$TMP" NVM_DIR="$TMP/nvm" TMUX_BIN=/bin/false KA_CRON_LOCK_DIR="$TMP/locks" PATH="$TMP/bin:$PATH" KA_HOME="$REPO" KA_CRON_CONFIG="$TMP/cron.yaml" \
  KA_CRON_LOG_DIR="$TMP/logs" bash "$REPO/cron/ops/cron-run.sh" missing-pane --foreground 2>&1)"
rc=$?
set -e

[ "$rc" -ne 0 ] || { echo "FAIL: missing pane was reported as success"; echo "$out"; exit 1; }
echo "$out" | grep -q "no pane resolved" || { echo "FAIL: missing-pane diagnostic absent"; echo "$out"; exit 1; }
echo "18-cron-inject-failure OK"
