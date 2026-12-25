#!/bin/bash
# ka doctor — deeper health + consistency diagnostics with fix hints.
# Read-only: no tmux/daemon/file mutations. Complements `ka status` (which is a
# <1s summary) by checking cross-cutting invariants and printing how to fix.
#
# Exit codes:
#   0  all checks passed
#   1  one or more issues found (warnings or errors)
set -uo pipefail

: "${KA_HOME:=$HOME/.knowledge-assistant}"
source "$KA_HOME/shared/ops/common.sh"
# shellcheck source=../lib/runtimes/dispatch.sh
source "$KA_RUNTIMES_DIR/dispatch.sh"

CONFIG="$(resolve_workshop_config)"
SESSION="$(workshop_session_name "$CONFIG")"
# Channel kind + port = single source of truth: config.yaml channel_kind +
# channels.<kind>.port (resolved in common.sh). Daemon dir is <kind>-daemon.
DKIND="$(ka_channel_kind)" || exit 2
PORT="$(ka_channel_port)"
issues=0

note_ok()   { printf '  %s %s\n' "$(glyph_ok)" "$*"; }
note_warn() { printf '  %s %s\n' "$(glyph_warn)" "$*"; issues=$((issues + 1)); }
note_err()  { printf '  %s %s\n' "$(glyph_err)" "$*"; issues=$((issues + 1)); }
hint()      { printf '       %s↳ %s%s\n' "$C_DIM" "$*" "$C_RST"; }

echo "── ka doctor ──"
if ka_private_auth; then
    if python3 -IB "$KA_SHARED_DIR/auth.py" doctor >/dev/null 2>&1; then
        note_ok "local auth: private credentials, installed readers and data boundaries checked"
    else
        note_err "local auth: check ka auth doctor before enabling other users"
    fi
else
    echo "  local auth: legacy loopback; use ka auth enable before adding another OS user"
fi
echo "  profile: $(ka_profile)"

if [ -e "$KA_HOME/state/require-published-main" ] || [ -L "$KA_HOME/state/require-published-main" ]; then
    if release="$(node "$KA_SHARED_DIR/production-source.mjs" check "$KA_HOME" 2>/dev/null)"; then
        note_ok "release: $release"
    else
        note_warn "release: ${release:-verification unavailable}"
        hint "verify the installed candidate, local main and publication; never force push"
    fi
fi

# 1. config present
if [ -n "$CONFIG" ] && [ -f "$CONFIG" ]; then
    note_ok "config: $CONFIG"
else
    note_err "config: no workshop.yaml found"
    hint "create $KA_CONFIG_DIR/workshop.yaml (or set OPS_CONFIG)"
fi

# 2. default runtime has an installed adapter
rt_default="cc"
if [ -n "$CONFIG" ] && [ -f "$CONFIG" ]; then
    rt_default="$(runtime_default_from_config "$CONFIG" 2>/dev/null || echo cc)"
fi
if runtime_load "$rt_default" 2>/dev/null; then
    note_ok "runtime: $rt_default"
else
    note_warn "runtime: $rt_default — adapter unavailable"
    hint "check the configured adapter (cc, codex or antigravity) in workshop.yaml"
fi

# 3. Configured Channel, using private transport when enabled.
# Capture the status BODY (not just exit) — section 4c reuses channels_online to
# cross-check which panes actually hold a channel connection.
_chan_json="$(ka_local_curl channel -sf --max-time 1 "http://127.0.0.1:$PORT/api/status" 2>/dev/null)"
if [ -n "$_chan_json" ]; then
    if inbound="$(ka_inbound_health "$_chan_json")"; then
        note_ok "$DKIND daemon: up ($(ka_local_label "$PORT"), inbound $inbound)"
    else
        note_err "$DKIND daemon: reachable but inbound $inbound ($(ka_local_label "$PORT"))"
        hint "inspect ka channel status; check the transport before restarting mates"
    fi
    ka_whatsapp_status "$DKIND" "$_chan_json"
    ka_lark_status "$DKIND" "$_chan_json"
    if ! ka_inbox_ready "$_chan_json"; then
        note_err "attachment inbox: degraded or unknown"
        hint "ka channel status; check service readiness on the host and relaunch only stale mates when idle"
    fi
else
    note_err "$DKIND daemon: down ($(ka_local_label "$PORT")) — channels offline"
    hint "$(ka_recovery_hint channel)"
fi

