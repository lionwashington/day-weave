---
name: daily-brief
description: Generate a daily briefing with weather, calendar, todos, emails, market data, news, and health reminders. Use when the user asks for a daily report, morning brief, or says "日报" or "早报".
---

# Daily Brief

Generate a comprehensive daily briefing by pulling data from multiple sources.

## gogcli Runtime Setup

The executable is `gogcli` (not `gog`). Before **every** non-interactive
`gogcli` operation, load the optional file-keyring environment in the **same
shell invocation**. Never print the file or either keyring variable:

```bash
GOGCLI_KEYRING_ENV="${GOGCLI_KEYRING_ENV:-$HOME/.config/gogcli/keyring-env.zsh}"
[ ! -r "$GOGCLI_KEYRING_ENV" ] || . "$GOGCLI_KEYRING_ENV"
gogcli --no-input auth list
```

If the file is absent, continue normally because another keyring backend may be
configured. Do not export this environment globally into Workshop or cron.

## Data Sources

Collect data in parallel where possible:

### 1. Weather

⚠️ **HARDRULE — must run every time; never skip / never take a shortcut via conversation history**:

**Step 1 (mandatory)**: use the Read tool to read `<your-workspace>/USER.md`
**Step 2 (mandatory)**: extract the `Location:` field from that file (this is the user's current address, the authoritative source)
**Step 3**: use only the city (not the full address) in `brief_public_lookup` if advertised, otherwise an available dated forecast or web search
**Step 4**: output the weather — temperature range, conditions, wind, rain/snow forecast

❌ **Forbidden**:
- Do not use a city name from a previous daily brief in conversation history (it may be stale / wrong)
- Do not use a city name based on inference or impression
- Do not skip Steps 1-2 and just use amap's default parameters

📌 **Reliability rule**: location references in conversation may be stale or unrelated to the user's residence. Always read the authoritative `Location:` field from `USER.md` before fetching weather.

### 2. Calendar
Run `gogcli auth list` using the setup above to find accounts, then for the
calendar account:
```bash
GOGCLI_KEYRING_ENV="${GOGCLI_KEYRING_ENV:-$HOME/.config/gogcli/keyring-env.zsh}"
[ ! -r "$GOGCLI_KEYRING_ENV" ] || . "$GOGCLI_KEYRING_ENV"
gogcli --no-input -a <calendar_account> calendar events --from <today> --to <tomorrow>
```
Show: time, title, location. Highlight conflicts.

### 3. Todos
Use the current workspace rules already loaded for this run. If the workspace
designates a root `RULES.md` and the rules are missing or stale, read that
file. Follow migration pointers to their current source.
Read the current `todo` board and its execution instructions. Only the active
board determines open tasks. Historical sections, logs and search snippets
cannot reactivate a task.
When installed, run `node "${KA_HOME:-$HOME/.knowledge-assistant}/kb/ops/todo-plan.mjs" plan` from the personal
workspace. The command is
read-only. It returns at most three verified user actions, assistant preparation,
waiting and deferred groups, plus review issues. Legacy prose stays unverified
`review_candidates`: verify against the current board and source before proposing
at most three actions; do not treat an empty structured list as no pending work.

Show priority reason, next action, responsible party and the relevant real
deadline or explicitly labelled internal preparation target. Waiting tasks only
escalate at their checkpoint or on newly verified evidence. Do not mark complete
without confirmation. Do not contact external parties, submit, pay or book.

For upcoming calendar nodes, review materials, travel and conflicts using the
calendar skill. An optional current private calendar snapshot can be passed with
`--calendar`; missing/stale snapshots mean not checked. Reminder proposals are
not executed actions. Preserve existing reminders (including protected course
series), record IDs to prevent duplicate creation, and only propose cleanup of
completed-task action reminders, never actual appointments. Ordinary new
reminders belong in daytime, not before sleep. Never claim automatic follow-up
unless that scheduling is actually deployed and verified. If the planner is not
installed, state the fallback and review only the current board manually.

Put “今天最多3件本人行动” before the other brief sections, followed by compact
“助手待准备 / 等待外部 / 可暂缓”. Do not say “已检查/正在准备” merely because
something appears in a plan. Do not duplicate this action list later in the brief.

### 4. Email

**Scope of important emails**: check the **emails from the last 3 days** (not just today / not just unread), and **proactively filter out the important ones** — not a simple unread count.

For each email account from `gogcli auth list`:
```bash
GOGCLI_KEYRING_ENV="${GOGCLI_KEYRING_ENV:-$HOME/.config/gogcli/keyring-env.zsh}"
[ ! -r "$GOGCLI_KEYRING_ENV" ] || . "$GOGCLI_KEYRING_ENV"
gogcli --no-input -a <account> gmail search "newer_than:3d" --json
```

Then **proactively filter for important** (not just highlight):
- Important senders: lawyer / boss / school / bank / government agency / regulator / important events on investment platforms
- Important keywords: contract / deadline / urgent / action required / notice / payment / offer / inquiry / application / appointment
- **Skip**: marketing / promotions / notifications (e.g. Postman / Kraken marketing / Facebook recommendations / Schwab eStatement notifications)

Output format: for each account, list 1-3 "important" emails (with sender + subject + a short content judgment); if there are no important ones, explicitly say "none important". **Do not list the unread count number** — unless there's a genuinely important actionable.

### 5. Market
Use `brief_public_lookup` when available, otherwise dated public web sources. Label the latest available bar with its date; do not call a closing price a live quote. The old market-data and IBKR MCP servers are retired.
- Check knowledge base (topics/finance.md or similar) for which assets the user tracks
- Search crypto prices (e.g. query `bitcoin ethereum solana price today`)
- Search stocks/indices (e.g. query `SPY QQQ NVDA stock price today`)
- Show: price, daily change %

### 6. News
Use `brief_public_lookup` when available, otherwise search dated public sources (Antigravity native `search_web` takes only `query`). Keep private task and account details out of searches. Select:
- International news (2-3 items)
- Domestic news relevant to user's location (1-2 items)
- Industry news if known from user profile (1-2 items)

### 7. Health Reminders

For an ordinary manual brief, use the coros-health Skill's `wellness-sync` then
`wellness-trend`. For a scheduled brief with the runner's `KA_CRON_WELLNESS`
status (ok/partial/failed/unavailable), do not launch another sync: disclose the
preflight status and read the local trend. Read `report.date`, `report.ready` and `report.metrics`:
the date must match today's local wake-up day. If incomplete, label missing
metrics “尚未同步/数据未齐”; show only available values for that day. Do not
substitute a previous `latest` row or infer completeness from `remote.status=ok`,
seven successful tool calls, or aggregate `data_through`. Disclose a failed
remote sync even when using cache. For the local wake-up date, **quote
`report.sleep_brief` verbatim**: this is the watch's estimated main sleep, not
the person's actual sleep. It already excludes device-detected awake time.
Do not subtract awake time again, use the awake-inclusive window or daily total
(which can include naps), or reconstruct a missing estimate. If the report is
absent, from another day, or lacks the line, say “当日主睡眠估算暂缺”.
If the user gives a different duration, label it “本人自述” separately.
Only quote optional window/awake details from `latest` for that same wake-up
date. Daily-scope awake time may include naps; if scope is unknown, omit it.
Historical values require explicit dates.

Use the `kb_read_topic` MCP tool to read the "health" topic. Extract:
- Upcoming medical appointments
- Medication reminders
- Scheduled checkups
- Exercise streak / gap tracking

## System status footer

The delivered brief has one separate **系统运行：** line after the seven
sections. When the host says it appends the status, return only the seven
sections: do not query, invent or repeat a status line. For a standalone
brief without a host-provided status, use the one-line output of
`ka cron report` once when allowed. If unavailable, say
“系统运行：未核验。” Do not search logs, infer success from timer registration,
count intermediate failures, re-run jobs or send a separate message.

## Output Format

```
日报 — YYYY-MM-DD
行动：<至多三项本人行动；另列助手待准备、等待、可暂缓>
日程：<时间、事项、撞期；仅在查证后写无日程>
邮件：<近三日重要事项，不以未读数代替>
天气：<城市、当日预报>
行情：<所关注资产、最新可核实价格/变动及日期>
新闻：<带日期与来源的简讯>
健康：<醒来日、已核实指标及缺项>
```

## Delivery

- In a channel-routed turn, return the report body as the final response; the channel delivers it. Do not send it again with a reply tool. From a terminal, output directly.
- Keep it concise — each section should be scannable in seconds

## Error Handling

If a data source fails (e.g. gogcli not configured, no internet):
- Keep all seven section labels. If a source fails, name the unavailable source under its label; do not imply it was checked or replace the report with a delivery receipt.
- Don't let one failure block the entire brief

## Notes

- Use the user's timezone (check USER.md or system time)
- If no asset list is configured, say so under 行情.
- Don't repeat yesterday's brief content — focus on what's new
