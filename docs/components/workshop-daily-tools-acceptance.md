# Antigravity daily tool acceptance — sandbox, 2026-11-23

Target: the existing Workshop mate, same workspace, official personal-subscription
Antigravity CLI 1.5.14 / gemini-4-neon. No production installation, private KB,
Google Workspace accounts, COROS credentials, channels, or scheduled jobs used.

| Suite | Evidence |
| --- | --- |
| Official model, new and resumed session | Seven server-side successful calls: skill_list, skill_read (daily-brief), todo_plan, calendar_list, gmail_search, coros_read and kitchen_read. Random board marker retrieved, cached health value returned. Old host gateway closed, new gateway identity used with exact native session resume. No operator approval prompts for the explicitly unattended reads. |
| Official model, real upstreams | Four KB calls plus list_channels. Actual FTS5 daemon, random synthetic topic marker, mock channel platform with synthetic mate; server response and final answer both checked. |
| Native public web and shell | ACP search events plus the official IANA link; searched for a public weather forecast and market close with sources (not a price-accuracy audit). Native terminal executed a word count against a randomized fixture. |
| Tool contracts | 13/13, zero skipped: scoped new/absent policies, rejected writes/permissions/old turns, protected credential subprocess, safe Google argument construction, real CLI parsers, offline COROS failure, validated board & kitchen mutation, real browser + local page, real hkprop districts, restricted actual PDF text extraction. |
| Channel / Workshop | 15/15, zero skipped. Both Telegram and Lark delivered the synthetic turn through the real host/gateway to the board CLI, suppressed an in-turn explicit reply, passed exactly one message to a synthetic peer and delivered one final. Platform transports and ACP model responses in this suite are fixtures. |
| Existing deterministic skills | 91/91, zero skipped, covering nutrition, kitchen, todo, COROS activity/detail/OAuth and offline behavior. |
| Packaging | Opt-in installer executed offline into a disposable runtime. The installed gateway and wrapper loaded; example present, no live main policy created. |

Live evidence is not interchangeable with a provider account test. Gmail and
Calendar read/write results used a fixture; no actual send, calendar mutation or
live COROS refresh was attempted. Browser and HK property ran against local
fixtures/static data. Optional command-line utilities need to exist in the Linux
runtime; there is no emulation of Codex's desktop-only Node REPL, proprietary
plugins, transcript capture or media transcription. No scheduled morning brief
has been claimed or triggered.

See [operator configuration and isolation](workshop-antigravity.md#daily-tools-for-a-mate)
and the executable suites in tests/workshop-daily-tools.test.mjs,
tests/channel-core/antigravity-platform-e2e.test.ts and
labs/antigravity-acp/test/live-daily.mjs.
