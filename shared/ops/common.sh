#!/bin/bash
# shared/ops/common.sh — shared helpers sourced by every ka subcommand.
# Bash 3.2 compatible (macOS default).

# ── single root + directory map (single source of truth) ───────────────────────
# KA_HOME is the ONE root of the ka tree — an env var, default
# ~/.knowledge-assistant. The deployed system lives entirely under it (the
# by-part code mirror with compiled-artifact leaves + data in config/ & state/).
# Dev/test point KA_HOME at a checkout or a fixture and run; every script —
# bin/ka and standalone alike — resolves from KA_HOME exactly the way the runtime
# does, so a test exercises the REAL resolution path rather than a separate one.
# shellcheck disable=SC2034
: "${KA_HOME:=$HOME/.knowledge-assistant}"
export KA_HOME

# Directory map — when the layout changes, edit ONLY these lines; the whole
# script tree references these vars, never relative paths. Exported so a child
# process (an exec'd helper) inherits the map without re-sourcing.
#   code — the four parts (each = $KA_HOME/<part>/ops)
KA_SHARED_DIR="$KA_HOME/shared/ops"            # common/doctor/status/help
KA_WORKSHOP_DIR="$KA_HOME/workshop/ops"        # workshop.sh/wait-ready + start-pane/tmux-helpers/yaml-parse/inject-prompt/upsert
KA_CHANNELS_DIR="$KA_HOME/channels/ops"        # daemon.sh
KA_CRON_OPS_DIR="$KA_HOME/cron/ops"            # cron.sh + cron-run.sh + maintenance/
KA_KB_DIR="$KA_HOME/kb/ops"                    # distill-bg/status/worker
KA_RUNTIMES_DIR="$KA_WORKSHOP_DIR/runtimes"    # runtime adapters (cc/…)
KA_PANES_DIR="$KA_WORKSHOP_DIR/panes"          # per-pane *.env
KA_CRON_CMD_DIR="$KA_CRON_OPS_DIR/cmd"         # cron subcommands (+ _common.sh, install.sh)
KA_CRON_INTERNALS_DIR="$KA_CRON_OPS_DIR/internals"  # parse-yaml/schedule-parser/plist-gen/backend-adapter
#   data — two buckets directly under KA_HOME (env-overridable for isolated tests)
KA_CONFIG_DIR="${KA_CONFIG_DIR:-$KA_HOME/config}"  # config.yaml/secrets.yaml/cron.yaml/workshop.yaml (+ *.example templates)
KA_STATE_DIR="${KA_STATE_DIR:-$KA_HOME/state}"     # distill state / cron-locks / generated panes-mcp
export KA_SHARED_DIR KA_WORKSHOP_DIR KA_CHANNELS_DIR KA_CRON_OPS_DIR KA_KB_DIR
export KA_RUNTIMES_DIR KA_PANES_DIR KA_CRON_CMD_DIR KA_CRON_INTERNALS_DIR KA_CONFIG_DIR KA_STATE_DIR

ka_private_auth() {
    local k="$KA_CONFIG_DIR/local-auth" r="$KA_STATE_DIR/local-auth"
    [ -e "$k" ] || [ -L "$k" ] || [ -e "$r" ] || [ -L "$r" ]
}
ka_local_label() {
    if ka_private_auth; then printf 'private socket'; else printf 'port %s' "$1"; fi
}
ka_local_curl() {
    if ka_private_auth; then
        python3 -IB "$KA_SHARED_DIR/local_http.py" "$@"
    else
        shift
        curl "$@"
    fi
}

ka_kb_enabled() {
    [ ! -f "$KA_CONFIG_DIR/kb-disabled" ]
}
ka_managed_v2() {
    local marker="$KA_CONFIG_DIR/native-services"
    [ -L "$marker" ] || { [ -e "$marker" ] && ! grep -Eq '^(systemd|launchd)$' "$marker"; }
}
if ka_managed_v2; then
    export TMUX_TMPDIR="$KA_STATE_DIR/service-tmux"
fi

# Do this before config validation, locks, probes or service dispatch. Only
# handle direct legacy callers; the public CLI already resolves help.
ka_help_if_requested() {
    local group="$1" arg
    shift
    if [ "${1:-}" = help ] || { [ "$#" -eq 2 ] && [ "$2" = help ]; }; then
        exec "$KA_HOME/shared/bin/ka" "$group" "$@"
    fi
    for arg in "$@"; do
        case "$arg" in
            -h|--help) exec "$KA_HOME/shared/bin/ka" "$group" "$@" ;;
        esac
    done
}

