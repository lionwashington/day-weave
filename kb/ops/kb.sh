#!/bin/bash
# ka kb — knowledge-base operations (clustered subcommands).
#   ka kb start|stop|restart|status   the shared LanceDB retrieval daemon (kb_search backend)
#   ka kb reindex [--full] [--mode embedding|fts5|all]
#   ka kb benchmark <fixture> [embedding|fts5|both]
#   ka kb distill   [status]           background distillation (status shows the last run)
set -uo pipefail
: "${KA_HOME:=$HOME/.knowledge-assistant}"
OPS="$KA_HOME/kb/ops"
source "$KA_HOME/shared/ops/common.sh"
ka_help_if_requested kb "$@"
[ "$#" -gt 0 ] || exec "$KA_SHARED_DIR/help.sh" kb

SUB="${1:-}"; [ $# -gt 0 ] && shift || true
case "$SUB" in
    start|stop|restart|status)
        [ "$#" = 0 ] || ka_usage_error kb
        exec "$OPS/kb-retrieval.sh" "$SUB" ;;
    reindex)   exec "$OPS/kb-reindex.sh" "$@" ;;
    benchmark)
        [[ $# -le 2 && "${1:-}" != -* ]] || ka_usage_error kb
        if [ -z "${KA_KB_URL:-}" ]; then
            port="$(ka_kb_retrieval_port)" || exit 2
            export KA_KB_URL="http://127.0.0.1:$port"
        fi
        exec node "$OPS/kb-benchmark.mjs" "$@" ;;
    lint)      exec "$OPS/kb-lint.sh" "$@" ;;
    capture)
        [ "${1:-}" = status ] || ka_usage_error kb
        exec node "$KA_HOME/kb/core/dist/capture-turn-cli.js" "$@" ;;
    distill)
        # Background distill is the only mode (synchronous distill lives inside
        # /kb distill --foreground). `ka kb distill status` shows the last run.
        if [ "${1:-}" = "status" ]; then
            shift
            exec "$OPS/distill-status.sh" "$@"
        fi
        # Tolerate a legacy --background flag (background is the default now).
        FILTERED=()
        for arg in "$@"; do [ "$arg" = "--background" ] && continue; FILTERED+=("$arg"); done
        exec "$OPS/distill-bg.sh" ${FILTERED[@]+"${FILTERED[@]}"}
        ;;
    *)
        echo "ka kb: unknown subcommand '$SUB' (start|stop|restart|status|reindex|benchmark|capture|distill|lint)" >&2
        exit 2
        ;;
esac
