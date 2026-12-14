#!/bin/bash
# ops/kb/distill-bg.sh — start a background /kb distill through the configured runtime
# Opus process. Returns immediately after spawning the worker; the worker
# writes status to ~/.knowledge-assistant/state/distill-current.json and a
# per-run log to ~/.knowledge-assistant/state/distill-<timestamp>.log.
#
# Usage:
#   ka kb distill --background --jsonl <abs path> [--session-id <uuid>] [--dry-run]
#
# Snapshot enforcement (race condition guard):
#   Captures the jsonl's current byte size + last-entry-uuid before spawning.
#   The worker passes --upper-offset <snapshot> to ka-jsonl-reader so any
#   messages appended to the jsonl after the snapshot are left for the next
#   distill run.
#
# Exit codes:
#   0 — worker spawned successfully (foreground returns; worker continues)
#   1 — argument error
#   2 — file/env error (jsonl missing, can't write state dir, etc.)

set -euo pipefail
umask 077
: "${KA_HOME:=$HOME/.knowledge-assistant}"
source "$KA_HOME/shared/ops/common.sh"

# Resolve the headless executor from the typed config reader unless explicitly
# overridden for an experiment. Export it so the detached worker inherits it.
if [ -z "${KA_DISTILL_RUNTIME:-}" ]; then
    _config_cli="$KA_HOME/kb/core/dist/config-cli.js"
    if [ -f "$_config_cli" ]; then
        KA_DISTILL_RUNTIME="$(node "$_config_cli" distill-runtime 2>/dev/null || true)"
    fi
fi
export KA_DISTILL_RUNTIME="${KA_DISTILL_RUNTIME:-cc}"

JSONL=""
SESSION_ID=""
DRY_RUN=0
# Workspace the distiller runs in. Resolved (unless WORKSPACE_CWD is set in the env)
# from the user's config.yaml — an explicit `workspace_path`, else the parent of
# `knowledge_base_path` (the KB lives at <workspace>/memory/). Mirrors core's config.ts
# resolution and keeps NO hardcoded path in the repo (the real value is the user's local
# config). The literal placeholder is only a last resort when config can't be read.
# NB: pure sed + shell (no python heredoc inside $() — that breaks macOS' /bin/bash 3.2).
_ka_config="${KA_CONFIG:-$KA_CONFIG_DIR/config.yaml}"
if [ -z "${WORKSPACE_CWD:-}" ] && [ -f "$_ka_config" ]; then
    _read_cfg() {  # $1=key → first value, trailing space stripped
        sed -n "s/^[[:space:]]*$1[[:space:]]*:[[:space:]]*//p" "$_ka_config" | head -1 | sed 's/[[:space:]]*$//'
    }
    _ws="$(_read_cfg workspace_path)"; _ws="${_ws#\"}"; _ws="${_ws%\"}"
    if [ -z "$_ws" ]; then
        _kb="$(_read_cfg knowledge_base_path)"; _kb="${_kb#\"}"; _kb="${_kb%\"}"; _kb="${_kb%/}"
        [ -n "$_kb" ] && _ws="$(dirname "$_kb")"
    fi
    case "$_ws" in "~") _ws="$HOME" ;; "~/"*) _ws="$HOME/${_ws#\~/}" ;; esac
    [ -n "$_ws" ] && WORKSPACE_CWD="$_ws"
fi
WORKSPACE_CWD="${WORKSPACE_CWD:-$HOME/workspace/your-workspace}"