ka_usage_error() {
    printf 'ka %s: invalid arguments (see: ka help %s)\n' "$1" "$1" >&2
    exit 2
}

ka_profile() {
    local marker="$KA_CONFIG_DIR/native-services"
    if [ -L "$marker" ]; then echo 'invalid managed marker'; return; fi
    if [ ! -f "$marker" ]; then echo standalone; return; fi
    case "$(head -n 1 "$marker" 2>/dev/null || :)" in
        systemd:v2) echo 'managed v2 (systemd)' ;;
        launchd:v2) echo 'managed v2 (launchd / LaunchDaemon)' ;;
        systemd|launchd) echo 'legacy native v1' ;;
        *) echo 'invalid managed marker' ;;
    esac
}

# Use the launcher's actual plan: optional mates, blank descriptions, main
# aliases and channel normalization must not be reinterpreted by diagnostics.
ka_default_coverage() {
    local plan managed=0
    ka_managed_v2 && managed=1
    if ! plan="$("$KA_WORKSHOP_DIR/workshop.sh" startup-plan 2>/dev/null)"; then
        echo 'default plan unavailable; check ka workshop startup-plan'
        return 1
    fi
    printf '%s' "$plan" | python3 -I -c '
import json, os, sys
from pathlib import Path
running = set(sys.argv[1].splitlines())
state = Path(os.environ["KA_STATE_DIR"]) / "service-deployment"
missing, paused = [], []
defaults = json.load(sys.stdin)["mates"]
for m in defaults:
    if m["channel"] in running:
        continue
    name = m["name"]
    held = sys.argv[2] == "1" and any((state / key).exists() for key in ("pause-all", "pause-mate-"+name))
    (paused if held else missing).append(name)
print("defaults:", len(defaults), "configured", end="")
if paused: print("; paused:", ", ".join(paused), end="")
if missing: print("; not running:", ", ".join(missing), end="")
print()
sys.exit(bool(missing))' "$1" "$managed"
}

# Colors (disabled when stdout is not a TTY or NO_COLOR is set).
if [ -t 2 ] && [ -z "${NO_COLOR:-}" ]; then
    C_RED=$'\033[31m'; C_YEL=$'\033[33m'; C_GRN=$'\033[32m'
    C_BLU=$'\033[34m'; C_DIM=$'\033[2m'; C_RST=$'\033[0m'
else
    C_RED=""; C_YEL=""; C_GRN=""; C_BLU=""; C_DIM=""; C_RST=""
fi

log_info() { printf '%s[ka]%s %s\n' "$C_BLU" "$C_RST" "$*" >&2; }
log_warn() { printf '%s[ka]%s %s%s%s\n' "$C_BLU" "$C_RST" "$C_YEL" "$*" "$C_RST" >&2; }
log_err()  { printf '%s[ka]%s %s%s%s\n' "$C_BLU" "$C_RST" "$C_RED" "$*" "$C_RST" >&2; }
log_ok()   { printf '%s[ka]%s %s%s%s\n' "$C_BLU" "$C_RST" "$C_GRN" "$*" "$C_RST" >&2; }
log_dim()  { printf '%s[ka]%s %s%s%s\n' "$C_BLU" "$C_RST" "$C_DIM" "$*" "$C_RST" >&2; }

# Status glyphs (stdout, not stderr — they're part of the report).
glyph_ok()    { printf '%s✔%s' "$C_GRN" "$C_RST"; }
glyph_warn()  { printf '%s⚠%s' "$C_YEL" "$C_RST"; }
glyph_err()   { printf '%s✖%s' "$C_RED" "$C_RST"; }

TMUX_BIN="${TMUX_BIN:-$(command -v tmux 2>/dev/null || echo /opt/homebrew/bin/tmux)}"

tmux_has_session() {
    local name="$1"
    "$TMUX_BIN" has-session -t "$name" 2>/dev/null
}

tmux_pane_count() {
    local name="$1"
    "$TMUX_BIN" list-panes -t "$name" -a -F '#S' 2>/dev/null \
        | awk -v n="$name" '$1==n' | wc -l | tr -d ' '
}

