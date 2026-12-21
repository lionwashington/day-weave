#!/bin/bash
set -euo pipefail
ROLLOUT_THREAD="${KA_CODEX_ROLLOUT_THREAD:-}"
unset KA_CODEX_ROLLOUT_THREAD

# The inbox launcher execs bwrap, which remains the verified pane group
# leader. Never accept a PID outside this group or forward it to nested jobs.
INSTANCE_PID=$$
PRIVATE_APP_SOCKET=''
if [ -n "${KA_INBOX_PANE_LEADER:-}" ]; then
    [[ "$KA_INBOX_PANE_LEADER" =~ ^[1-9][0-9]*$ ]] &&
        [ "$KA_INBOX_PANE_LEADER" = "$(ps -o pgid= -p "$$" | tr -d ' ')" ] || {
        echo '[start-pane] invalid inbox process group' >&2
        exit 1
    }
    INSTANCE_PID="$KA_INBOX_PANE_LEADER"
    unset KA_INBOX_PANE_LEADER
fi

PANE_NAME="${1:?pane name required}"
EXPECTED_CWD="${2:?expected cwd required}"
shift 2

: "${KA_HOME:=$HOME/.knowledge-assistant}"
source "$KA_HOME/shared/ops/common.sh"

if [ "$PWD" != "$EXPECTED_CWD" ]; then
    cd "$EXPECTED_CWD" || {
        echo "[start-pane:$PANE_NAME] FATAL: cannot cd to $EXPECTED_CWD"
        exec "${SHELL:-/bin/zsh}" -l
    }
fi

ENV_FILE="$KA_PANES_DIR/$PANE_NAME.env"
if [ -f "$ENV_FILE" ]; then
    set -a
    # shellcheck disable=SC1090
    source "$ENV_FILE"
    set +a
fi

for _ in $(seq 1 20); do
    if command -v codex >/dev/null 2>&1; then break; fi
    sleep 0.5
done
if ! command -v codex >/dev/null 2>&1; then
    echo "[start-pane:$PANE_NAME] ERROR: codex not on PATH; dropping to shell"
    exec "${SHELL:-/bin/zsh}" -l
fi

