---
name: coros-health
description: Synchronize COROS health, recovery, and activity data into a persistent local cache and analyze HRV, sleep, resting heart rate, stress, recovery, training load, running trends, splits, efficiency factor, and finishing-kilometre efforts. Use for requests such as “拉今天运动数据”, “最近恢复怎么样”, “HRV/睡眠趋势”, “横向对比”, “最后一公里爽跑”, COROS sync/repair, FIT validation, or PACE 2/PACE 4 analysis.
---

# COROS Health

Use the deterministic CLI in `scripts/coros-health.mjs`. Treat its JSON output as the source of truth. The official COROS MCP is the primary health/recovery source; the existing validated FIT cache remains the source for deterministic split and running analysis. Do not re-download all activities, reparse unchanged FIT files, or calculate metrics manually.

## Resolve paths

Run from the personal workspace when possible. The CLI discovers the workspace from the current directory and defaults the data root to `data/health/coros` under it.

Override only when needed:

```bash
export COROS_WORKSPACE_ROOT=/path/to/personal-workspace
export COROS_DATA_ROOT=/path/to/coros-data
export COROS_SECRETS_FILE=/path/to/private-secrets.yaml
export COROS_MCP_CACHE_ROOT=/path/to/private-ka-config/coros-mcp
```

Never print credential values. Official health/recovery access uses COROS OAuth only. The official helper stores access/refresh tokens below `COROS_MCP_CACHE_ROOT` with mode `0600`, and refreshes an expired access token on the next MCP call; that directory must remain outside the data root and Git. The older Training Hub credentials are read only by the retained activity/FIT synchronizer and are never an OAuth fallback or a health-data source.

The installer applies `scripts/prepare-helper.mjs` to the pinned official helper:
refresh failures retain credentials, including `invalid_grant`. Retention does
not make rejected credentials valid; request browser reauthorization rather
than repeatedly retrying. Never delete credentials to resolve a network error.
`oauth-status` checks the remote service, bypassing the tool catalog cache;
`authorized: null` means verification failed, not proof of revoked authorization.

## Protect private data

- Keep only the reusable skill code, synthetic tests, schemas, and locked dependency metadata in the skill repository.
- Keep raw FIT files, activity metadata, wellness observations, annotations, sync state, and derived health metrics under the private data root. Never copy them into the skill directory or a public repository.
- Keep the private data root in a dedicated private repository when durable Git backup is desired. Track immutable FIT files and rebuildable metadata/derived/state assets there, while using precise ignore rules only for credentials, temporary downloads, locks, and test debris. Never place the data root in a public repository. The CLI refuses any data root inside the skill source checkout as a final guardrail.
- Keep credentials and OAuth state only in the private runtime config/keyring or process environment; never write them into the data root, logs, fixtures, or command output.

## Choose the command

- For the complete official dataset, use `details-sync`; it resumes cached jobs
  and saves all returned fields, not only the compact daily metrics. Use
  `details-schema`, `details-list`, and `details-read` for local discovery and
  evidence. Read [references/details.md](references/details.md) for full field
  meanings, units, temporal coverage and API limitations. Analysis is the main
  agent's responsibility; this layer does not select which evidence is useful.

- For current health/recovery plus activity data, run `sync`. It calls official OAuth wellness tools first and retains the existing incremental FIT synchronizer for activity continuity.
- For HRV, sleep, resting-HR, stress, recovery or training-load questions, run `wellness-sync`, then `wellness-trend`. If the remote call fails, use the local trend and state its `data_through` watermark.
- For ordinary comparisons, run `compare` directly. It reads persistent derived data without networking.
- For the latest cached activity, run `analyze-latest`.
- After an algorithm/schema upgrade or a stale-cache error, run `rebuild --fit-only` offline before running analysis. It reuses unchanged activity inputs and regenerates running outputs without touching wellness or downloading FIT.
- When the user corrects a phase boundary, run `annotate-phase --activity-id ID --cruise-end-lap N`; or `--status steady_only` / `--status unknown`. Do not create confirmed annotations from an agent's guess. This records the correction and rebuilds affected derived metrics.
- To audit cached files and state, run `validate`.
- During legacy migration, run `migrate --legacy-dir <path>` once, followed by `sync --repair` if credentials are available.
- For first-time official access, run `oauth-start`, have the owner open the returned COROS URL, then run `oauth-finish`. Never use the helper's legacy username/password login.

Commands:

