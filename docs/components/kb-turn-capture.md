# Workshop → KB: turn capture and acceptance plan

A mate is a policy identity, not a directory, thread or model. The allowlist is
`kb.capture.mates` in the private KA config. Use exact Workshop registration
names. Only if the entire `kb` section is absent is the old `channels.capture`
list used. An empty or malformed policy captures nobody; lists are never
combined. A cron job targeting a mate never grants capture permission.
Two mates can share a cwd without sharing consent. A runtime change starts a
different native history, not a different KB. The distiller's runtime is only
the executor; choosing Codex does not mean selecting its last main.thread.

## Retiring the old capture list

1. Inspect `ka kb capture status --json`. `capture_key` identifies the reader's
   policy (`kb.capture.mates`, `channels.capture` or `unset`).
   `capture_compat` reports `none`, `duplicate` or `conflict`. These are
   independent of the distiller's `source`. Do not merge a conflict: review
   the approved names first. Never broaden consent to preserve compatibility.
2. Back up the private config locally. Upgrade the CLI, core readers and hooks
   together. A passing CLI check does **not** upgrade Node modules already
   loaded by the Channel or Antigravity hosts. Drain and reload those older
   processes before dropping their old key. Do not leave two lists permanently.
3. Preview with `ka config migrate`. Resolve old cron dependencies and
   [apply the reviewed cleanup](../KA_CLI_USAGE.md#retiring-old-routing-settings).
   The command checks the installed policy reader, not modules already cached
   by other processes. Verify `ka doctor`, then confirm a new
   benign turn per authorized runtime using `ka kb capture status`. Counts
   from before migration do not demonstrate current coverage. If rolling
   back to old readers, restore only the currently approved names.

## Contract

- Capture at successful turn completion, before a transport acknowledgement.
  Codex App Server final + native Stop (also covers the console); Antigravity
  host after ACP success (also covers the console). Do not use polling, profile
  scraping, tool traces, thought streams, binary attachments or an additional
  daemon. Never replay an inference on capture failure.
- The native Codex Stop reader and the explicit recovery reader handle both
  message events and response-only logs. Within each task, prefer events per
  role, otherwise use user input text and final assistant output text only.
  Exclude commentary, environment instructions and media. Recovery counts
  unmatched text against raw records, not missing facts in distilled topics.
- Stable identity = SHA-256 of [mate, runtime, session, turn]. Two observations
  of a Codex turn share a file, including across midnight. Different threads,
  runtimes and mates cannot alias. Raw Markdown is the durable record under
  the private KB, not under the runtime workdir. Only the approved mate may
  enter a plan; switching away does not strand its old unacknowledged turns.
- Snapshot a bounded, chronological set. Keep the existing private immutable
  job + read/ack protocol; require source, identity, revision and prefix checks.
  A later continuation stays pending. Check every ack independently of model
  exit. Rebuildable metadata cache, never an authoritative second transcript.
  Claude native JSONL, unscoped legacy Codex records and explicit historical
  recovery are separate. Do not infer ownership from cwd or copy old history.
- Observe capture separately from retrieval. No records / old records / paused /
  empty allowlist / backlog must be distinguishable from a healthy empty pass.
  Age alone is a warning, not proof of dropped messages. Only topics are indexed.

## Sandbox acceptance matrix

1. Fake Telegram and Lark ingress → actual adapters with synthetic peers;
   test pane input too. Omit guides and media payloads; failed turns and
   denied mates must not appear. A broken KB must not break delivery.
2. Same cwd, two mates, same native IDs across runtimes, new session, duplicate
   delivery/Stop, continuation racing acknowledgement; disabled, paused,
   removed mate and malformed policy. No real profiles, credentials or data.
3. Use installed CLI layout and real background worker with a deterministic
   offline executor. No main.thread or native history required. Fail a missing
   ack, retry, drain only outstanding work, repeat to prove no-op, then test
   incremental FTS5 retrieval. Keep explicit legacy and Claude regression tests.
4. Check generated CLI reference, dry runs, doctor hints, no body in summary
   output, state cache loss, isolation, and rollback without deleting history.

## Operator guide

Capture happens on turns, not on a timer. For scheduled distillation, the
`kb-distill` entry in private `config/cron.yaml` is authoritative. Managed
hosts use systemd timers (Linux) or LaunchDaemons (macOS). Inspect the job,
preview any change, then apply from a host terminal outside Workshop:

```bash
# ka-profile: managed
ka cron status kb-distill
ka cron update kb-distill --schedule "every 30m"
ka cron update kb-distill --schedule "every 30m" --execute
ka cron status kb-distill
```

This example updates an existing job. Its schedule is a trigger, not a
completion deadline or a change in parallelism. Legacy `distiller.interval`
is ignored and may be removed. New Claude setup no longer asks each session
to create a recurring task. On upgrades, check the host job before retiring
old generated **Auto Distill** instructions or duplicate session timers.
Without a scheduled job use manual distillation; no timer is implied.

Merge keys into the existing private config; do not replace transport settings.
Example names are illustrative. Never enable a mate just because it shares a cwd.

```yaml
kb:
  path: ~/knowledge-base/
  capture:
    mates: [alpha, beta]
  distill:
    runtime: codex       # executor: codex or cc
    source: turns        # auto | turns | legacy
    max_turns: 96        # 1..256 per plan; defaults: Codex 96, Claude 32
    batch_size: 48       # built-in Codex: 1..64 per extraction
    batch_bytes: 98304   # serialized input budget, 4096..196608
    parallelism: 2       # 1..3 read-only extractors, always one writer
    stale_hours: 24      # 1..8760; warnings, not automatic retries
```

With the default `auto`, Codex uses turns and Claude Code keeps the legacy
reader. Use `turns` explicitly when changing executor. Native Claude JSONL
is not an input to this planner. Set `legacy` for the previous main binding
workflow. An explicit `--jsonl` also selects legacy recovery. Never remove
old history to force adoption. Missing turns from before cutover need a
separate, source-verified audit, not automatic replay or reindexing.

1. Ship the CLI/ops, core CLI, hook, KB skill and Channel together. Reload
   affected processes only after promotion. Keep previous artifacts and
   configuration for rollback. Do not start independent capture daemons.
2. `ka kb capture status --json` shows per-mate totals by runtime, last
   capture, pending and warnings. `unseen` means no scoped records yet;
   `stale` means older than the threshold. Paused/disabled is not a gap to
   backfill. After changing consent, verify with a benign turn per mate.
3. `ka kb distill --dry-run` previews the eligible count. A real run fixes
   its own selection at worker start. `ka kb distill status --json` records
   that selection and verified batches, not the live backlog. The normal
   scheduler still invokes `ka kb distill --background`. Recheck capture
   after the run; verify topic retrieval separately.
4. Private `raw/turn-<mate>-<sha256>.md` files retain the source, session,
   turn, timestamp and acknowledgement. Keep these in the private KB. The
   local `state/capture-index.json` is disposable metadata only; plans in
   private state contain text. Never copy either into the public repository.
   A damaged record stops planning; inspect privately instead of guessing.
5. For rollback restore matching artifacts and source selection together.
   Scoped records are retained. Re-enabling turn mode drains only eligible
   unacknowledged entries. Removing a mate from the list excludes it from
   future plans; it does not erase history or revoke a batch already launched.

Run `pnpm build:cli`, build `@ka/core` then `@ka/adapter-codex`, then
`pnpm test:kb:turns`, `pnpm --filter @ka/core test` and `pnpm test:cli`
with isolated configuration. The tests use synthetic peers and an offline
distiller fixture, not a paid model or production accounts.

## Batch execution

The plan limit is distinct from the extraction limit. Existing smaller
`max_turns` settings win. In each wave the built-in Codex adapter schedules
at most `parallelism` batches. A batch closes at either the item or byte
limit. A record larger than the budget runs alone; above 256 KiB it stops
the plan for review rather than truncating input. Model and reasoning defaults
are unchanged. The worker uses the host timezone for dated daily notes.

For a single invocation, `KA_CODEX_DISTILL_BATCH_SIZE`,
`KA_CODEX_DISTILL_BATCH_BYTES` and `KA_CODEX_DISTILL_PARALLEL` override YAML.
Use parallelism 1 for serial extraction. The previous tool-using Codex
adapter requires explicit `KA_CODEX_DISTILL_PIPELINE=agent`; never switch to
it automatically on a failed extraction. Resolve partial writes first.
The batch adapter requires a Codex CLI with JSON output schemas, read-only
sandbox and tool disabling. Each lane first checks exact row coverage. A
missing or duplicate ID invalidates the whole response. With an intact ID
map, valid rows are checkpointed under private state and only rejected
rows are retried. A rejected skip (unproven match or nonliteral noise)
gets a fresh extraction restricted to review notes with no topic. Only a
valid, saved review can be acknowledged; never relabel an invalid reply.
Retries carry per-row validation hints, never previous model output.
Repeatedly rejected groups are split in half; each lane has a
budget of seven extraction calls per wave, including its first call.
The executor's bounded transport retries are separate. Authentication,
tool use or an exhausted transport failure do not fan out into smaller
requests. Valid siblings are still published in order by a single writer.

Unresolved rows remain unacknowledged. Later waves can continue past a
bad row, but a plan with leftovers exits nonzero. A wave with no usable
output across at least twice the parallel limit stops further spending.
Changed sources, checkpoint errors and publication conflicts stop the
writer. On retry only pending snapshots are eligible; matching private
write intents replay without another model call. Never delete intents or
advance acknowledgements by hand. Investigate any repeatable failure before
rerunning. Lane diagnostics contain counts and reason codes, not payloads.

`ka kb capture status --json` reports live `total`, `acknowledged` and
`pending`. Never use `inspected` as the total: it excludes cached completions.
`ka kb distill status --json` reports the frozen plan in `progress`: total,
acknowledged, batches, parallel limit and review-record count. Inspect
`progress.lanes` for current batch, phase, accepted/size, calls, last issue
and call start time in Unix milliseconds. Accepted means validated, not
written. `progress.retries` counts extra extraction calls; `isolated` counts
unresolved records after processing their lanes. Review records are saved
for human review and are distinct from failed records. A plan can
finish with a live backlog. Run `pnpm test:kb:batch` for isolated validation.