# Resolve once: an installer may replace the public symlink while this pane
# boots. Both processes must execute the same selected release.
CODEX_LAUNCH_BIN="$(node -e 'process.stdout.write(require("fs").realpathSync(process.argv[1]))' "$(command -v codex)")" || exit 1
CODEX_LAUNCH_VERSION="$("$CODEX_LAUNCH_BIN" --version)" || { echo "[start-pane:$PANE_NAME] ERROR: selected Codex executable failed its version check" >&2; exit 1; }
[[ "$CODEX_LAUNCH_VERSION" =~ ^codex-cli[[:space:]][0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || { echo "[start-pane:$PANE_NAME] ERROR: selected Codex executable returned an invalid version" >&2; exit 1; }

set_tui_state() {
    [ -n "${TMUX_PANE:-}" ] || return 0
    "${TMUX_BIN:-tmux}" set-option -p -t "$TMUX_PANE" @ka_codex_tui_state "$1" 2>/dev/null || true
}
set_tui_state starting
if [ -n "${TMUX_PANE:-}" ]; then
    "${TMUX_BIN:-tmux}" set-option -p -t "$TMUX_PANE" @ka_codex_version "${CODEX_LAUNCH_VERSION#codex-cli }" 2>/dev/null || true
fi

# Workshop owns both processes for a Codex mate. The App Server is a sidecar
# bound to a per-mate loopback WebSocket; the TUI and Channel daemon are clients. The
# registrar retries while the pane is alive so a later Channel start/restart is
# healed without letting Channel read workshop.yaml or spawn runtime processes.
SOCKET_DIR="$KA_STATE_DIR/codex-app-servers"
mkdir -p "$SOCKET_DIR"
chmod 700 "$SOCKET_DIR" 2>/dev/null || true
# Registration follows Workshop's channel mapping. An optional main:true entry
# may have any pane name but uses "main" only as its Channel alias.
RUNTIME_NAME="${KA_CHANNEL:-$PANE_NAME}"
SAFE_NAME="$(printf '%s' "$RUNTIME_NAME" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]//g')"
[ -n "$SAFE_NAME" ] || SAFE_NAME="main"
SERVER_LOG="$SOCKET_DIR/$SAFE_NAME.log"
KA_CODEX_INSTANCE="$(node -p 'require("crypto").randomUUID()')"
export KA_CODEX_INSTANCE
printf '[start-pane:%s] selected %s\n' "$PANE_NAME" "$CODEX_LAUNCH_VERSION" >> "$SERVER_LOG"
INSTANCE_LOCK_DIR="$SOCKET_DIR/$SAFE_NAME.instance.lock"
INSTANCE_OWNER_FILE="$INSTANCE_LOCK_DIR/pid"
PORT_LOCK_DIR="$SOCKET_DIR/.port-allocation.lock"
PORT_LOCK_HELD=0
APP_SERVER_PID=""
REGISTRAR_PID=""
INSTANCE_LOCK_HELD=0

release_port_lock() {
    if [ "$PORT_LOCK_HELD" = "1" ]; then
        rm -f "$PORT_LOCK_DIR/pid"
        rmdir "$PORT_LOCK_DIR" 2>/dev/null || true
        PORT_LOCK_HELD=0
    fi
}

cleanup() {
    release_port_lock
    [ "$INSTANCE_LOCK_HELD" = "1" ] || return 0
    [ -n "$REGISTRAR_PID" ] && kill "$REGISTRAR_PID" 2>/dev/null || true
    [ -n "$REGISTRAR_PID" ] && wait "$REGISTRAR_PID" 2>/dev/null || true
    ka_local_curl channel -sf -X DELETE -H "x-workshop-generation: $KA_CODEX_INSTANCE" "http://127.0.0.1:${KA_CHANNEL_PORT:-9877}/api/runtimes/codex/$SAFE_NAME" >/dev/null 2>&1 || true
    [ -n "$APP_SERVER_PID" ] && kill "$APP_SERVER_PID" 2>/dev/null || true
    [ -n "$APP_SERVER_PID" ] && wait "$APP_SERVER_PID" 2>/dev/null || true
    if [ -n "${PRIVATE_APP_SOCKET:-}" ] && [ -S "$PRIVATE_APP_SOCKET" ]; then rm -f "$PRIVATE_APP_SOCKET"; fi
    rm -f "$INSTANCE_OWNER_FILE"
    rmdir "$INSTANCE_LOCK_DIR" 2>/dev/null || true
}
trap cleanup EXIT INT TERM HUP

# A Codex runtime name owns one App Server + registrar pair. Keep an atomic
# directory lock for the wrapper's entire lifetime so a stale/orphaned pane
# cannot race a new pane and replace the Channel target during an active turn.
# A SIGKILL can leave the directory behind; reclaim it only when its recorded
# owner process no longer exists.
for _ in 1 2 3; do
    if mkdir "$INSTANCE_LOCK_DIR" 2>/dev/null; then
        chmod 700 "$INSTANCE_LOCK_DIR" 2>/dev/null || true
        printf '%s\n' "$INSTANCE_PID" > "$INSTANCE_OWNER_FILE"
        chmod 600 "$INSTANCE_OWNER_FILE" 2>/dev/null || true
        INSTANCE_LOCK_HELD=1
        break
    fi
    existing_owner="$(cat "$INSTANCE_OWNER_FILE" 2>/dev/null || true)"
    if [[ "$existing_owner" =~ ^[0-9]+$ ]] && kill -0 "$existing_owner" 2>/dev/null; then
        echo "[start-pane:$PANE_NAME] ERROR: Codex runtime '$SAFE_NAME' already has an active pane instance (pid=$existing_owner)" >&2
        exit 1
    fi
    rm -f "$INSTANCE_OWNER_FILE"
    rmdir "$INSTANCE_LOCK_DIR" 2>/dev/null || true
done
[ "$INSTANCE_LOCK_HELD" = "1" ] || { echo "[start-pane:$PANE_NAME] ERROR: cannot acquire Codex runtime instance lock for '$SAFE_NAME'" >&2; exit 1; }

# The legacy Telegram MCP may use the same bot identity as Channel and race its
# getUpdates consumer. Replace that one transport with a disabled valid stdio
# entry for both App Server and remote TUI invocations; the user's Codex
# configuration is untouched. Explicitly attach a tool-only Channel connection.
# It carries the
# runtime's real identity for reply/send_to_channel, but is excluded from inbound
# fanout because Codex receives inbound messages through the App Server bridge.
# The TUI also loads MCP configuration during its own bootstrap even though it
# connects to an external App Server.
CHANNEL_KIND="${KA_CHANNEL_KIND:-telegram}"
CHANNEL_PORT="${KA_CHANNEL_PORT:-$(ka_channel_port)}"
CHANNEL_MCP_SERVER="${CHANNEL_KIND}-channel"
CHANNEL_MCP_URL="http://127.0.0.1:${CHANNEL_PORT}/mcp?name=${SAFE_NAME}&mode=tools"
CODEX_MCP_OVERRIDES=(
    -c 'mcp_servers.telegram.command="/usr/bin/true"'
    -c 'mcp_servers.telegram.args=[]'
    -c 'mcp_servers.telegram.enabled=false'
)
if ka_private_auth; then
    managed_mcp="$(node "$KA_SHARED_DIR/local-client.mjs" codex "$CHANNEL_KIND" "$SAFE_NAME" "$CODEX_LAUNCH_BIN")" || exit 1
    while IFS= read -r override; do [ -n "$override" ] || continue; CODEX_MCP_OVERRIDES+=(-c "$override"); done <<< "$managed_mcp"
else
    CODEX_MCP_OVERRIDES+=(-c "mcp_servers.$CHANNEL_MCP_SERVER.url=\"$CHANNEL_MCP_URL\"")
fi
# Resolve the explicit mate model as the sidecar startup default (never a Channel turn override).
if [ -f "$KA_CONFIG_DIR/codex-auto-update" ]; then
    CODEX_MCP_OVERRIDES+=(-c check_for_update_on_startup=false)
fi
startup_model=""
MODEL_NEXT=0
for arg in "$@"; do
    if [ "$MODEL_NEXT" = 1 ]; then startup_model="$arg"; MODEL_NEXT=0; continue; fi
    case "$arg" in
        --model|-m) MODEL_NEXT=1 ;;
        --model=*|-m=*) startup_model="${arg#*=}" ;;
    esac
done
[ "$MODEL_NEXT" = 0 ] || { echo 'missing --model value' >&2; exit 2; }
if [ -n "$startup_model" ]; then
    CODEX_MCP_OVERRIDES+=(-c "model=$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' -- "$startup_model")")
fi
# Remote resume may ignore the TUI hook-bypass flag. Implement the launcher's
# existing invocation-only bypass intent using exact hashes reported by Codex.
# Never persist trust, enable disabled hooks, or hold the port lock during this
# bounded, short-lived discovery. Reuse the executable selected for this launch.
HOOK_TRUST_OVERRIDE="$(KA_CODEX_LAUNCH_BIN="$CODEX_LAUNCH_BIN" node "$KA_RUNTIMES_DIR/codex/hook-trust-overrides.mjs" "$EXPECTED_CWD" -- "${CODEX_MCP_OVERRIDES[@]}")" || {
    echo "[start-pane:$PANE_NAME] ERROR: cannot resolve invocation-local hook trust" >&2
    exit 1
}
[ -z "$HOOK_TRUST_OVERRIDE" ] || CODEX_MCP_OVERRIDES+=(-c "$HOOK_TRUST_OVERRIDE")

# Serialize only ephemeral port discovery through binding, not hook discovery.
for _ in $(seq 1 200); do
    if mkdir "$PORT_LOCK_DIR" 2>/dev/null; then
        printf '%s\n' "$$" > "$PORT_LOCK_DIR/pid"
        PORT_LOCK_HELD=1
        break
    fi
    lock_pid="$(cat "$PORT_LOCK_DIR/pid" 2>/dev/null || true)"
    if [ -n "$lock_pid" ] && ! kill -0 "$lock_pid" 2>/dev/null; then
        rm -f "$PORT_LOCK_DIR/pid"
        rmdir "$PORT_LOCK_DIR" 2>/dev/null || true
    fi
    sleep 0.05
done
[ "$PORT_LOCK_HELD" = "1" ] || { echo "[start-pane:$PANE_NAME] ERROR: timed out allocating App Server port"; exit 1; }
if ka_private_auth; then
    APP_SERVER_PORT=""
    PRIVATE_APP_SOCKET="$KA_STATE_DIR/local-auth/c-${KA_CODEX_INSTANCE:0:16}.sock"
    APP_SERVER_ENDPOINT="unix://$PRIVATE_APP_SOCKET"
else
    APP_SERVER_PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})')"
    APP_SERVER_ENDPOINT="ws://127.0.0.1:$APP_SERVER_PORT"