# 3b. kb retrieval daemon health — the 2nd resident daemon (LanceDB kb_search
# backend, port from kb.retrieval.daemon.port, default 7705). No auto-start (matches
# the channel daemon), so visibility here is how a dead one gets noticed.
if ! ka_kb_enabled; then
    _kb_json=""
    note_ok "kb daemon: disabled by host profile"
elif ! KBPORT="$(ka_kb_retrieval_port)"; then
    _kb_json=""
    note_err "kb daemon: check kb.retrieval configuration and installed reader"
elif _kb_json="$(ka_local_curl kb -sf --max-time 1 "http://127.0.0.1:$KBPORT/api/status" 2>/dev/null)"; then
    if printf '%s' "$_kb_json" | grep -q '"ready"[[:space:]]*:[[:space:]]*true'; then
        note_ok "kb daemon: up ($(ka_local_label "$KBPORT"), ready)"
    else
        note_warn "kb daemon: up but not ready ($(ka_local_label "$KBPORT"))"
        hint "check ka kb status; embedding cold starts may require model warmup"
    fi
    if printf '%s' "$_kb_json" | grep -qE '"warm_error"[[:space:]]*:[[:space:]]*"'; then
        note_err "kb daemon: warm_error set — retrieval degraded"
        hint "inspect: ka kb status;  restart: ka kb restart"
    fi
else
    note_err "kb daemon: down ($(ka_local_label "$KBPORT")) — kb_search offline"
    hint "$(ka_recovery_hint kb)"
fi

if ka_kb_enabled && [ -f "$KA_HOME/kb/core/dist/capture-turn-cli.js" ]; then
    if ! node "$KA_HOME/kb/core/dist/capture-turn-cli.js" doctor >/dev/null 2>&1; then
        note_warn "KB capture: review policy or freshness (idle mates can be stale)"
        hint "ka kb capture status; ka kb distill status"
    fi
fi

# 4. workshop session + per-pane invariants
if tmux_has_session "$SESSION" 2>/dev/null; then
    pc="$(tmux_pane_count "$SESSION")"
    note_ok "session: $SESSION ($pc panes)"

    # 4a. channel uniqueness — two panes sharing a channel = cross-talk.
    dupes="$("$TMUX_BIN" list-panes -s -t "$SESSION" -F '#{@ka_channel}' 2>/dev/null \
        | grep -v '^$' | sort | uniq -d)"
    if [ -n "$dupes" ]; then
        note_warn "duplicate channels: $(printf '%s' "$dupes" | tr '\n' ' ')"
        hint "two panes share one channel — stop the extra (ka workshop stop <name>)"
    else
        note_ok "channels unique"
    fi

    # 4b. each pane's cwd exists.
    bad_cwd=0
    while IFS='|' read -r pcwd pch; do
        [ -z "$pcwd" ] && continue
        if [ ! -d "$pcwd" ]; then
            note_warn "pane '${pch:-?}' cwd missing: $pcwd"
            bad_cwd=1
        fi
    done < <("$TMUX_BIN" list-panes -s -t "$SESSION" -F '#{pane_current_path}|#{@ka_channel}' 2>/dev/null)
    [ "$bad_cwd" = 0 ] && note_ok "pane cwds all exist"
else
    note_err "session: $SESSION not running"
    hint "$(ka_recovery_hint workshop)"
fi

