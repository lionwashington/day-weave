#!/bin/bash
# ka cron — dispatcher for cron subcommands.
#
# Subcommands:
#   list      show all jobs from cron.yaml with status
#   add       --name N --schedule S --kind K --command C [--description D]
#             [--target-pane P] [--env K=V] [--disabled]
#   remove    <name>
#   enable    <name>
#   disable   <name>
#   run       <name>            — trigger immediately, foreground
#   install   [--dry-run]       — sync yaml → OS units (idempotent)
#   uninstall                   — remove all ka cron units from OS (yaml intact)
#   import                      — import legacy com.knowledge-assistant.ka.{kb-distill,daily-brief}.plist
#   status                      — one-line summary for ka status

set -euo pipefail

: "${KA_HOME:=$HOME/.knowledge-assistant}"
source "$KA_HOME/shared/ops/common.sh"

ka_help_if_requested cron "$@"
[ "$#" -gt 0 ] || exec "$KA_SHARED_DIR/help.sh" cron
SUB="$1"
shift
if ka_managed_v2; then
    exec python3 -I -B "$KA_CRON_OPS_DIR/managed.py" "$SUB" "$@"
fi

case "$SUB" in
    list|status|uninstall|import) [ "$#" -eq 0 ] || ka_usage_error cron ;;
    enable|disable|run) [[ "$#" = 1 && -n "${1:-}" && "$1" != -* ]] || ka_usage_error cron ;;
    remove)
        names=0
        for arg in "$@"; do
            case "$arg" in
                --purge-logs) ;;
                -*|'') ka_usage_error cron ;;
                *) names=$((names+1)) ;;
            esac
        done
        [ "$names" = 1 ] || ka_usage_error cron ;;
    add|install) ;; # parsed by the command itself
    *)
        echo "ka cron: unknown subcommand '$SUB' (try 'ka cron help')" >&2
        exit 2
        ;;
esac
exec "$KA_CRON_CMD_DIR/${SUB}.sh" "$@"