# Resolve the workshop config path using the same precedence bootstrap.sh uses.
resolve_workshop_config() {
    if [ -n "${OPS_CONFIG:-}" ] && [ -f "$OPS_CONFIG" ]; then
        printf '%s' "$OPS_CONFIG"; return 0
    fi
    local user_cfg="$KA_CONFIG_DIR/workshop.yaml"
    if [ -f "$user_cfg" ]; then
        printf '%s' "$user_cfg"; return 0
    fi
    local tmpl="$KA_CONFIG_DIR/workshop.example.yaml"
    [ -f "$tmpl" ] && printf '%s' "$tmpl"
    return 0
}

# Parse session name out of the workshop config via lib/yaml-parse.sh.
workshop_session_name() {
    local cfg="$1"
    [ -f "$cfg" ] || { printf 'workshop'; return; }
    local s
    s="$("$KA_WORKSHOP_DIR/yaml-parse.sh" "$cfg" 2>/dev/null \
         | awk -F'\t' '$1=="session"{print $2; exit}')"
    [ -n "$s" ] && printf '%s' "$s" || printf 'workshop'
}

# ── channel daemon resolution (single source of truth) ──────────────────────
# Which channel daemon is active comes ONLY from config.yaml `channel_kind`
# (telegram | lark | whatsapp; default telegram). The port comes ONLY from config.yaml
# `channels.<kind>.port`. No runtime env knobs, no per-daemon config file —
# config.yaml is the single source for both the kind and every channel's port.

# ka_channel_kind → telegram | lark | whatsapp (default telegram). Invalid value =
# fail-closed: error to stderr + return 2 (empty stdout), no silent default.
ka_channel_kind() {
    local cfg kind v
    cfg="${KA_CONFIG:-$KA_CONFIG_DIR/config.yaml}"
    kind="telegram"
    if [ -f "$cfg" ]; then
        v="$(sed -n 's/^[[:space:]]*channel_kind[[:space:]]*:[[:space:]]*//p' "$cfg" | head -1 | sed 's/[[:space:]]*$//')"
        v="${v#\"}"; v="${v%\"}"; v="${v#\'}"; v="${v%\'}"
        [ -n "$v" ] && kind="$v"
    fi
    case "$kind" in
        telegram|lark|whatsapp) printf '%s' "$kind" ;;
        *) log_err "config channel_kind='$kind' is invalid (expected telegram|lark|whatsapp)"; return 2 ;;
    esac
}

# ka_daemon_dir → dir of the active channel daemon's deployed bundle:
# $KA_HOME/channels/<kind>-daemon (the communication part, mirroring design).
ka_daemon_dir() {
    local kind
    kind="$(ka_channel_kind)" || return 2
    printf '%s' "$KA_HOME/channels/${kind}-daemon"
}

# No local storage probe here: a mate sees a restricted mount namespace.
ka_recovery_hint() {
    if ka_managed_v2; then
        printf 'check ka services status %s and ka services doctor on the host' "$1"
    else
        printf 'run: ka %s start' "$1"
    fi
}

# An HTTP response alone does not establish that messages are arriving.
ka_inbound_health() {
    printf '%s' "$1" | python3 -I -c '
import json, sys
try:
    d = json.load(sys.stdin)
    health = d.get("inbound_health")
    if health not in ("healthy", "starting", "degraded", "stale") or (
        health == "healthy" and d.get("ok") is not True
    ):
        health = "unverified"
except (ValueError, AttributeError):
    health = "unverified"
print(health)
sys.exit(health != "healthy")'
}

ka_lark_status() {
    [ "$1" = lark ] || return 0
    printf '%s' "$2" | python3 -I -c '
import json, sys
try:
    d = json.load(sys.stdin)
except ValueError:
    sys.exit()
if not isinstance(d, dict) or "lark_poll_issues" not in d:
    sys.exit()
def count(k):
    n = d.get(k)
    return str(n) if type(n) is int and 0 <= n < 2**53 else "?"
def label(k, allowed):
    v = d.get(k)
    return v if v in allowed else "unknown"
issues = d.get("lark_poll_issues")
print("  Lark: user polls=" + count("lark_groups_checked") + "/" + count("lark_groups_total"),
      "last_card_start=" + label("lark_last_card_start", ("accepted","fallback","untested")),
      "last_file=" + label("lark_last_file", ("accepted","rejected","unknown","untested")))
hints = {
    "authentication":"check user login and noninteractive credential access as the service account",
    "permission":"check user message-read scopes and group access",
    "cli_unavailable":"check executable path under the service account",
    "network":"check provider connectivity", "timeout":"check CLI and provider latency",
    "rate_limit":"check poll frequency", "invalid_response":"check CLI version and output format",
    "poll_failed":"inspect user poll under the service account", "processing":"check local delivery",
    "storage":"check Lark state directory permissions and free space"
}
for k, hint in hints.items():
    if isinstance(issues,list) and k in issues:
        print("    " + k + ": " + hint)
if d.get("lark_last_card_start") == "fallback":
    print("    CardKit fallback: check bot permissions; webhook delivery is separate")
'
}

