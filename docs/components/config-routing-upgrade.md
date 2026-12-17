# KB configuration and routing upgrade

Scope: consolidate KB settings and retire the two old Channel lists and the
unused topic snapshot switch. No installer
side effects, scheduler replacement, new daemon, credential changes, job edits
or inferred recipients. New readers accept old settings. Retain those settings
until all older readers have been upgraded and reloaded.

## Target layout

Merge these fields into the existing private config. This is a synthetic
example, not an authorization to add any mate to the capture list.

```yaml
kb:
  path: ~/knowledge-base/
  capture:
    mates: []
  distill:
    runtime: codex
    source: turns
    parallelism: 2
  retrieval:
    mode: fts5
    max_results: 5
    daemon:
      host: 127.0.0.1
      port: 7705
```

| Legacy input | Canonical destination |
| --- | --- |
| `knowledge_base_path` | `kb.path` |
| `distiller` | `kb.distill`; discard the retired interval, never change a schedule |
| `retrieval` | `kb.retrieval`, including daemon options |
| `channels.capture` | `kb.capture.mates` only when the entire KB section was absent |
| `channels.inject` | No global replacement: assign recipients in the task catalog first |
| `memory.frozen_snapshot` | Remove either boolean value. No replacement or topic cache. |

The `removed` array lists retired settings separately from `fields` (moved
KB settings). For the snapshot switch alone expect `fields: []`, `services: []`
and `removed: ["memory.frozen_snapshot"]`. The edit drops the enclosing
`memory` map only if nothing else remains. An unexpected non-boolean value
requires manual review. Upgrade the KB daemon first to stop legacy logging;
removing the key itself does not require another restart. A second preview
should show `changed: false` and `removed: []`.

An old field remains readable if the corresponding new field is missing.
Two copies of the same field must agree as whole values. Never silently
merge or override them. Existing KB sections with no capture list still
authorize nobody. Do not move knowledge files. Global workspace and state
paths, transport settings, inbox, tool policies, service manager and the
`kb-disabled` host marker remain separate. There is no `kb.enabled` switch.

## Acceptance plan (synthetic fixtures only)

| Case | Required result |
| --- | --- |
| Old allowlist only; empty list; equivalent duplicates | Move or deduplicate without adding a single authorized mate. Preserve order, case, comments outside edited fields, other settings and line endings. |
| Conflicting or malformed consent, duplicate YAML keys, unsafe references | Fail closed; no partial cleanup, no YAML excerpts. |
| Any implicit prompt, including a disabled job | Refuse to drop the global list. Resolve each recipient separately, never pick the first of several names. |
| Explicit prompts, ordinary jobs, no jobs or KB disabled | Keep the catalog byte-for-byte, including all commands and schedules. No KB, credentials or network needed. |
| Preview, missing reader acknowledgment, dry-run environment, second run | No private writes, backups, service calls or dispatch. |
| Stale receipt, untrusted paths, concurrent edit, active deployment | Reject instead of overwriting another change or activating unrelated code. |
| Failure after Channel stops or starts | Restore old bytes before restarting the old job; failed recovery retains a blocking journal. Never resurrect an intentionally stopped job. |
| Real isolated install, CLI and readers, Telegram and Lark | Compare effective consent and actual synthetic prompt destinations before/after. Test a second upgrade. |
| systemd and system LaunchDaemon definitions | Verify no restart for distill alone, KB for path/retrieval and Channel for channel keys. Native host acceptance is separate. |

## Design

1. The CLI builds a private, deterministic candidate from YAML source ranges.
   Validate semantic equality after the edit. Use the runner's strict catalog
   parser, not a second interpretation of per-job fields. Public output is
   limited to operations, counts, service impact and fixed diagnostics.
2. Preview by default. Require explicit confirmation of the reader rollout
   for mutation. The CLI cannot prove which module a long-lived process cached.
   Reject legacy native v1 and nonstandard overlapping input paths.
3. Recheck private inputs under the existing deployment lock. On managed v2,
   require a clean receipt and only a KB or Channel delta. Preview reports
   `requires_host`. Only retirement of the obsolete snapshot boolean and/or
   equivalent migration of `kb.distill` with zero service impact are private
   changes. Native changes, path/retrieval and consent or routing migrations
   still require the host operator. Execution recalculates this decision;
   no caller flag can select the private path. Take a local owner-only backup.
   Atomically replace the file while
   affected jobs are stopped; restore it during native rollback. Standalone uses
   the same checks and backup without touching a process manager.
4. Repeat preview, check doctor and fresh capture evidence. A schedule is not
   a delivery test. Neither preview nor execution sends a prompt.

## Operator contract

Run `ka config migrate` with the installation account. Review the
[rollout checklist](../KA_CLI_USAGE.md#retiring-old-routing-settings).
The flags `--readers-reloaded --execute` are an operator attestation, not
a request to kill sessions. Upgrade all components first, including legacy
prompt runners even on hosts without KB. On KB-enabled hosts the installed
policy reader must also recognize the source configuration. A CLI probe
cannot prove what a process already loaded. A partial upgrade or rollback
must retain the old keys until those processes are drained.

Only standard filenames are supported. Use a block mapping at the document
root and a block or single-line map for channels. Resolve aliases, anchors,
explicit tags, multi-document YAML and ambiguous paths manually. The tool
preserves unrelated fields; it does not remove obsolete comments elsewhere.
The private config and catalog must be regular files owned by this account.
Don't edit them concurrently. No config or registry is written by preview.

The result's `backup` is relative to the private state directory. A changed
file is replaced at mode 0600. Rollback restores the prior content with
owner-only permissions. If activation fails, inspect `ka services doctor`
and the private deployment journal. After a crash, a pending transaction
blocks further managed edits; do not remove the journal or blindly replay
the backup. Compare the old file with current consent and later changes
before any restoration. For a downgrade, restore only reviewed legacy keys
before starting old readers. Keep backup files out of source control.

Run `pnpm test:config-upgrade` in a disposable checkout with dependencies
installed. The native matrix substitutes only the operating system manager;
it does not provide native macOS or production sign-off.