fi
if [ -n "${TMUX_PANE:-}" ]; then
    "${TMUX_BIN:-tmux}" set-option -p -t "$TMUX_PANE" @ka_codex_app_server_endpoint "$APP_SERVER_ENDPOINT" 2>/dev/null || true
fi

# Drop the sidecar's controlling terminal as well as all stdio descriptors.
# exec keeps its PID and Workshop process group, so existing verified stopping
# still reaches every child. No persistent Python process/supervisor is added.
python3 "$KA_RUNTIMES_DIR/codex/exec-without-tty.py" "$CODEX_LAUNCH_BIN" "${CODEX_MCP_OVERRIDES[@]}" \
    --dangerously-bypass-hook-trust \
    --dangerously-bypass-approvals-and-sandbox \
    app-server --listen "$APP_SERVER_ENDPOINT" </dev/null >>"$SERVER_LOG" 2>&1 &
APP_SERVER_PID=$!

APP_SERVER_LISTEN_READY=0
for _ in $(seq 1 100); do
    if [ -n "${PRIVATE_APP_SOCKET:-}" ] && [ -S "$PRIVATE_APP_SOCKET" ]; then
        APP_SERVER_LISTEN_READY=1
        break
    fi
    if [ -n "$APP_SERVER_PORT" ] && node -e 'const net=require("net");const s=net.connect(Number(process.argv[1]),"127.0.0.1",()=>{s.end();process.exit(0)});setTimeout(()=>{s.destroy();process.exit(1)},300);s.on("error",()=>process.exit(1))' "$APP_SERVER_PORT" >/dev/null 2>&1; then
        APP_SERVER_LISTEN_READY=1
        break
    fi
    kill -0 "$APP_SERVER_PID" 2>/dev/null || {
        echo "[start-pane:$PANE_NAME] ERROR: Codex App Server exited; see $SERVER_LOG"
        exit 1
    }
    sleep 0.1
