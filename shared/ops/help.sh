#!/bin/bash
# ka help — print usage.
set -euo pipefail
source "${KA_HOME:-$HOME/.knowledge-assistant}/shared/ops/common.sh"

workshop_help() {
    cat <<'EOF'
    workshop        Manage independent cc, codex or antigravity mates. Workdirs
                    may be shared; use distinct sessions. Start Channel separately.
                      ka workshop help | -h | --help
                      ka workshop attach
                          Join the configured session from a host terminal.
                          Uses the managed socket when enabled. Ctrl-b d detaches.
                      ka workshop [--pane|--window]
                          Start every mate with default=true (default layout:
                          pane / split-screen; --window = one window per mate).
                      ka workshop start [<name>]
                          No name: start all default=true. <name>: start one
                          declared mate (existing panes are checked, not rebuilt).
                      ka workshop stop [<name>] [--dry-run]
                          No name: stop the whole workshop. <name>: stop one pane.
                      ka workshop startup-plan | restore-defaults | check-defaults
                          Print the YAML default plan (JSON), start only missing
                          defaults serially, or check them without starting anything.
                      ka workshop restart [<name>]
                          No name: restart the WHOLE workshop (stop all → start
                          defaults; run from a plain terminal). <name>: restart one pane.
                      ka workshop new-session <name> [--dry-run|--recover]
                      ka workshop switch-runtime <name> <codex|antigravity> [--model ID] [--dry-run|--recover]
                          Keep this mate and workdir; save and resume each native session separately.
                      ka workshop runtime-status <name>
                          Show configured and live runtime, native session and hold state.
                      ka workshop spawn-mates <name> [<workdir>]
                          With <workdir>: register the mate into workshop.yaml
                          (default=false) and launch it. Without: alias for
                          `start <name>`. Already running → left untouched.
                      ka workshop remove-mate <name> [--dry-run] [--yes|-y] (alias: remove)
                      ka workshop peek <name> [lines] | poke <name> <keys…>
                          Read a pane or send keystrokes (recovery only).
                      ka workshop status    Alias for ka status
                    start: choose one of NAME, --all, --only NAME[,...] or defaults.
                    start/restart/spawn-mates: --dry-run --skip-daemon --pane|--window
                    Managed stops pause recovery. Use start to resume the same scope.
EOF
}

case "${1:-}" in
    ''|help|-h|--help) ;;
    workshop)
        echo "Usage: ka workshop [verb] [mate] [options]"
        workshop_help
        exit 0 ;;
    status|doctor)
        echo "Usage: ka $1  (read-only; takes no options)"
        cat <<'EOF'
ka status: session, default mates, configured Channel / inbound / attachments,
optional KB and schedules. Exit 0 healthy, 1 degraded, 2 session down.
ka doctor: also check configuration, adapter, pane and channel consistency,
hooks and managed deployment drift. Exit 0 OK, 1 issues, 2 invalid arguments
or invalid Channel configuration. Informational sections are not checks.
Managed: inspect ka services status and ka services doctor before recovery.
Use ka workshop attach to join the correct tmux server.
EOF
        exit 0 ;;
    services)
        cat <<'EOF'
Usage: ka services <verb> [ROLE] [--execute]
Managed v2: systemd on Linux or system LaunchDaemons on macOS.
  ka services plan                            preview definitions (JSON)
  ka services export NEW_DIRECTORY            write definitions, no activation
  ka services install|apply|uninstall [--execute]   preview unless --execute
  ka services status [ROLE]                   readiness and scheduled jobs
  ka services doctor [ROLE]                   also verify integrity and drift
  ka services start|stop|restart [ROLE] [--execute]   immediate, NOT a preview
ROLE is an installed key from status: channel, workshop, kb, serve, mount,
probe, recover or job.NAME (depending on the profile).
Omitting ROLE selects all. Doctor checks deployment drift globally.
Use --execute last from an authorized host terminal; it requests administrator
operation, not a dry run. Stopping or restarting can interrupt active work.
Legacy v1 only: ka services render NEW_DIRECTORY; controls require one role.
EOF
        exit 0 ;;
    channel)
        cat <<'EOF'
Usage: ka channel <verb>  (Telegram or Lark per config.yaml)
  ka channel status [--json]    reachability, inbound and attachment health
  ka channel start|stop|restart   immediate; restart can interrupt active turns
  ka channel config         open config.yaml and secrets.yaml in the editor
  ka channel hook-report [--hours N | --since "YYYY-MM-DD HH:MM"] [--log PATH]
Managed controls delegate to the service manager. For host administration
see ka services --help. After changes check ka channel status and ka status.
EOF
        exit 0 ;;
    kb)
        cat <<'EOF'
