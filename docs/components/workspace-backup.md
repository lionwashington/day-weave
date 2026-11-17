# Workspace Git backup

The canonical implementation is `cron/ops/maintenance/workspace-backup.sh` and
its adjacent Python helper. Normal CLI deployment copies both into runtime.
Keep site-specific workspace paths in local cron configuration, not public code.

Example job (replace the workspace directory locally):

```yaml
  - name: workspace-backup
    schedule: "0 3 * * *"
    kind: shell
    command: 'REPO_DIR="$HOME/workspace/your-workspace" BACKUP_BRANCH=master bash "$KA_HOME/cron/ops/maintenance/workspace-backup.sh"'
```

Before enabling a private-data job, verify the actual origin repository is private
using its provider, and review scope and `.gitignore`. Do not change authentication
or print remote URLs. A working credential does not prove repository visibility.

Run the same entrypoint with `--check --report <private-path-outside-workspace>`
to audit candidates, byte counts and secret/cache/size findings before staging.
Reports are mode 0600 and contain filenames/rule names, never matched values.
Text and binary bytes are checked for common credential signatures; ZIP/Office
members are inspected within bounded limits. This is a guard, not a proof that
arbitrary documents or images contain no secrets. Keep originals and intentional
health/research data; exclude transient caches precisely, never entire data roots.

Behavior:

- Requires explicit `REPO_DIR`, repository root and a non-detached current branch.
  `BACKUP_BRANCH` optionally pins it; `BACKUP_REMOTE` defaults to `origin`.
- Locks per repository. Refuses staged user work, conflicts, ongoing merge/rebase,
  changed symlinks, suspect files, blobs over 95 MiB and divergent/unknown remotes.
- Does not pull/merge, reset, force push, alter ignores, credentials or remote URLs.
- Scans both candidates and unpublished commits. After staging, rechecks the
  actual Git blobs. A post-stage failure preserves the index for manual review.
- Commits changes, but **always tries push even if the worktree is clean**. Thus a
  successful commit followed by a failed push is retried on the next run without
  creating a duplicate commit. Failure is nonzero; no Git stderr/URLs are logged.
- Verifies the exact remote branch SHA after push. Runner logs carry start/exit
  markers plus JSON summaries; a scheduled time in config is not proof it fired.

Test with `python3 tests/workspace-backup.test.py`. Tests use disposable local bare
remotes and isolated runner paths, never edit live crontab or production data.
