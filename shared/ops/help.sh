#!/bin/bash
# ka help — print usage.
set -euo pipefail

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
                      ka workshop stop [<name>]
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
                      ka workshop remove-mate <name> [--dry-run|--yes]
                      ka workshop peek <name> [lines] | poke <name> <keys…>
                          Read a pane or send keystrokes (recovery only).
                      ka workshop status    Alias for ka status
                    Start flags: --dry-run, --all, --only NAME[,...], --skip-daemon
EOF
}
if [ "${1:-}" = workshop ]; then
    echo "Usage: ka workshop [verb] [mate] [options]"
    workshop_help
    exit 0
fi

cat <<'EOF'
ka — Day Weave · Knowledge Assistant CLI

USAGE
    ka <command> [args]

COMMANDS
EOF
workshop_help
cat <<'EOF'
    services        Native systemd / macOS LaunchDaemon jobs (opt-in)
                      ka services plan | export NEW_DIRECTORY | status | doctor
                      ka services install|apply|uninstall [--execute] (preview by default)
                      ka services start|stop|restart [channel|serve|mount|kb|workshop]
                      ka services render NEW_DIRECTORY (legacy v1 only)
    channel         Operate on the channel daemon (telegram|lark, from config.yaml
                    channel_kind; port from channels.<kind>.port). Verbs:
                      ka channel start | stop | restart | status | config
                    Restart can interrupt active turns; verify recovery with ka status.
                    `config` opens config.yaml + secrets.yaml in $EDITOR.
    kb              Optional knowledge base (install.sh --without-kb opts out).
                      ka kb start | stop | restart | status
                          Retrieval: FTS5 by default, embedding opt-in (port 7705).
                      ka kb reindex [--full] [--mode embedding|fts5|all]
                      ka kb benchmark <fixture> [embedding|fts5|both]
                      ka kb lint [--json|--fix]
                      ka kb distill [status]
                          Spawn a background runtime-selected /kb distill worker; `status` shows
                          the last run. Full form:
                          ka kb distill --jsonl <abs path> [--session-id <uuid>] [--dry-run]
    status          Print health of the configured services, panes and mates.
    doctor          Deeper consistency diagnostics + fix hints (channel + kb daemons /
                    channel uniqueness / pane cwd / mates / cron). Exit 1 if issues found.
    cron            Business schedules (~/.knowledge-assistant/config/cron.yaml).
                    See `ka cron help` for managed or standalone commands.
                    Managed edits preview first; --execute applies on the host.
    help, -h        Show this help.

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
