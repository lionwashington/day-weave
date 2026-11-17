#!/bin/bash
# Portable entrypoint. REPO_DIR must be explicit; BACKUP_BRANCH pins the branch.
# The cron runner owns scheduling/logging. No cron or credential changes here.
set -euo pipefail
exec python3 "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/workspace-backup.py" "$@"