# Linked devices use events, not the poll counters of the HTTP adapters.
# Never echo a raw address, disconnect reason or unrecognised status value.
ka_whatsapp_status() {
    [ "$1" = whatsapp ] || return 0
    printf '%s' "$2" | python3 -I -c '
import json, sys
try:
    d = json.load(sys.stdin)
except ValueError:
    sys.exit()
if not isinstance(d, dict) or d.get("transport") != "baileys":
    sys.exit()
states = ("connected", "starting", "disconnected", "reconnecting", "pairing_required",
          "session_replaced", "access_denied", "session_unavailable", "wrong_service_number", "stopped")
state = d.get("connection")
mode = "self-chat" if d.get("self_chat") is True else "dedicated" if d.get("self_chat") is False else "unknown"
def count(obj, key):
    value = obj.get(key)
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else "?"
print("  WhatsApp: baileys", mode, "connection=" + (state if state in states else "unknown"),
      "pending=" + str(count(d, "pending_messages")), "delivery_failures=" + str(count(d, "delivery_failures_total")))
if state == "pairing_required":
    print("  Stop Channel before ka channel login in a private host terminal.")
if mode == "self-chat":
    counters = d.get("self_inbound")
    if isinstance(counters, dict):
        keys = ("notify", "accepted", "identity_rejected", "echo_ignored", "no_payload", "duplicate")
        print("  self_inbound:", " ".join(k + "=" + str(count(counters, k)) for k in keys))
    print("  Message Yourself: to main selects only; later notes and files follow the selection.")
' || return 0
}

ka_inbox_ready() {
    [ -f "$KA_CONFIG_DIR/copyparty-inbox.json" ] || return 0
    printf '%s' "$1" | python3 -I -c 'import json,sys
sys.exit(0 if json.load(sys.stdin).get("attachments", {}).get("ready") is True else 1)' 2>/dev/null
}

# _ka_yaml_channel_port <config.yaml> <kind> → the numeric port under
# channels.<kind>.port, or empty if absent. Two-level indentation walk (channels:
# → <kind>: → port:) — Bash 3.2 / BSD-awk compatible, no yaml dep in the shell.
_ka_yaml_channel_port() {
    awk -v kind="$2" '
        { match($0, /^ */); ind = RLENGTH }
        ind==0 { k=$0; sub(/:.*/,"",k); gsub(/[ \t]/,"",k); inch=(k=="channels"); cur=""; next }
        inch && ind==2 { k=$0; gsub(/^ +/,"",k); sub(/:.*/,"",k); gsub(/[ \t]/,"",k); cur=k; next }
        inch && cur==kind && ind>=4 && /port[ \t]*:/ {
            v=$0; sub(/.*port[ \t]*:[ \t]*/,"",v); gsub(/[^0-9]/,"",v)
            if (v!="") { print v; exit }
        }
    ' "$1"
}

# ka_channel_port → the port the active daemon binds, read from config.yaml
# `channels.<kind>.port`. Falls back to the kind default (telegram 9877 /
# lark 9876 / whatsapp 9875) only when config.yaml lacks the entry (e.g. before first deploy).
ka_channel_port() {
    local kind cfg port
    kind="$(ka_channel_kind)" || return 2
    cfg="${KA_CONFIG:-$KA_CONFIG_DIR/config.yaml}"
    port=""
    [ -f "$cfg" ] && port="$(_ka_yaml_channel_port "$cfg" "$kind")"
    if [ -z "$port" ]; then
        if [ "$kind" = "lark" ]; then port=9876; elif [ "$kind" = whatsapp ]; then port=9875; else port=9877; fi
    fi
    printf '%s' "$port"
}

# Share YAML parsing with the migration planner; use the default only if absent.
ka_kb_retrieval_port() {
    local cfg="${KA_CONFIG:-$KA_CONFIG_DIR/config.yaml}"
    if [ ! -f "$cfg" ] || ! grep -q 'retrieval' "$cfg"; then
        printf '%s' 7705
        return
    fi
    node "$KA_SHARED_DIR/kb-service.mjs" port < "$cfg"
}