# 4c. daemon connection coverage.
#  · channel: AUTHORITATIVE — the daemon's channels_online names every pane it can route
#    to; a pane missing from it genuinely can't receive owner/cc messages → real fault.
#  · kb: ACTIVITY ONLY, not health. A connected CC holds its kb SSE stream open while it
#    has kb, but after a kb daemon RESTART the stream breaks and a pane re-attaches on its
#    NEXT kb call (the tools are NOT dropped — that was the old idle-evict bug, now fixed).
#    So "no held stream" = idle / just-restarted, NOT lost kb. kb REACHABILITY is already
#    covered by the daemon-up check above; here we only surface who's actively connected.
if tmux_has_session "$SESSION" 2>/dev/null; then
    # Ground truth = the online panes carrying an @ka_channel (bash 3.2: no mapfile).
    declare -a PANES=()
    while IFS= read -r _ch; do [ -n "$_ch" ] && PANES+=("$_ch"); done \
        < <("$TMUX_BIN" list-panes -s -t "$SESSION" -F '#{@ka_channel}' 2>/dev/null | grep -v '^$' | sort -u)
    _npanes=${#PANES[@]}

    # --- channel daemon: it reports connected names (channels_online) → name the gap ---
    if [ -n "${_chan_json:-}" ] && command -v python3 >/dev/null 2>&1; then
        _conn_ch="$(printf '%s' "$_chan_json" | python3 -c 'import sys,json
try: d=json.load(sys.stdin)
except Exception: sys.exit(0)
print("\n".join(k for k,v in (d.get("channels_online") or {}).items()
                if v and (d.get("channel_alive") or {}).get(k)))' 2>/dev/null)"
        _miss_ch=""
        for _p in "${PANES[@]}"; do printf '%s\n' "$_conn_ch" | grep -Fqx -- "$_p" || _miss_ch="$_miss_ch $_p"; done
        if [ -n "$_miss_ch" ]; then
            note_err "channel coverage: $_npanes panes online, but NO channel connection from:$_miss_ch"
            hint "check ka channel status and ka workshop check-defaults before restarting any mate"
        else
            note_ok "channel coverage: all $_npanes online panes connected"
        fi
    fi

    # --- kb daemon: which panes CURRENTLY hold a live kb stream (lsof client cwd → pane).
    #     This is activity, not health (see 4c header): "no held stream" = idle / not-yet-
    #     re-attached after a restart, NOT lost kb — so it is reported as info, never a fault.
    #     mcp_sessions from /api/status is not used (it over-counts not-yet-reaped zombies).
    if [ -n "${_kb_json:-}" ] && command -v lsof >/dev/null 2>&1 && [ "$_npanes" -gt 0 ]; then
        _conn_kb=""
        for _pid in $(lsof -nP -iTCP:"$KBPORT" 2>/dev/null | grep ESTABLISHED | grep -v "$KBPORT->" | awk '{print $2}' | sort -u); do
            _cwd="$(lsof -a -p "$_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
            [ -n "$_cwd" ] || continue
            _pch="$("$TMUX_BIN" list-panes -s -t "$SESSION" -F '#{pane_current_path}|#{@ka_channel}' 2>/dev/null \
                | awk -F'|' -v c="$_cwd" '$1==c{print $2; exit}')"
            [ -n "$_pch" ] && _conn_kb="$_conn_kb $_pch"   # dups OK: membership test below dedupes
        done
        _idle_kb=""; _nconn=0
        for _p in "${PANES[@]}"; do
            if printf '%s\n' $_conn_kb | grep -qx "$_p"; then _nconn=$((_nconn + 1)); else _idle_kb="$_idle_kb $_p"; fi
        done
        if [ -n "$_idle_kb" ]; then
            note_ok "kb streams: $_nconn/$_npanes panes hold a live stream (idle:$_idle_kb — re-attach on next kb use, not a fault)"
        else
            note_ok "kb streams: all $_npanes panes hold a live kb stream"
        fi
    elif [ -n "${_kb_json:-}" ]; then
        note_ok "kb coverage: (lsof unavailable — per-pane check skipped)"
    fi
fi

# 5. Compare the same default plan and pause state as Workshop.
running=""
if tmux_has_session "$SESSION" 2>/dev/null; then
    running="$("$TMUX_BIN" list-panes -s -t "$SESSION" -F '#{@ka_channel}' 2>/dev/null)"
    if coverage="$(ka_default_coverage "$running")"; then
        note_ok "$coverage"
    else
        note_warn "$coverage"
        hint "inspect ka workshop startup-plan; use ka workshop start <name> for a missing mate"
    fi
fi

# 6. cron jobs installed (declarative cron.yaml → launchd plists [macOS] / crontab lines [Linux])
# Backend-aware to match detect_backend (Darwin→launchd, else→crontab); the old
# launchd-only check always reported 0 on Linux/WSL even with jobs in crontab.
cron_yaml="${KA_CRON_CONFIG:-$KA_CONFIG_DIR/cron.yaml}"
cron_mode=standalone
if ka_managed_v2; then
    cron_yaml="$KA_CONFIG_DIR/cron.yaml"
    cron_mode=managed
    if python3 -I "$KA_SHARED_DIR/native-services.py" doctor; then
        note_ok "managed services and schedules verified"
    else
        note_warn "managed services unhealthy or apply required"
    fi
elif [ -f "$cron_yaml" ]; then
    if [ "$(uname)" = "Darwin" ]; then
        installed="$(ls "$HOME"/Library/LaunchAgents/com.knowledge-assistant.ka.cron.*.plist 2>/dev/null | wc -l | tr -d ' ')"
    else
        installed="$(crontab -l 2>/dev/null | grep -c '# ka-cron:')"
    fi
    if [ "$installed" -gt 0 ]; then
        note_ok "cron: $installed job(s) installed (detail: ka cron list)"
    else
        note_warn "cron.yaml exists but no jobs installed"
        hint "install: ka cron install"
    fi
else
    note_ok "cron: no cron.yaml (no scheduled jobs — fine)"
fi

# 7. Check only the allowlists in use. Read the same catalog as the scheduler;
# never pass job commands, prompts or env through the diagnostic output.
prompt_targets() {
    python3 -IB - "$cron_yaml" "$cron_mode" "$kb_enabled" 2>/dev/null <<'PY'
import os, sys
from pathlib import Path

sys.path[:0] = [os.environ["KA_CRON_INTERNALS_DIR"], os.environ["KA_SHARED_DIR"]]
from cron_catalog import Catalog
from cron_edit import business

managed = sys.argv[2] == "managed"
catalog = Catalog(Path(sys.argv[1]).read_text(), strict=True)
kb_disabled = sys.argv[3] == "no"
for job in catalog.jobs:
    if job.get("kind") != "inject-prompt":
        continue
    active = (not managed or business(job)) and catalog.is_scheduled(job, kb_disabled=kb_disabled)
    if active or not job.get("mate"):
        print("active" if active else "inactive", job["name"], job.get("mate", ""), sep="\t")
PY
}

kb_enabled=no
if ka_kb_enabled; then
    kb_enabled=yes
else
    note_ok "KB capture disabled by host profile"
fi
node_bin="$(command -v node || echo /opt/homebrew/bin/node)"
kb_config="${KA_CONFIG:-$KA_CONFIG_DIR/config.yaml}"
if grep -q 'frozen_snapshot' "$kb_config" 2>/dev/null &&
    "$node_bin" "$KA_SHARED_DIR/kb-service.mjs" retired-snapshot < "$kb_config" 2>/dev/null; then
    hint "memory.frozen_snapshot is ignored; preview removal with ka config migrate"
fi
check_mates() {
    local label="$1" list="$2" c before="$issues"
    if [ -z "$list" ]; then
        note_warn "$label not configured — $3"
        return
    fi
    while IFS= read -r c; do
        [ -n "$c" ] || continue
        printf '%s\n' "$running" | grep -Fqx -- "$c" \
            || note_warn "$label: '$c' has no matching pane in the running workshop"
    done <<<"$list"
    if [ "$issues" -eq "$before" ]; then
        note_ok "$label: $(printf '%s' "$list" | tr '\n' ' ')"
    fi
}

if [ "$kb_enabled" = yes ]; then
    if grep -Eq '^(knowledge_base_path|distiller|retrieval):' "$kb_config" 2>/dev/null; then
        hint "Legacy KB fields: preview ka config migrate for kb.path, kb.distill and kb.retrieval"
    fi
    cfgcli="$KA_HOME/kb/core/dist/config-cli.js"
    if [ ! -f "$cfgcli" ] || [ ! -x "$node_bin" ]; then
        note_warn "KB capture: config-cli not found (core-cli not deployed?)"
    else
        capture_key=kb.capture.mates
        case "$("$node_bin" "$cfgcli" capture-policy 2>/dev/null)" in
            channels.capture:*)
                capture_key=channels.capture
                hint "Legacy capture policy: migrate to kb.capture.mates before removing channels.capture; preview: ka config migrate" ;;
            *:duplicate)
                hint "channels.capture duplicates kb.capture.mates; retire only after all readers reload; preview: ka config migrate" ;;
            *:conflict)
                note_warn "channels.capture conflicts with kb.capture.mates; review consent before reloading old readers" ;;
        esac
        check_mates "$capture_key" "$("$node_bin" "$cfgcli" capture 2>/dev/null)" "no conversations are being captured"
    fi
