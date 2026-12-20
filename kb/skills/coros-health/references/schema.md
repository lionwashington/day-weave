# COROS local data contract

## Layout

All personal data lives below the configured data root, never in the Skill source tree.

```text
raw/activities.json          merged COROS activity metadata
raw/fit/<activity-id>.fit    immutable, validated binary FIT files
derived/activities.jsonl     normalized activities, one row per activity
derived/running.csv          running summary table
derived/running-splits.csv   normalized lap table
derived/baselines.json       cached comparison groups
state/sync-state.json        watermarks, hashes, schema and algorithm versions
state/annotations.json       optional user annotations keyed by activity ID
wellness/raw/observations.jsonl  scrubbed official-MCP responses keyed by tool/date range
wellness/derived/daily.jsonl     normalized daily health/recovery values
wellness/derived/trends.json     cached 28-day mean/median summaries
wellness/state/sync-state.json  independent OAuth-MCP sync watermark and versions
README.md                    generated local schema note; contains no credentials
```

Raw FIT files are accepted only when:

1. bytes 8–11 equal ASCII `.FIT`;
2. the declared FIT length matches the downloaded length;
3. the Garmin SDK integrity/CRC check passes;
4. the file is written to the requested activity ID using an atomic rename.

The COROS download endpoint may return JSON containing `data.fileUrl`. Follow that URL and validate the second response; never store the link JSON as FIT.

OAuth access/refresh tokens, pending-login state, verifier values, and the official tool catalog never belong in this tree. Store them in the private KA configuration root with directory mode `0700` and token-file mode `0600`.

## Wellness records

The official COROS MCP is the source for HRV, sleep, resting heart rate, average heart rate, stress, recovery and daily/training-load data. `wellness/raw/observations.jsonl` is append-by-logical-key: a repeated tool/date-range response with identical content is unchanged, while a changed response replaces that logical observation. A normal incremental sync overlaps the prior watermark by two days so late-finalized sleep and recovery values can settle without a full historical pull.

Normalize source-provided calendar dates as calendar dates; do not convert a sleep date through UTC and accidentally move it across a day boundary. Daily rows may contain `hrv_ms`, `sleep_minutes`, `sleep_score`, `resting_hr_bpm`, `avg_hr_bpm`, `stress`, `recovery`, `steps`, `calories_kcal`, `training_load`, and `local_activity_training_load` when the source provides them. Missing values remain absent/null rather than inferred.

The training-load join is by local calendar date against cached normalized activities. It is an explanatory association only. Rebuild derives daily/trend files from raw observations and the existing activity cache without network access or FIT downloads.

## Normalized metrics

Wellness algorithm 5 recognizes daily `Test RHR: … bpm` only within a date
block, below a dedicated resting-HR observation in priority. Ignore the header's
current HR, sleep HR and daily average HR. A single summary with the metrics
selector covers both resting-HR and stress capabilities, not proof of values.
EvoLab historical recovery requires dated percentages (0–100) in the requested
range. The recent training-load query accepts days only. Store section and args
on these observations; include section in logical keys and call diagnostics.
Existing observations and their provenance remain readable. Offline rebuild
updates derived values, not the last network result. Sync refreshes both.

Wellness algorithm 4 accepts both `Naps Total` and `Naps Total (asleep)` as
`naps_minutes`. `Naps Period (incl. awake)` is not actual sleep and is never a
fallback for that field. Offline `wellness-rebuild` applies this correction to
cached observations without fetching remote data.

Wellness algorithm 3 supports official `querySleepOverview` and legacy
`querySleepData`. Discovery matches capability names, not incidental description
keywords. Missing dedicated sleep capability remains a missing category.
`Main Sleep (asleep)` maps to `sleep_minutes`; `Main Sleep Period (incl. awake)`
maps to `sleep_window_minutes`. `daily_sleep_minutes` includes naps;
`naps_minutes`, `awake_minutes`, `awake_count`, and `sleep_metrics_scope` preserve
vendor semantics (a daily scope need not describe only the main episode).
`wellness-trend.report.sleep_brief` is a Chinese display line for the requested
local wake date. It formats the dedicated device estimate in whole minutes or
says it is unavailable (including absent/unverified sleep provenance). It never
infers a value from the latest row, window, awake time, naps, or daily total.
It is computed on read, independently of other metrics' readiness; no cache migration.
`sleep_start_local`/`sleep_end_local` preserve the main window's source local
timestamps, without UTC conversion or inference from duration. Rebuild is offline
and cannot recover data never fetched; sync the missing date range after upgrade.