done
kill -0 "$APP_SERVER_PID" 2>/dev/null || { echo "[start-pane:$PANE_NAME] ERROR: App Server did not start"; exit 1; }
[ "$APP_SERVER_LISTEN_READY" = "1" ] || { echo "[start-pane:$PANE_NAME] ERROR: App Server did not open its listener"; exit 1; }
release_port_lock

REQUESTED_THREAD_ID=""
declare -a TUI_ARGS
TUI_ARGS=("$@")
# Older Workshop configs commonly stored `resume --last` or `resume <id>` as
# one YAML list item. Treat those exact forms as resume directives instead of
# passing them as a prompt-shaped argv to Codex.
if [ "${1:-}" = "resume --last" ] || [ "${1:-}" = "resume latest" ]; then
    shift
    TUI_ARGS=("$@")
elif [[ "${1:-}" =~ ^resume[[:space:]]+([0-9a-fA-F-]+)[[:space:]]*$ ]]; then
    REQUESTED_THREAD_ID="${BASH_REMATCH[1]}"
    shift
    TUI_ARGS=("$@")
fi
if [ "${1:-}" = "--last" ]; then
    shift
    TUI_ARGS=("$@")
elif [ "${1:-}" = "resume" ] && { [ "${2:-}" = "--last" ] || [ "${2:-}" = "latest" ]; }; then
    shift 2
    TUI_ARGS=("$@")