fi

targets=""
if [ -f "$cron_yaml" ] && ! targets="$(prompt_targets)"; then
    note_warn "cron: could not determine whether inject-prompt jobs are enabled"
else
    legacy=no; inactive_legacy=no; active=no
    while IFS=$'\t' read -r state job mate; do
        [ -n "$job" ] || continue
        if [ "$state" = inactive ]; then
            inactive_legacy=yes
            hint "cron.$job: inactive prompt without mate; set mate before enabling"
            continue
        fi
        active=yes
        if [ -n "$mate" ]; then
            check_mates "cron.$job.mate" "$mate" "no destination"
        else
            legacy=yes
            hint "cron.$job.mate: legacy channels.inject (migrate to mate)"
        fi
    done <<< "$targets"
    [ "$active" = yes ] || note_ok "cron mates: skipped (no enabled inject-prompt jobs)"
    if [ "$legacy" = yes ]; then
        check_mates channels.inject "$("$node_bin" "$KA_HOME/shared/cli/dist/legacy-inject.mjs" 2>/dev/null)" "set mate on each legacy prompt job"
    elif [ "$inactive_legacy" = no ] && "$node_bin" "$KA_HOME/shared/cli/dist/legacy-inject.mjs" --present >/dev/null 2>&1; then
        hint "channels.inject unused: no prompt job needs global recipients; preview: ka config migrate"
    fi