Usage: ka kb <verb> [options]
  ka kb start|stop|restart|status   retrieval; controls take effect immediately
  ka kb reindex [--full] [--mode embedding|fts5|all]
  ka kb benchmark FIXTURE [embedding|fts5|both]
  ka kb lint [--kb PATH] [--config PATH] [--json] [--fix]
      Read-only unless --fix regenerates the catalog INDEX.
  ka kb distill [--background] [--jsonl PATH] [--session-id ID] [--dry-run]
  ka kb distill status [--json]    inspect the last background run
FTS5 by default; embedding is opt-in. Disabled by host profile is not down.
Managed controls delegate to the service manager; see ka services --help.
EOF
        exit 0 ;;
    cron)
        if ka_managed_v2; then
            case "${2:-}" in
                ''|help|-*) exec python3 -I -B "$KA_CRON_OPS_DIR/managed.py" --help ;;
                *) exec python3 -I -B "$KA_CRON_OPS_DIR/managed.py" "$2" --help ;;
            esac
        fi
        cat <<'EOF'
Usage: ka cron <verb>  (standalone; changes are immediate)
  ka cron list|status
  ka cron add --name NAME --schedule S [--kind KIND] --command CMD
              [--description TEXT] [--env KEY=VALUE ...] [--disabled|--enabled]
  ka cron enable|disable|run NAME
  ka cron remove NAME [--purge-logs]
  ka cron install [--dry-run] [--only NAME]
  ka cron uninstall         remove scheduler entries, keep the catalog
  ka cron import            migrate legacy scheduled jobs
EOF
        exit 0 ;;
    *) echo 'Unknown help topic. See ka help.' >&2; exit 2 ;;
esac

cat <<'EOF'
ka — Day Weave · Knowledge Assistant CLI

USAGE
    ka <command> [args]
    ka help <command> [verb]   or: ka <command> [verb] --help

COMMANDS
EOF
workshop_help
cat <<'EOF'
    services        Native systemd / macOS LaunchDaemon jobs (opt-in)
                      ka services plan | export NEW_DIRECTORY | status [ROLE] | doctor [ROLE]
                      ka services install|apply|uninstall [--execute] (preview by default)
                      ka services start|stop|restart [ROLE] [--execute] (immediate; default ALL)
                      ka services render NEW_DIRECTORY (legacy v1 only)
    channel         Operate on the channel daemon (telegram|lark, from config.yaml
                    channel_kind; port from channels.<kind>.port). Verbs:
                      ka channel start | stop | restart | status [--json] | config | hook-report
                    Restart can interrupt active turns; verify recovery with ka status.
                    `config` opens config.yaml + secrets.yaml in $EDITOR.
    kb              Optional knowledge base (install.sh --without-kb opts out).
                      ka kb start | stop | restart | status
                          Retrieval: FTS5 by default, embedding opt-in (port 7705).
                      ka kb reindex [--full] [--mode embedding|fts5|all]
                      ka kb benchmark <fixture> [embedding|fts5|both]
                      ka kb lint [--json] [--fix] [--kb PATH] [--config PATH]
                      ka kb distill [status [--json]]
                          Spawn a background runtime-selected /kb distill worker; `status` shows
                          the last run. Full form:
                          ka kb distill --jsonl <abs path> [--session-id <uuid>] [--dry-run]
    status          Print health of the configured services, panes and mates.
    doctor          Deeper consistency diagnostics + fix hints (channel + kb daemons /
                    channel uniqueness / pane cwd / mates / cron). Exit 1 if issues found.
    cron            Business schedules (~/.knowledge-assistant/config/cron.yaml).
                    See `ka cron help` for managed or standalone commands.
                    Managed edits preview first; --execute applies on the host.
                    Manual run executes now. Scheduled does not mean last run succeeded.
    help, -h, --help  Show help without dispatching the requested operation.

ENVIRONMENT
    KA_HOME          Installed root (default: ~/.knowledge-assistant)
    OPS_CONFIG       Override workshop config (default: $KA_HOME/config/workshop.yaml)
    NO_COLOR=1       Disable ANSI colors in output.

    The daemon kind + port are NOT env vars — they come from config.yaml
    channel_kind and channels.<kind>.port (set the kind with
    ./install.sh --channel-kind=telegram|lark).

DESIGN
    docs/KA_CLI_USAGE.md   (full ka command manual: workshop verbs, channel, kb, cron, doctor)
    docs/ARCHITECTURE.md   (as-built architecture: daemon + workshop, design/runtime boundary)

EXAMPLES
    ka workshop                            # bring the workshop up (split-pane)
    ka workshop attach                     # join it; detach with Ctrl-b d
    ka workshop spawn-mates dev2 ~/work/x  # register + launch a new mate
    ka workshop stop dev2                  # stop one mate
    ka workshop restart                    # reset the whole workshop cleanly
    ka channel status                      # is the channel daemon up?
    ka services doctor                     # verify managed deployment and health
    ka kb status                           # is the kb retrieval daemon up?
    ka status                              # overall health
EOF
