#!/bin/bash
set -euo pipefail
umask 077
exec node "$(dirname "$0")/../host.mjs" "$@"