fi

echo ""
if [ "$issues" -eq 0 ]; then
    printf '%s doctor: ✅ all checks passed%s\n' "$C_GRN" "$C_RST"
    _exit=0
else
    printf '%s doctor: ⚠️  %s issue(s) found%s\n' "$C_YEL" "$issues" "$C_RST"
    _exit=1
fi

# ──────────────────────────────────────────────────────────────────────────
# CONFIG DETAIL (informational — does NOT affect issue count / exit code).
# These sections describe the *declared* config, complementing the pass/fail
# checks above. `ka status` shows the runtime state; doctor shows the config.
# ──────────────────────────────────────────────────────────────────────────

# a. workshop config — session name, panes (name/cwd/main), mates (name/cwd/default)
echo ""
printf '%s── workshop config ──%s\n' "$C_DIM" "$C_RST"
if [ -n "$CONFIG" ] && [ -f "$CONFIG" ]; then
    printf '  session: %s\n' "$SESSION"
    printf '  runtime: %s\n' "$rt_default"

    # Workshop has a single mates list, including any main alias.
    # mates
    have_mate=0
    while IFS= read -r rec; do
        [ -z "$rec" ] && continue
        rec_safe="${rec//$'\t'/$'\x1f'}"
        IFS=$'\x1f' read -r kind a b _ d <<<"$rec_safe"
        [ "$kind" = "mate" ] || continue
        if [ "$have_mate" = 0 ]; then
            printf '  mates:\n'
            printf '    %-16s %-8s %s\n' "NAME" "DEFAULT" "CWD"
            have_mate=1
        fi
        dflag="no"; [ "$d" = "1" ] && dflag="yes"
        printf '    %-16s %-8s %s\n' "$a" "$dflag" "$b"
    done < <("$KA_WORKSHOP_DIR/yaml-parse.sh" "$CONFIG" 2>/dev/null)
    [ "$have_mate" = 0 ] && printf '  mates:  (none declared)\n'
else
    printf '  %s(no workshop.yaml — nothing to show)%s\n' "$C_DIM" "$C_RST"
fi

# d. hooks — settings.json hook events → command paths, runtime vs repo origin
echo ""
printf '%s── hooks (settings.json) ──%s\n' "$C_DIM" "$C_RST"
SETTINGS="${KA_CLAUDE_SETTINGS:-$HOME/.claude/settings.json}"
if [ -f "$SETTINGS" ] && command -v python3 >/dev/null 2>&1; then
    hook_rows="$(python3 - "$SETTINGS" "$KA_HOME" <<'PY' 2>/dev/null
import json, sys
settings, rt_root = sys.argv[1], sys.argv[2]
try:
    with open(settings) as f:
        hooks = json.load(f).get("hooks", {})
except Exception:
    sys.exit(0)
rows = []
for event in sorted(hooks):
    for group in hooks[event]:
        for h in group.get("hooks", []):
            cmd = h.get("command", "")
            # runtime = the command lives anywhere under the deployed runtime root ($KA_HOME)
            # — NOT just kb/hooks (hooks also live in channels/ops, etc.). external = it points
            # outside $KA_HOME (a repo checkout / hand-wired path) → redeploy via install.sh.
            origin = "runtime" if rt_root and rt_root in cmd else "external"
            rows.append(f"{event}\t{origin}")
print("\n".join(rows))
PY
)"
    if [ -n "$hook_rows" ]; then
        printf '    %-14s %-8s\n' "EVENT" "ORIGIN"
        ext_warned=0
        while IFS=$'\t' read -r ev origin; do
            [ -z "$ev" ] && continue
            printf '    %-14s %-8s\n' "$ev" "$origin"
            [ "$origin" = "external" ] && ext_warned=1
        done <<<"$hook_rows"
        if [ "$ext_warned" = 1 ]; then
            printf '    %s↳ External hooks may be intentional. Review them locally; command arguments are hidden.%s\n' "$C_DIM" "$C_RST"
        fi
    else
        printf '  (no hooks configured in settings.json)\n'
    fi
else
    printf '  %s(settings.json or python3 unavailable)%s\n' "$C_DIM" "$C_RST"
fi

exit "$_exit"
