#!/bin/bash
# Legacy script entry. Public help lives in the Commander tree.
set -euo pipefail
: "${KA_HOME:=$HOME/.knowledge-assistant}"
exec "$KA_HOME/shared/bin/ka" help "$@"
