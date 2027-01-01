#!/bin/bash
# ka channel — operate on the channel daemon (telegram|lark|whatsapp). Which daemon
# and its port come from the single source of truth: config.yaml channel_kind +
# config.yaml channels.<kind>.port (resolved in common.sh). There is no
# per-command kind override — to switch kinds, edit config.yaml (or re-run
# ./install.sh --channel-kind=…) and restart.
set -euo pipefail
: "${KA_HOME:=$HOME/.knowledge-assistant}"
source "$KA_HOME/shared/ops/common.sh"
ka_help_if_requested channel "$@"
case "${1:-status}" in
    hook-report) ;;
    status) [ "$#" -eq 1 ] || { [ "$#" -eq 2 ] && [ "$2" = --json ]; } || ka_usage_error channel ;;
    *) [ "$#" -le 1 ] || ka_usage_error channel ;;
esac

KIND="$(ka_channel_kind)" || exit 2
DIR="$(ka_daemon_dir)"
PORT="$(ka_channel_port)"
HOST="127.0.0.1"

_up() { ka_local_curl channel -sf --max-time 2 "http://$HOST:$PORT/api/status" >/dev/null 2>&1; }

VERB="${1:-status}"; [ $# -gt 0 ] && shift || true
if [[ "$VERB" == login ]]; then
    [[ "$KIND" == whatsapp && -t 0 && -t 1 && -z "${KA_INBOX_SCOPED:-}" ]] || {
        log_err "WhatsApp login requires a private host terminal"; exit 2;
    }
    if _up; then log_err "Stop the active channel before pairing."; exit 1; fi
    export KA_HOME KA_CONFIG_DIR KA_STATE_DIR
    exec node "$DIR/daemon.mjs" --login
fi
if [[ "$VERB" == foreground ]]; then
    [[ -f "$KA_CONFIG_DIR/native-services" && "$PPID" == 1 ]] || exit 78
    export KA_NATIVE_CHANNEL=1
    exec /bin/bash "$DIR/daemon.sh"
fi
case "$VERB" in
    start|stop|restart)
        if [[ -e "$KA_CONFIG_DIR/native-services" || -L "$KA_CONFIG_DIR/native-services" ]]; then
            exec python3 -I "$KA_SHARED_DIR/native-services.py" "$VERB" channel
        fi
        # Refuse before stop or ensure. setsid doesn't leave a mount namespace.
        if [[ -n "${KA_INBOX_SCOPED:-}" ]] || { [[ -f "$KA_CONFIG_DIR/copyparty-inbox.json" ]] &&
           ! python3 -I "$KA_SHARED_DIR/copyparty-inbox.py" host; }; then
            log_err "Use a host terminal outside Workshop or configure native services."
            exit 78
        fi ;;
esac
# The mount must outlive channel restarts and be ready before Workshop panes.
# A storage fault must not keep text messaging offline.
if [[ "$VERB" == start || "$VERB" == restart ]] && [[ -f "$KA_CONFIG_DIR/copyparty-inbox.json" ]]; then
    timeout 25 python3 -I "$KA_SHARED_DIR/copyparty-inbox.py" ensure ||
        log_warn "Inbox not ready. Check storage and restart affected panes after recovery."
fi
case "$VERB" in
    start)
        [ -x "$DIR/start.sh" ] || { log_err "$KIND daemon not deployed at $DIR (run ./install.sh --only daemon)"; exit 1; }
        log_info "starting $KIND daemon ($(ka_local_label "$PORT"))…"
        exec "$DIR/start.sh"
        ;;
    stop)
        [ -x "$DIR/stop.sh" ] || { log_err "$KIND daemon not deployed at $DIR"; exit 1; }
        log_info "stopping $KIND daemon ($(ka_local_label "$PORT"))…"
        exec "$DIR/stop.sh"
        ;;
    restart)
        [ -x "$DIR/start.sh" ] || { log_err "$KIND daemon not deployed at $DIR (run ./install.sh --only daemon)"; exit 1; }
        log_info "restarting $KIND daemon ($(ka_local_label "$PORT")) — channels blip ~2s, then re-adopt automatically…"
        [ -x "$DIR/stop.sh" ] && "$DIR/stop.sh" >/dev/null 2>&1 || true
        sleep 1
        if "$DIR/start.sh" >/dev/null 2>&1; then
            sleep 2   # let the CCs re-adopt before the summary
            exec bash "$0" status   # show the pretty status summary
        else
            log_err "$KIND daemon failed to start — see $DIR/daemon.stdout.log"
            exit 1
        fi
        ;;
    status)
        resp="$(ka_local_curl channel -sf --max-time 2 "http://$HOST:$PORT/api/status" 2>/dev/null || true)"
        if [ -z "$resp" ]; then
            log_warn "$KIND daemon down ($(ka_local_label "$PORT")) — $(ka_recovery_hint channel)"
            exit 1
        fi
        health_rc=0
        if ! ka_inbox_ready "$resp"; then
            log_warn "Attachments degraded; check inbox storage and stale mate views."
            health_rc=1
        fi
        if ! inbound="$(ka_inbound_health "$resp")"; then
            log_warn "$KIND daemon reachable but inbound $inbound ($(ka_local_label "$PORT"))"
            health_rc=1
        else
            log_ok "$KIND daemon up ($(ka_local_label "$PORT"), dir $(basename "$DIR"))"
        fi
        if [ "${1:-}" = "--json" ]; then
            # raw (pretty-printed) JSON for scripting / full detail
            printf '%s\n' "$resp" | python3 -m json.tool 2>/dev/null || printf '%s\n' "$resp"
            exit "$health_rc"
        fi
        ka_whatsapp_status "$KIND" "$resp"
        ka_lark_status "$KIND" "$resp"
        # Never dump a private response on a human-readable parse failure.
        # JSON is passed via env (the heredoc owns stdin, so it can't be piped in).
        INBOUND="$inbound" RESP="$resp" python3 -I - <<'PY' 2>/dev/null || { log_warn "Invalid Channel status response"; exit 1; }
