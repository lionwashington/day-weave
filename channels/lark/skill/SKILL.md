---
name: lark-channel
description: Manage the standalone lark-channel daemon — a process that polls Lark groups and routes messages to Claude Code over MCP or to Workshop-managed Codex App Server targets, then posts replies through webhook bots or CardKit. Use this skill for daemon lifecycle, named-channel routing, and Lark↔agent-runtime connectivity troubleshooting. Do NOT use this skill for normal Lark API operations — those are in lark-im / lark-drive / etc.
---

# lark-channel daemon

A **standalone background daemon** (decoupled from Claude Code lifecycle) that:
- Polls Lark groups on **per-group intervals** (`Example Group A` 1s, `Example Group B` 5s)
- Filters for messages from the user (`self_open_id`)
- Routes them to all Claude MCP sessions of the target name or to its registered Codex target
- Accepts replies via webhook bots or CardKit, auto-prefixed with `[#number-name]`
- Drives registered Codex threads through App Server and streams their replies through CardKit with webhook fallback

See `docs/channels/lark/README.md` and `docs/channels/lark/SETUP.md`.
One daemon owns Lark polling. Inspect private diagnostics locally and
summarize findings without chat IDs, credentials or message bodies.
A daemon restart can interrupt an active turn. Do not clear live state.

## Layout

```
~/.knowledge-assistant/channels/lark-daemon/
├── daemon.mjs            # deployed self-contained daemon bundle
├── state.json            # last_seen watermark per group
├── daemon.sh             # foreground runner (flock-protected) — DON'T run directly
├── start.sh              # standalone helper; use ka channel start
├── status.sh             # health check (exit 0 if alive, 1 if dead)
├── stop.sh               # graceful shutdown via /api/shutdown
├── channel.log           # daemon's own log (lifecycle, dispatches, /mcp methods, errors)
├── daemon.stdout.log     # stdout/stderr from background launch
├── daemon.pid            # pid of running daemon
└── .daemon.lock          # flock for singleton

~/.knowledge-assistant/config/
├── config.yaml           # non-secret channel kind, port, polling configuration
└── secrets.yaml          # self_open_id, chat IDs, webhook URLs (mode 600)

```

## Workshop channels

### Codex targets

Codex targets are not MCP sessions and are not configured under `channels.lark`.
`ka workshop` starts one loopback App Server per `runtime: codex` mate and registers
its endpoint plus canonical thread ID with the active daemon. Inspect
`/api/status.runtime_targets` to verify registration. `/stop` interrupts the active
turn; images are passed as `localImage`; CardKit creation or update failures fall
back to the configured group webhook. Restart or repair the Workshop mate when a
Codex target is absent or `alive: false`.

### Lark routing syntax

| Form | Behavior |
|---|---|
| `content` | Sticky → the chat's last explicit single target; if none is available, ask the user to select a target |
| `to <name>: content` / `to <name> content` / `2<name>` / `2 <name> content` | Delivered to `<name>` (prefix `to`/`2`, spaces flexible, colon optional) |
| `to 1:` / `to2:` / `to 3` / `2 1: content` | Deliver by **number** (numbers in `channel_numbers`) |
| `to all: content` / `2 all content` | Broadcast to all online channels |
| `to <nonexistent>: content` | With explicit colon → daemon replies "offline" + lists online channels (#numbers) |

**No-colon anti-misroute rule**: with a colon = explicit routing (a miss returns a hint); without a colon = route only if the target matches an **online** channel (name or number), otherwise treat the full text as a sticky plain message (so `tomorrow ...` / `2 weeks later` won't be misrouted).

**Numbers**: `state.channel_numbers` (name→number) is persisted, assigned on first sight, retained across disconnect, reused on reconnect, so `to 2:` is always the same channel. `channelNumberOf()` / `nameByNumber()`.

### Delivery and liveness

The shared kernel uses MCP ping, reconnects the SSE stream after repeated
misses and allows time for recovery before eviction. Named GET reconnects
can be re-adopted. Check runtime registrations separately from MCP clients.
A tool connection is not proof of a live inbound consumer or a successful reply.

## Trigger phrases

Invoke this skill when the user says any of:

- "restart lark-channel" / "start lark-channel"
- "lark won't connect" / "lark-channel is down"
- "check the lark daemon status"
- "messages in the Lark group get no response" / "why isn't Lark pushing through"
- Or when you yourself notice `mcp__lark-channel__reply` is missing from your tool list

## Decision tree

### Step 1 — Check status

Use `ka channel status` and confirm the active kind is Lark. On managed
hosts also use `ka services doctor`. An HTTP response alone cannot prove
polling or delivery. Inspect only needed counters; do not post raw logs.

### Step 2 — If unavailable

Diagnose before changing state. Only with explicit authorization, drain
active work and use `ka channel start` or `ka channel restart` from the
host terminal. Verify registration and actual delivery separately.

### Step 3 — If daemon is alive but messages still don't flow

Common causes:

| Symptom | Check | Fix |
|---|---|---|
| Missing tool or no MCP sessions | Check the runtime type and bind status | Do not infer a missing runtime from the MCP client count. |
| No inbound delivery | Compare polling, registration and SSE health | Check for reconnection before considering a restart. |
| Routing miss | Check exact channel name or number | Use an explicit colon and an online target. |
| `route_miss_total` grows | User used a nonexistent channel name | daemon already replied with a hint to Lark; double-check `active_owners` |
| **Message dispatched but doesn't surface in the conversation** | 🔴 Top suspect: a **non-string field** in the notification meta (silently dropped by Claude Code) | Check whether the dispatch's `params.meta` is all-string; the historical culprit was the numeric `channel_number` |
| Suspected double-delivery across multiple same-named sessions | Multiple same-named sessions each have an independent consumer (rare, usually 2 clients with the same name) | Normally only 1 consumer surfaces; use different names at startup to avoid it |
| `poll_errors_total > 10` | Lark API issue | `tail -30 ~/.knowledge-assistant/channels/lark-daemon/channel.log` for `fetch failed` |
| Recent Lark messages missing | Watermark advanced past them | Inspect watermarks and deduplication state privately. Do not edit or replay automatically. |

## Diagnostic commands

```bash
# Live log tail
tail -f ~/.knowledge-assistant/channels/lark-daemon/channel.log

# Recent activity / errors
grep -E "error|fail|exception|dispatch" ~/.knowledge-assistant/channels/lark-daemon/channel.log | tail -20

# Check what's listening on port 9876
ss -tlnp 2>/dev/null | grep 9876

# Process tree
ps -ef | grep -E "node.*lark-daemon/daemon.mjs|flock.*daemon.lock" | grep -v grep

# Who holds the flock
fuser ~/.knowledge-assistant/channels/lark-daemon/.daemon.lock

```

## Operational boundaries

Do not bypass the service manager, start a second poller, kill a process by
name or modify the watermark. Do not forward raw logs. String metadata is
required for Claude notifications. Never assume a successful model turn
is proof of platform delivery.