Wellness algorithm 2 recognizes only explicit record headings (ISO or compact
calendar dates). Dates embedded in request titles, missing-data notices or sleep
windows cannot change the wake-up-day record. Undated recovery snapshots alone
may use the requested day; missing sleep and HRV are never backfilled that way.

`sleep_minutes` uses dedicated Main Sleep; `sleep_window_minutes` retains the
daily Total, which includes awake time. No guessed unit conversion or silent
subtraction is performed. Dedicated metrics outrank general summaries; within
the same priority, newer `fetched_at` wins independently of range-key order.
`metric_sources` records the chosen source for each value.

Changed logical observations are archived in `wellness/raw/observation-history.jsonl`
before replacement. Rebuild reads active observations only, preserving history
for audit without allowing superseded versions to overwrite current values.
Sync reports `partial` when current responses lack requested-day key metrics,
with `missing_latest_metrics` and independent `metric_data_through` watermarks.
Aggregate `data_through` alone does not prove today's sleep/HRV has synced.

Incremental requests overlap the oldest available per-metric cached watermark
by two days, rather than trusting the newest aggregate date. Explicit `--from`
still overrides that choice. `tool_attempts` and `tool_errors` are persisted in
wellness sync state and exposed by trend. Errors contain only a category code
and retryability; raw error text is never stored. Each failing read gets at most
three attempts (1s then 2s delay); authorization and invalid requests are not
retried. A successful retry does not replay other successful tools. Exhausted
failures leave prior observations intact and remain visible as partial/failed.

Prefer FIT session/lap values, then fill absent overview values from COROS metadata. Persist distance, timer and elapsed time, pace, heart rate, cadence, power, temperature, ascent, calories, training load, device and sport fields when available.

FIT running cadence commonly represents one-foot strides per minute. Values below 130 are normalized to total steps per minute by multiplying by two; derived cadence columns always use `spm`.

A complete kilometre lap has distance from 950 through 1050 metres. Sort laps by start time or message order before selecting segments.

### Actual running phases (schema 2 / algorithm 4)

`running_phases` is the authoritative analysis. It contains `version`, `status`,
`classification`, `confidence`, `resolution`, `reasons`, `warnings`, candidate
boundaries, and `cruise` / `acceleration` / `remainder` metrics. Segment distances
and durations are variable. See [running-phase rules](running-phases-design.md).
Phase detector v2 adds `pause_assessment`, elapsed time and `pause_time_s`, allowing
supported internal cruise pauses without removing boundary/rest protections.
Unknown segments are null and excluded from phase statistics. HR/EF require full
HR coverage; phase pace uses measured distance and timer-first effective time.
`input_hash` keys incremental activity reuse. State stores `annotations_hash` and
`derived_hashes` to prevent stale or inconsistent comparisons. Activity sync and
wellness retain independent versions.

### Legacy steady first 5 km

The following two calculations are retained only in `legacy_fixed_segments`.
They are not used by current cruise/acceleration comparisons.

Select the first five complete kilometre laps only.

- `timer_time_s`: sum of lap timer time; fall back to elapsed time per lap.
- `avg_hr`: time-weighted mean of lap average heart rate.
- `pace_s_per_km`: `timer_time_s / 5`.
- `ef`: `(5000 / timer_time_s * 60) / avg_hr`.

### Legacy finishing kilometre

Select the sixth complete kilometre lap only. Preserve its timer time, pace, average/maximum heart rate, average cadence and maximum speed.

User annotations have priority. A local annotation can be represented as:

```json
{
  "activity-id": {
    "finish_1k": "爽跑",
    "note": "optional local note"
  }
}
```

Automatic inference requires all of the following: six complete kilometre laps; sixth-lap pace at least 15% faster than the steady pace; sixth-lap average heart rate at least 10 bpm higher; total activity distance between 5.8 and 6.5 km. Label it `inferred` and retain the rule in output.

## Comparison sets

Build mean and median metrics for:

- prior runs within 60 days of the target;
- prior runs on the same device;
- explicitly annotated finishing efforts;
- inferred finishing efforts, kept distinguishable from annotations;
- each normalized device group, including PACE 2 and PACE 4 when present.

Percent difference is `(target - baseline) / baseline * 100`. For pace, a negative difference means faster. Report sample counts and retain device and temperature alongside performance metrics.

## Versioning

Increment `SCHEMA_VERSION` for incompatible persisted-shape changes and `ALGORITHM_VERSION` whenever derived metric logic changes. `rebuild` regenerates derived data without changing raw FIT files.

Wellness has independent `WELLNESS_SCHEMA_VERSION` and `WELLNESS_ALGORITHM_VERSION` values so a health-data migration cannot silently invalidate the stable FIT analysis state.