import os, json
d = json.loads(os.environ["RESP"])
up = int(d.get("uptime_seconds", 0)); h, m = up // 3600, (up % 3600) // 60
on = d.get("channels_online", {}) or {}
nums = d.get("channel_numbers", {}) or {}
alive = d.get("channel_alive", {}) or {}
runtime = {x.get("name"): x.get("runtime") for x in (d.get("runtime_targets", []) or [])}
print(f"  pid {d.get('pid', '?')} · uptime {h}h{m}m · {len(on)} channel(s) online")
if 'attachments' in d:
    print("  attachments:", json.dumps(d['attachments'], separators=(',', ':')))
def numeric(fields, keys):
    return " ".join(f"{k}={fields[k]}" for k in keys if type(fields.get(k)) is int and 0 <= fields[k] < 2**53)
if 'files_accepted_total' in d:
    print("  originals:", numeric(d, ('files_accepted_total','files_rejected_total','files_unknown_total',
                                    'pending_attachment_batches','transfers_in_flight')))
for field, keys in [('last_intake_timing', ('queue_ms','ready_ms','media_ms')),
                    ('last_delivery_timing', ('ack_ms','queue_ms','first_text_ms','runtime_ms','delivery_ms'))]:
    if isinstance(d.get(field), dict):
        print("  " + field + ":", numeric(d[field],keys))
if d.get('transport') == 'baileys':
    print(f"  inbound {os.environ['INBOUND']} · event-driven")
elif 'inbound_health' in d:
    print(f"  inbound {os.environ['INBOUND']} · last poll {d.get('last_poll_at') or '-'} · errors {d.get('poll_errors_total', 0)}")
if 'poll_recoveries_total' in d:
    print("  polling:", numeric(d, ('poll_recoveries_total','poll_pool_resets_total','poll_retry_in_ms',
                                   'poll_outage_ms','last_poll_outage_ms','last_message_lag_ms','max_message_lag_ms')))
    fault = d.get('last_poll_error')
    if isinstance(fault,dict) and fault.get('kind') in ('auth','rate_limit','conflict','upstream','http',
                                                       'timeout','dns','network','invalid_response','handle_update'):
        print("  last poll error:", fault['kind'], numeric(fault, ('http_status','api_code','elapsed_ms','delay_ms')))
names = sorted(on.keys(), key=lambda n: nums.get(n, 999))
if names:
    print(f"  {'CHANNEL':<16}{'#':<5}{'RUNTIME':<9}{'ONLINE':<8}ALIVE")
    for n in names:
        print(f"  {n:<16}{str(nums.get(n, '?')):<5}{runtime.get(n, 'cc'):<9}{('yes' if on.get(n) else 'no'):<8}{'yes' if alive.get(n) else 'no'}")
print(f"  dispatches {d.get('dispatches_total', 0)} · replies {d.get('replies_total', 0)} "
      f"({d.get('replies_failed_total', 0)} failed) · probes {d.get('probes_sent_total', 0)} "
      f"({d.get('probe_failures_total', 0)} failed)")
PY
        exit "$health_rc"
        ;;
    config)
        cfg="${KA_CONFIG:-$KA_CONFIG_DIR/config.yaml}"
        secrets="$KA_CONFIG_DIR/secrets.yaml"
        [ -f "$cfg" ] || { log_err "no config.yaml at $cfg (run ./install.sh --only config first)"; exit 1; }
        log_info "editing $KIND daemon config: $cfg + $secrets (channels.$KIND; apply with: ka channel restart)"
        exec "${EDITOR:-vi}" "$cfg" "$secrets"
        ;;
    hook-report)
        # reply-safety hook monitor — per-pane summary (re-sends/nudges/notices/errors)
        # over a time window. Pure read-only; reads $KA_HOME/reply-safety-hook.log.
        exec python3 "$KA_HOME/channels/ops/reply-safety-report.py" "$@"
        ;;
    *)
        log_err "unknown: ka channel '$VERB' (try: ka channel help)"; exit 2 ;;
esac