elif [ "${1:-}" = "resume" ] && [ -n "${2:-}" ]; then
    REQUESTED_THREAD_ID="$2"
    shift 2
    TUI_ARGS=("$@")
fi

run_codex() {
    "$CODEX_LAUNCH_BIN" "${CODEX_MCP_OVERRIDES[@]}" --remote "$APP_SERVER_ENDPOINT" "$@"
}

# Workshop panes are unattended runtime processes. Make approval bypass the
# default even when a mate also configures unrelated arguments such as --model.
# Preserve an explicitly supplied copy without duplicating it.
HAS_BYPASS=0
HAS_HOOK_TRUST_BYPASS=0
if [ "${#TUI_ARGS[@]}" -gt 0 ]; then
    for arg in "${TUI_ARGS[@]}"; do
        [ "$arg" = "--dangerously-bypass-approvals-and-sandbox" ] && HAS_BYPASS=1
        [ "$arg" = "--dangerously-bypass-hook-trust" ] && HAS_HOOK_TRUST_BYPASS=1
    done
fi
if [ "$HAS_BYPASS" -eq 0 ]; then
    if [ "${#TUI_ARGS[@]}" -eq 0 ]; then
        TUI_ARGS=(--dangerously-bypass-approvals-and-sandbox)
    else
        TUI_ARGS=(--dangerously-bypass-approvals-and-sandbox "${TUI_ARGS[@]}")
    fi
fi
if [ "$HAS_HOOK_TRUST_BYPASS" -eq 0 ]; then
    TUI_ARGS=(--dangerously-bypass-hook-trust "${TUI_ARGS[@]}")
fi

THREAD_SELECTOR="${KA_CODEX_THREAD_SELECTOR:-$KA_RUNTIMES_DIR/codex/select-thread.mjs}"
[ -z "$ROLLOUT_THREAD" ] || REQUESTED_THREAD_ID="$ROLLOUT_THREAD"
THREAD_OWNER_FILE="$SOCKET_DIR/$SAFE_NAME.thread"
export KA_CODEX_SESSION_FILE="$SOCKET_DIR/$SAFE_NAME.session.json"
# Output-only runtime record; selection defaults to the latest exact-cwd thread.
THREAD_JSON="$(node "$THREAD_SELECTOR" "$APP_SERVER_ENDPOINT" "$EXPECTED_CWD" "$REQUESTED_THREAD_ID" select)" || {
    echo "[start-pane:$PANE_NAME] ERROR: cannot select canonical Codex thread"
    exit 1
}
FRESH_THREAD="$(printf '%s' "$THREAD_JSON" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).fresh?"1":"0"))')"
if [ -n "$ROLLOUT_THREAD" ]; then
    printf '%s' "$THREAD_JSON" | node -e 'const t=JSON.parse(require("node:fs").readFileSync(0)); if(t.fresh||t.id!==process.argv[1])process.exit(1)' -- "$ROLLOUT_THREAD" ||
        { echo "[start-pane] refusing changed thread during upgrade" >&2; exit 1; }
fi