usage() {
    cat <<EOF
ka kb distill — spawn the configured background distiller

USAGE
    ka kb distill [--background] [--jsonl <abs path>] [--session-id <uuid>] [--dry-run]

FLAGS
    --jsonl <path>        Legacy recovery only (scheduled turns need no transcript)
    --session-id <uuid>   Override (default: derive from jsonl filename)
    --dry-run             Print the planned spawn but do not actually spawn
    -h, --help            Show this help

OUTPUT (stdout, single line)
    distill-bg: pid=<N> log=<path> status=<state-file> snapshot=<bytes>
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --jsonl|--session-id) [[ -n "${2:-}" && "$2" != -* ]] || ka_usage_error kb ;;
    esac
    case "$1" in
        --jsonl)        JSONL="${2:?--jsonl requires value}"; shift 2 ;;
        --session-id)   SESSION_ID="${2:?--session-id requires value}"; shift 2 ;;
        --dry-run)      DRY_RUN=1; shift ;;
        -h|--help)      usage; exit 0 ;;
        *) ka_usage_error kb ;;
    esac
done

ka_kb_enabled && [ ! -f "$KA_STATE_DIR/paused" ] || { log_err "KB paused or disabled"; exit 2; }
export KA_DISTILL_SOURCE=legacy
if [ -z "$JSONL" ]; then
    [ -z "$SESSION_ID" ] || { log_err "--session-id requires --jsonl"; exit 2; }
    TURN_CLI="$KA_HOME/kb/core/dist/capture-turn-cli.js"
    KA_DISTILL_SOURCE="$(node "$TURN_CLI" source)" || exit 2
fi
if [ "$KA_DISTILL_SOURCE" = turns ]; then
    SESSION_ID="mate-turns"
else
# Scheduled runtime-neutral distillation has no interactive caller to provide a
# transcript path. Resolve the canonical main session recorded by Workshop.
# Explicit --jsonl always wins and remains useful for recovery/debug runs.
if [ -z "$JSONL" ]; then
    case "$KA_DISTILL_RUNTIME" in
        codex)
            _thread_file="$KA_STATE_DIR/codex-app-servers/main.thread"
            _thread_id="$(tr -d '[:space:]' < "$_thread_file" 2>/dev/null || true)"
            [ -n "$_thread_id" ] || { log_err "canonical Codex main thread not found: $_thread_file"; exit 2; }
            JSONL="$(find "${CODEX_HOME:-$HOME/.codex}/sessions" -type f -name "*${_thread_id}*.jsonl" -print 2>/dev/null | head -1)"
            SESSION_ID="${SESSION_ID:-$_thread_id}"
            ;;
        cc)
            _lead_file="$KA_STATE_DIR/lead-session.id"
            _lead_id="$(tr -d '[:space:]' < "$_lead_file" 2>/dev/null || true)"
            [ -n "$_lead_id" ] || { log_err "canonical Claude lead session not found: $_lead_file"; exit 2; }
            JSONL="$(find "$HOME/.claude/projects" -type f -name "${_lead_id}.jsonl" -print 2>/dev/null | head -1)"
            SESSION_ID="${SESSION_ID:-$_lead_id}"
            ;;
        *) log_err "unsupported distill runtime: $KA_DISTILL_RUNTIME"; exit 2 ;;
    esac
fi
[ -n "$JSONL" ] || { log_err "canonical $KA_DISTILL_RUNTIME transcript file not found"; exit 2; }
[ -f "$JSONL" ] || { log_err "jsonl not found: $JSONL"; exit 2; }

# Derive session_id from jsonl filename if not given.
if [ -z "$SESSION_ID" ]; then
    SESSION_ID="$(basename "$JSONL" .jsonl)"
fi

fi
STATE_DIR="$KA_STATE_DIR"
if [ "$DRY_RUN" -eq 0 ]; then
    mkdir -p "$STATE_DIR" || { log_err "cannot create $STATE_DIR"; exit 2; }
    # The detached worker inherits the open file description. The OS releases
    # the lock on exit, even after SIGKILL (Linux and macOS, no flock(1)).
    exec 8>>"$STATE_DIR/distill-worker.lock"
    python3 -c 'import fcntl
