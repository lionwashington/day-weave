#!/bin/bash
# Compatibility path for recovery, session rotation and direct shell callers.
set -euo pipefail
: "${KA_HOME:=$HOME/.knowledge-assistant}"
exec "$KA_HOME/shared/bin/ka" workshop "$@"