persist_thread_owner() {
    local thread_id="$1" owner_tmp
    owner_tmp="$THREAD_OWNER_FILE.$$"
    printf '%s\n' "$thread_id" > "$owner_tmp"
    chmod 600 "$owner_tmp" 2>/dev/null || true
    mv "$owner_tmp" "$THREAD_OWNER_FILE"
    if [ -f "$KA_CODEX_SESSION_FILE" ]; then
        node --input-type=module - "$KA_CODEX_SESSION_FILE" "$EXPECTED_CWD" "$thread_id" "${2:-$FRESH_THREAD}" <<'NODE'
import {readFileSync, writeFileSync, renameSync} from 'node:fs';
const [file,cwd,threadId,unpersisted]=process.argv.slice(2);
const old=JSON.parse(readFileSync(file,'utf8'));
if(old.cwd!==cwd) throw new Error('mate binding workspace changed');
writeFileSync(file+'.tmp',JSON.stringify({...old,threadId,fresh:false,unpersisted:unpersisted==='1'}),{mode:0o600});
renameSync(file+'.tmp',file);
NODE
    fi
}

register_loop() {
    local canonical_thread_id="$1"
    local canonical_thread_path="$2"
    local initially_unpersisted="$3"
    local port="${KA_CHANNEL_PORT:-9877}"
    local status body persisted_json resolved_path
    local thread_path="$canonical_thread_path"
    local allow_unpersisted="$initially_unpersisted"
    local last_registered_allow=""
    while kill -0 "$APP_SERVER_PID" 2>/dev/null; do
        # A fresh thread is visible to thread/list before its rollout can be
        # resumed. Keep the initial allow_unpersisted registration, then detect
        # the first successful resume and promote Channel to a subscribed
        # registration. Without this transition Channel can poll the final turn
        # but receives no turn/started or agent-message delta notifications.
        if [ "$allow_unpersisted" = "1" ]; then
            persisted_json="$(node "$THREAD_SELECTOR" "$APP_SERVER_ENDPOINT" "$EXPECTED_CWD" "$canonical_thread_id" select 2>/dev/null || true)"
            resolved_path="$(printf '%s' "$persisted_json" | THREAD_ID="$canonical_thread_id" node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const j=JSON.parse(s);if(j.id===process.env.THREAD_ID)process.stdout.write(j.path||"resumable")}catch{}})' 2>/dev/null || true)"
            if [ -n "$resolved_path" ]; then
                [ "$resolved_path" = "resumable" ] || thread_path="$resolved_path"
                allow_unpersisted=0
                persist_thread_owner "$canonical_thread_id" 0
            fi
        fi
        body="$(PANE_NAME="$SAFE_NAME" PANE_CWD="$EXPECTED_CWD" APP_SERVER_ENDPOINT="$APP_SERVER_ENDPOINT" THREAD_ID="$canonical_thread_id" THREAD_PATH="$thread_path" ALLOW_UNPERSISTED_THREAD="$allow_unpersisted" node -e \
            'process.stdout.write(JSON.stringify({name:process.env.PANE_NAME,generation:process.env.KA_CODEX_INSTANCE,cwd:process.env.PANE_CWD,endpoint:process.env.APP_SERVER_ENDPOINT,thread_id:process.env.THREAD_ID,thread_path:process.env.THREAD_PATH||undefined,allow_unpersisted_thread:process.env.ALLOW_UNPERSISTED_THREAD==="1"}))')"
        status="$(ka_local_curl channel -sf --max-time 1 "http://127.0.0.1:$port/api/status" 2>/dev/null || true)"
        if [ "$last_registered_allow" != "$allow_unpersisted" ] || ! printf '%s' "$status" | PANE_NAME="$SAFE_NAME" node -e \
            'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const j=JSON.parse(s);process.exit(j.runtime_targets?.some(x=>x.name===process.env.PANE_NAME)?0:1)}catch{process.exit(1)}})' \
            2>/dev/null; then
            if ka_local_curl channel -sf --max-time 5 -H 'content-type: application/json' -d "$body" \
                "http://127.0.0.1:$port/api/runtimes/codex" >/dev/null 2>&1; then
                last_registered_allow="$allow_unpersisted"
            fi
        fi
        sleep 5
    done
}