try: fcntl.flock(8, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError: raise SystemExit(1)' || { log_err "another distill is active or lock unavailable"; exit 2; }
fi

# Log rotation: each real background distill leaves a distill-<ts>.log. Dry-run
# must remain strictly read-only and therefore skips pruning.
if [ "$DRY_RUN" -eq 0 ]; then
    # Keep the newest 30. `|| true` keeps a first-ever empty state dir safe
    # under pipefail.
    { ls -1t "$STATE_DIR"/distill-*.log 2>/dev/null || true; } | tail -n +31 | while IFS= read -r old_log; do
        rm -f "$old_log"
    done
fi

# Refuse to spawn if a worker is already running.
STATUS_FILE="$STATE_DIR/distill-current.json"
if [ -f "$STATUS_FILE" ]; then
    EXISTING_STATUS="$(awk -F'"' '/"status":/ {print $4; exit}' "$STATUS_FILE" 2>/dev/null || true)"
    EXISTING_PID="$(awk -F'[:,]' '/"pid":/ {gsub(/[^0-9]/, "", $2); print $2; exit}' "$STATUS_FILE" 2>/dev/null || true)"
    if [ "${EXISTING_STATUS:-}" = "running" ] && [ -n "${EXISTING_PID:-}" ] && kill -0 "$EXISTING_PID" 2>/dev/null; then
        log_err "another distill worker is already running (pid=$EXISTING_PID, status=running)"
        log_err "wait for it to finish, or check $STATUS_FILE"
        exit 2
    fi
fi

if [ "$KA_DISTILL_SOURCE" = turns ]; then
    SNAPSHOT_LINE="$(printf '0\t\t0')"
else
# Locate ka-jsonl-reader CLI bundle. Core CLI bundle (self-contained tsup output, deployed verbatim to /kb/core/dist).
# layout) or kb/core/dist (repo layout) — try both.
if [ "$KA_DISTILL_RUNTIME" = "codex" ]; then
    JSONL_READER="$KA_HOME/kb/core/dist/codex-rollout-reader-cli.js"
    [ -f "$JSONL_READER" ] || JSONL_READER="$KA_HOME/kb/adapter-codex/dist/rollout-reader-cli.js"
else
    JSONL_READER="$KA_HOME/kb/core/dist/jsonl-reader-cli.js"
fi
[ -f "$JSONL_READER" ] || { log_err "jsonl-reader bundle missing — run './install.sh --only core-cli' (or 'pnpm --filter @ka/core build' in repo) ($JSONL_READER)"; exit 2; }

# Capture snapshot via the lightweight --format snapshot path (no message body)
# and parse the three progress fields via Node (jq may not be installed).
if [ "$KA_DISTILL_RUNTIME" = codex ]; then
    # Per-turn capture metadata supplies the bounded work set. Counting every
    # message in a multi-GB append-only rollout is unrelated to distill progress.
    SNAPSHOT_LINE="$(node -e 'process.stdout.write(`${require("fs").statSync(process.argv[1]).size}\t\t0`)' "$JSONL")"
else
SNAPSHOT_LINE="$(node "$JSONL_READER" --jsonl "$JSONL" --format snapshot 2>/dev/null \
    | node -e 'let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>{try{const j=JSON.parse(d); process.stdout.write(`${j.progress.offset}\t${j.progress.lastEntryUuid}\t${j.progress.messageCount}`)}catch{process.exit(2);}})' || true)"
fi

fi
if [ -z "$SNAPSHOT_LINE" ]; then
    log_err "failed to capture snapshot from $JSONL"
    exit 2
fi
SNAPSHOT_OFFSET="$(printf '%s' "$SNAPSHOT_LINE" | cut -f1)"
SNAPSHOT_UUID="$(printf '%s' "$SNAPSHOT_LINE" | cut -f2)"
SNAPSHOT_COUNT="$(printf '%s' "$SNAPSHOT_LINE" | cut -f3)"

TIMESTAMP_FILE="$(date -u +%Y%m%dT%H%M%SZ)"
TIMESTAMP_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
LOG_PATH="$STATE_DIR/distill-${TIMESTAMP_FILE}.log"

WORKER="$KA_KB_DIR/distill-bg-worker.sh"
[ -f "$WORKER" ] || { log_err "worker missing: $WORKER"; exit 2; }

if [ "$DRY_RUN" -eq 1 ]; then
    if [ "$KA_DISTILL_SOURCE" = turns ]; then
        printf 'distill-bg dry-run: source=turns runtime=%s\n' "$KA_DISTILL_RUNTIME"
        exec node "$TURN_CLI" status --json
    fi
    cat <<EOF
distill-bg dry-run:
  source=$KA_DISTILL_SOURCE
  jsonl=$JSONL
  session_id=$SESSION_ID
  snapshot.offset=$SNAPSHOT_OFFSET
  snapshot.uuid=$SNAPSHOT_UUID
  snapshot.count=$SNAPSHOT_COUNT
  log_path=$LOG_PATH
  state_file=$STATUS_FILE
  worker=$WORKER
  runtime=$KA_DISTILL_RUNTIME
  workspace_cwd=$WORKSPACE_CWD
EOF
    exit 0
fi

# Write initial status (pid filled by worker once it starts).
cat > "$STATUS_FILE" <<EOF
{
  "pid": null,
  "start_time": "$TIMESTAMP_ISO",
  "status": "starting",
  "raw_added": null,
  "conversations_updated": null,
  "topics_updated": null,
  "snapshot_offset": $SNAPSHOT_OFFSET,
  "snapshot_uuid": "$SNAPSHOT_UUID",
  "snapshot_count": $SNAPSHOT_COUNT,
  "session_id": "$SESSION_ID",
  "jsonl_path": "$JSONL",
  "log_path": "$LOG_PATH",
  "workspace_cwd": "$WORKSPACE_CWD",
  "source": "$KA_DISTILL_SOURCE",
  "runtime": "$KA_DISTILL_RUNTIME"
}
EOF

# Spawn worker fully detached. Redirect stdin from /dev/null so the worker
# doesn't inherit the parent's stdin.
nohup "$WORKER" \
    --jsonl "$JSONL" \
    --session-id "$SESSION_ID" \
    --snapshot-offset "$SNAPSHOT_OFFSET" \
    --snapshot-uuid "$SNAPSHOT_UUID" \
    --snapshot-count "$SNAPSHOT_COUNT" \
    --log-path "$LOG_PATH" \
    --status-file "$STATUS_FILE" \
    --workspace-cwd "$WORKSPACE_CWD" \
    </dev/null >/dev/null 2>&1 &
WORKER_PID=$!

# Only the worker publishes its pid and running state; a parent-side
# read/modify/write here races fast no-op workers.
# Bounded startup handshake. A missing runtime adapter, bad shebang, or other
# preflight failure must be reported now instead of leaving stale `running`
# state for every later scheduled run.
WORKER_STATUS="starting"
for _ in $(seq 1 60); do
    WORKER_STATUS="$(awk -F'"' '/"status":/ {print $4; exit}' "$STATUS_FILE" 2>/dev/null || true)"
    [ "$WORKER_STATUS" != "starting" ] && break
    kill -0 "$WORKER_PID" 2>/dev/null || break
    sleep 0.05
done
if [ "$WORKER_STATUS" = "starting" ]; then
    node -e '
const fs = require("fs");
const f = process.argv[1];
const j = JSON.parse(fs.readFileSync(f, "utf8"));
Object.assign(j, {status: "failed", exit_code: 78, end_time: new Date().toISOString(), parse_tier: null, parse_notes: "distill worker exited before startup handshake"});
fs.writeFileSync(f, JSON.stringify(j, null, 2));
' "$STATUS_FILE"
    log_err "distill worker exited before startup handshake (pid=$WORKER_PID)"
    exit 2
fi

printf 'distill-bg: pid=%s log=%s status=%s snapshot=%s\n' \
    "$WORKER_PID" "$LOG_PATH" "$STATUS_FILE" "$SNAPSHOT_OFFSET"