```bash
node scripts/coros-health.mjs sync
node scripts/coros-health.mjs wellness-sync
node scripts/coros-health.mjs wellness-trend --days 28
node scripts/coros-health.mjs wellness-rebuild
node scripts/coros-health.mjs oauth-status
node scripts/coros-health.mjs analyze-latest
node scripts/coros-health.mjs compare
node scripts/coros-health.mjs rebuild
node scripts/coros-health.mjs validate
node scripts/coros-health.mjs migrate --legacy-dir /path/to/legacy/coros-data
```

Both channels are incremental. Wellness sync overlaps the last two cached days because sleep and recovery records can settle late, then replaces matching observations idempotently. `sync --repair` checks every known activity for a missing or invalid FIT but does not redownload valid files. If either remote call fails, report its status/error and cached `data_through` while continuing to use local results. Do not request official MCP FIT files merely to answer wellness questions; COROS caps them at 50 per calendar day.

Wellness increment starts from the oldest cached metric watermark, so a failed
sleep/HRV source cannot be skipped as other metrics advance. Read-only transient
tool failures get at most three attempts with 1s/2s delays; authorization and
invalid-request errors stop immediately. `tool_attempts` shows actual attempts;
`tool_errors` contains only safe error categories, never provider messages.

When the official catalogue consolidates tools, daily Test RHR and average
stress come from the dated daily summary. EvoLab recovery history and recent
training load use separate requests and keys (`queryEvoLab:recovery` and
`queryEvoLab:trainingLoad`). Never substitute an undated snapshot for a day.
Offline `wellness-rebuild` can recover cached Test RHR but cannot fetch recovery.

For morning reports, check `missing_latest_metrics` and `metric_data_through`,
not only the aggregate date or successful tool calls. Watch data may arrive late;
never relabel yesterday's sleep/HRV as today's. `sleep_minutes` is dedicated Main
Sleep (excluding awake time); `sleep_window_minutes` is the daily summary window
including awake time (dedicated main-sleep period takes priority when supplied).
Keep them distinct and check `metric_sources` and `sleep_metrics_scope`; daily
awake metrics may include naps and must not be treated as main-episode-only.
Network wellness sync refreshes the official tool catalog and preserves successful
responses even when another tool fails. Disclose `tools_failed` and `partial`;
cached values do not establish a successful refresh. Offline reads stay offline.
Use `wellness-trend.report` for today's briefing: `ready=false` means the requested
day is incomplete (also after a local midnight without another sync). Report only
present `report.metrics`, label missing items as pending sync, and never substitute
the historical `latest` row. Quote the matching wake date's `report.sleep_brief`
verbatim for main sleep; keep the user's own account separate. This is a device
estimate, not a measurement of actual sleep. Do not subtract awake time again.
`last_remote_status=failed` must also be disclosed.

## Interpret results

- Use `running_phases.cruise` and `.acceleration`, not fixed kilometre positions. Either phase may span multiple kilometres. Keep `.remainder` separate.
- `unknown` means no authoritative phase assignment; explain the reasons and request confirmation if needed. `steady_only` means no detected finishing acceleration, not proof of the runner's intent.
- `legacy_fixed_segments` preserves the old first-five/sixth-lap calculation only for compatibility. Never use it as the actual training phases or to replace missing phase data.
- Treat `timer_time_s` as primary and `elapsed_time_s` only as fallback.
- A short stop inside cruise does not by itself invalidate phases. Inspect `pause_assessment`, phase `pause_time_s`, and warnings: metrics use moving timer time, while pause-adjacent boundaries, long rests and insufficient clean evidence remain uncertain. Do not describe paused and uninterrupted runs as identical endurance tests.
- EF = `(phase_distance_m / phase_effective_time_s * 60) / time_weighted_hr`. Incomplete HR coverage yields null HR/EF, not a guessed value.
- Compare the entire cruise phase with historical cruise phases, and the entire acceleration phase with historical acceleration phases. Preserve distance and time alongside pace/HR/EF, per-metric sample counts, and user/inferred cohorts. Different phase lengths are not equivalent tests of fitness.
- `classification: user` is an explicit correction; `inferred` remains a heuristic. Read confidence, reasons, warnings and resolution. Record-bin boundaries are approximate; lap-only boundaries cannot locate a transition inside a lap.
- Keep device and temperature visible as explanatory variables. Do not claim an absolute fitness gain from cross-device or cross-temperature differences.
- Prefer comparisons with a non-zero sample count and state the sample size.
- Treat HRV as an individual trend, not a cross-person score. Associate daily wellness rows with cached activity training load by date, but describe association rather than causation.

Read [references/schema.md](references/schema.md) when changing the data format, metric definitions, or annotation behavior.

Read [running-phase rules](references/running-phases-design.md) for detection thresholds,
record coverage requirements, annotation semantics and cache migration.