discover_and_register_fresh_thread() {
    local thread_json canonical_thread_id canonical_thread_path
    thread_json="$(node "$THREAD_SELECTOR" "$APP_SERVER_ENDPOINT" "$EXPECTED_CWD" "" wait)" || {
        echo "[start-pane:$PANE_NAME] ERROR: TUI did not create a canonical Codex thread" >&2
        return 1
    }
    canonical_thread_id="$(printf '%s' "$thread_json" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).id))')"
    canonical_thread_path="$(printf '%s' "$thread_json" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).path||""))')"
    [ -n "$canonical_thread_id" ] || {
        echo "[start-pane:$PANE_NAME] ERROR: canonical thread id is empty" >&2
        return 1
    }
    persist_thread_owner "$canonical_thread_id"
    printf '[start-pane:%s] codex %s (new thread %s; Workshop-managed App Server)\n' \
        "$PANE_NAME" "${TUI_ARGS[*]}" "$canonical_thread_id" >> "$SERVER_LOG"
    register_loop "$canonical_thread_id" "$canonical_thread_path" 1
}

set +e
if [ "$FRESH_THREAD" = "1" ]; then
    echo "[start-pane:$PANE_NAME] no existing Codex session; starting a new TUI thread"
    # Codex/crossterm requires the TUI to own the pane's foreground terminal.
    # Keep discovery + Channel registration in the background instead; putting
    # the TUI itself in a background shell causes `reader source not set` during
    # terminal bootstrap and leaks terminal-query replies into the fallback shell.
    # Registrar Node children must not inherit any pane stdio: Node can restore
    # stale terminal modes through stderr on exit, overriding the foreground TUI.
    discover_and_register_fresh_thread </dev/null >>"$SERVER_LOG" 2>&1 &
    REGISTRAR_PID=$!
    set_tui_state running
    run_codex "${TUI_ARGS[@]}"
    TUI_STATUS=$?
else
    CANONICAL_THREAD_ID="$(printf '%s' "$THREAD_JSON" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).id))')"
    CANONICAL_THREAD_PATH="$(printf '%s' "$THREAD_JSON" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).path||""))')"
    [ -n "$CANONICAL_THREAD_ID" ] || { echo "[start-pane:$PANE_NAME] ERROR: canonical thread id is empty"; exit 1; }
    persist_thread_owner "$CANONICAL_THREAD_ID"
    register_loop "$CANONICAL_THREAD_ID" "$CANONICAL_THREAD_PATH" 0 </dev/null >>"$SERVER_LOG" 2>&1 &
    REGISTRAR_PID=$!
    # Codex 0.154 rejects permission overrides when resuming a remote thread.
    # Inherit the existing server/thread permissions instead. Fresh-thread
    # startup and App Server arguments retain their existing behavior.
    RESUME_ARGS=()
    for arg in "${TUI_ARGS[@]}"; do
        case "$arg" in
            --dangerously-bypass-approvals-and-sandbox|--yolo) continue ;;
        esac
        RESUME_ARGS+=("$arg")
    done
    TUI_ARGS=("${RESUME_ARGS[@]}")
    echo "[start-pane:$PANE_NAME] codex ${TUI_ARGS[*]} resume $CANONICAL_THREAD_ID (Workshop-managed App Server)"
    set_tui_state running
    run_codex "${TUI_ARGS[@]}" resume "$CANONICAL_THREAD_ID"
    TUI_STATUS=$?
fi
set -e
set_tui_state exited
printf '[start-pane:%s] Codex TUI exited with status %s\n' "$PANE_NAME" "$TUI_STATUS" | tee -a "$SERVER_LOG" >&2
# A Channel-owned turn runs in the App Server, not in the TUI. Keep the
# sidecar alive if the TUI exits so a long Telegram/Lark turn is not killed
# mid-flight. The wrapper remains the pane owner and performs normal cleanup
# when the fallback shell exits or Workshop stops the pane.
if [ "${KA_CODEX_KEEP_APP_SERVER_ON_TUI_EXIT:-1}" = "1" ] && kill -0 "$APP_SERVER_PID" 2>/dev/null; then
    echo "[start-pane:$PANE_NAME] App Server remains available; TUI exited, opening a shell" >&2
    "${SHELL:-/bin/zsh}" -l
fi
exit "$TUI_STATUS"
