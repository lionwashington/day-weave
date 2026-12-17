#!/bin/bash
# parse-yaml.sh — emit a flattened, bash-parseable representation of cron.yaml.
#
# Output format — tab-separated records, one per record:
#   version\t<n>
#   default\t<key>\t<value>         (one per defaults.* key)
#   job\t<name>\t<field>\t<value>   (per-field emission)
#       fields: schedule, kind, command, description, mate, target_pane (obsolete),
#               enabled, flock, log_keep_mb, env_<KEY>
#
# Absent optional fields are not emitted. Caller applies defaults.

set -euo pipefail

CONFIG="${1:?cron.yaml path required}"

exec python3 -IB "$(dirname "$0")/cron_catalog.py" "$CONFIG" "${2:-}" "${3:-}"
