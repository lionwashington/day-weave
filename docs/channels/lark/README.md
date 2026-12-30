# lark-channel

Standalone background daemon that bridges **Lark group chats** with multiple agent-runtime sessions in both directions.
The owner routes group messages to Claude Code or Codex targets with `to <name>: content`; replies are auto-prefixed with `[#<number>-<name>]`.
The webhook token lives only at this single daemon exit; agent-runtime processes never receive it.

> See [Channel and Workshop](../../ARCHITECTURE.md) and [Lark setup](SETUP.md).

Use [in-chat turn controls](../../KA_CLI_USAGE.md#in-chat-turn-controls)
to stop, correct or clear a mate's work in this authorized chat.

```
Lark (group msg)
   │ ① lark-cli poll (per-group: base 1s, per-group override e.g. alert group 5s)
   ▼
lark-channel daemon  (private socket or legacy loopback)
   │ ② MCP notification or App Server turn   │ ③ webhook/CardKit
   ▼                                            ▼
Claude Code / Codex runtime targets             Lark group (reply, auto-prefixed [#n-name])
```

- **Independent daemon lifecycle.** The daemon survives runtime exits and crashes. Claude MCP clients reconnect through their normal MCP lifecycle; Workshop re-registers live Codex App Servers.
- **Singleton.** Use one service owner per installation. Do not launch a duplicate listener.
- **Supervision:** use the configured service owner. No extra poller or cron watchdog on managed hosts.
- **Named channel + numbers.** Claude processes connect with `?name=<name>` and Codex mates register the same logical names; `to <name>:` / `to <number>:` targets on the Lark side; lenient prefix (`to`/`2`, optional colon).
- **Deliver to all same-named sessions + parallel timeout.** A single client opens two connections (tool + consumer), the consumer isn't necessarily the owner, so deliver to all same-named sessions; parallel + timeout prevents head-of-line.
- 🔴 **notification meta must be all-string.** A numeric field makes Claude Code silently drop the entire notification (historical culprit `channel_number`).
- **Dedup + self-heal.** message_id-level dedup (fixes the same-minute multiple-messages loss); after a daemon restart the client auto re-handshakes via 404 / re-adopt.
- **MCP liveness**: the shared [probe](../../../channels/core/src/probe.ts)
  uses request/response ping. After creation grace, repeated failures first
  trigger SSE reconnection, not immediate eviction. The [HTTP handler](../../../channels/core/src/http.ts)
  can re-adopt named GET reconnects; unknown sessions without that recovery
  path get a 404 for reinitialization. Check runtime registrations separately.
- **Watermark gated on runtime targets.** If all targets disconnect during download, keep the pending image batch for the next poll. Commit its message IDs before dispatch. Losing the last target on a later message does not requeue a dispatched batch. Polling has a finite page size; it is not a durable remote replay log.
- **Queue diagnostics.** `pending_attachment_batches` counts configured groups with pending work. `inactive_attachment_batches` counts queues for removed groups: retained locally, not dispatched or counted against an idle upgrade. Re-adding a group can resume its saved queue.
- **Account changes.** New state writes bind routing, cursors and pending images to a fingerprint of the configured owner. Upgrade existing unbound state under the original owner first. A fingerprint mismatch stops startup; check the configured account and keep different accounts in separate installations. Do not reset or share the state file.
- **Originals.** Copyparty uses its own private staging directory. Without it, each download gets a fresh private directory under the target's legacy cache. Only a nonempty regular file in that directory is accepted, including when the CLI reports a relative path. See [batch limits and recovery](../../MULTI_ATTACHMENT_BATCHING.md).

## Directory

- **Source (source-of-truth, committed to git)**: `channels/lark/` (the Lark platform adapter) on top of `channels/core/` (the shared channel-core kernel).
- **Runtime directory (not in git)**: `~/.knowledge-assistant/channels/lark-daemon/` — produced by `install.sh --only lark-daemon` (or the combined `--only daemon`) as a single self-contained `daemon.mjs` esbuild bundle (channel-core kernel + lark-platform + deps; no `.ts`, no `node_modules`). Never hand-edited (design/runtime separation rule). Its `state.json` / logs / pid live in that same dir; its **config + secrets live in the shared `~/.knowledge-assistant/config/` bucket** (`config.yaml` + `secrets.yaml`), not here.
  > The pre-channel-core standalone `server.ts` and the `~/.lark-channel/config.json` layout are retired; on a machine still running an old daemon, `install.sh --switch` migrates its `state.json` and restarts the new one (populate `secrets.yaml channels.lark` first).

| File | Purpose |
|---|---|
| `lark-platform.ts` | the Lark platform adapter (per-group polling, CardKit streaming with webhook fallback, identity/self-filter, attachment download), driven by the `channels/core` kernel |
| `package.json` | dependencies: `@modelcontextprotocol/sdk` + `express` + `yaml` |
| `daemon.sh` | foreground runner; use the installed service manager on managed hosts |
| `start.sh` | idempotent launch: probe → orphan cleanup → background launch → wait ~5s |
| `stop.sh` / `status.sh` | `POST /api/shutdown` / `GET /api/status` |
| `tests/` | `pnpm test` — pure-function unit tests + e2e (fake lark-cli + mock webhook + real MCP client) |
| `skill/SKILL.md` | Claude Code ops skill (lifecycle / troubleshooting) |

> The deployed runtime dir additionally holds `daemon.mjs` (the esbuild bundle), `state.json` (per-group watermarks), `channel.log` / `daemon.stdout.log` / `supervisor.log`, `daemon.pid`, and `.daemon.lock`. Real config + secrets are NOT in this dir — they live in `~/.knowledge-assistant/config/{config,secrets}.yaml`.

## One-time Deployment

```bash
# 1. Build only the Lark daemon bundle. Select Lark as the active kind when
#    switching it into service.
./install.sh --channel-kind=lark --only lark-daemon

# 2. Put the secrets in the shared secrets file (chmod 600). The daemon reads
#    them directly; the webhook tokens never leave the daemon process tree.
#    ~/.knowledge-assistant/config/secrets.yaml :
#      channels:
#        lark:
#          self_open_id: "ou_..."
#          groups:
#            oc_<chat_id>:
#              name: "Display Name"
#              webhook_url: "https://open.larksuite.com/open-apis/bot/v2/hook/<token>"
#              poll_interval_seconds: 5   # optional per-group override

# 3. The port (default 9876) + poll tuning are non-secret, in config.yaml:
#    ~/.knowledge-assistant/config/config.yaml channels.lark.{port, poll_interval_seconds, page_size, lark_cli_bin}
```

See [`SETUP.md`](./SETUP.md) for the full credential-gathering walkthrough.

> **Config split**: `self_open_id` and the per-group `webhook_url` come *only* from
> `secrets.yaml channels.lark` — never from `config.yaml` or the environment.
> The non-secret **port** / poll tuning / page size / `lark_cli_bin` live in
> `config.yaml channels.lark`. The daemon **fails closed**: an empty/missing
> `self_open_id` means it refuses to start (no env fallback, no silent default).

Codex replies use CardKit 2.0 streaming through the authenticated `lark-cli` bot
identity. The app needs message-send and card create/update permissions. If card
creation, send, or content update fails, the daemon sends the final response
through the originating group's configured webhook instead. A failed final
card **close** is not replayed: the answer was already posted.

For verified owner messages only, a turn still open **3 seconds after fallback**
gets a plain-text acknowledgement with the mate label. While waiting, notices
show elapsed minutes at increasing intervals (1, 2, 4, then every 5 minutes).
These notices do not need model output and never include partial answers, tool
data or the original request. Short turns, working cards, cron and mate-to-mate
deliveries get no extra notices. Each progress POST has a 3-second timeout,
is not retried, and does not count as a final reply. Completion, interruption,
failure and daemon shutdown cancel pending notices.

The source label is emitted as its own paragraph (`**[#N-name]**\n\n`). CardKit
Markdown treats a single newline in ordinary prose as a soft break that clients
may collapse, so the adapter makes prose soft breaks explicit before card create
and update calls. Existing paragraph breaks and block Markdown—including fenced
code, headings, lists, quotes, and tables—remain unchanged. Webhook fallback keeps
the original plain text.

Codex mate names and working directories are owned exclusively by Workshop.
Workshop registers each live App Server endpoint and canonical
thread ID with Channel; the Lark daemon
does not read `workshop.yaml` and runtime targets are not duplicated under
`channels.lark`.

## Start / Stop / Inspect the daemon

`ka channel status` inspects the **active** adapter; verify its kind first.
Use `ka channel start`, `ka channel stop` or `ka channel restart` only for
an intended lifecycle change. Drain active turns first and use a host terminal.
[Managed v2](../../components/service-design.md) owns recovery. Do not add a
cron watchdog or run standalone scripts alongside it.

Compare inbound health, per-target registration and outbound delivery.
Idle clients may reconnect; a restart cannot restore interrupted replies.
Confirm with a round trip. Keep logs, IDs and raw status payloads private.
`ka workshop attach` joins Workshop; detach with **Ctrl-b d**.

For background login and bot checks, see [service verification](SETUP.md#5-verify-the-service-account).
The shared [Copyparty inbox and original sender](../../components/copyparty-inbox.md#returning-an-original)
preserve binary originals. Text fallback cannot replace a file.

## Connect a mate

Declare the mate in the installed Workshop configuration. Use
`ka workshop start <name>` for an explicitly requested start, then verify
with `ka channel status` and a round trip. See the [CLI manual](../../KA_CLI_USAGE.md).

## Lark-side routing syntax

| Form | Behavior |
|---|---|
| `content` | **Sticky** → reuses this chat's last single target (see below) |
| `to <name>: content` / `to <name> content` / `2<name>` / `2 <name> content` | Targeted to `<name>` (prefix `to`/`2`, spaces flexible, colon optional) |
| `to 1:` / `to2:` / `to 3` / `2 1: content` | Targeted by **number** (numbers in `/api/status`'s `channel_numbers`) |
| `to all: content` / `2 all content` | Broadcast to all online channels |
| `to <nonexistent>: content` | With explicit colon → daemon replies "offline" + lists online channels (#numbers) |

> The prefix is lenient (`to`/`2`, colon optional); **without a colon, routing only happens if the target matches an online channel (name or number)**, otherwise it's treated as a plain message (so `tomorrow…`/`2 weeks…` won't be misrouted). Channel names can't contain characters like `.` (`weex.repo`→`weexrepo`).
>
> **Sticky routing**: a plain message with no `to` prefix goes to the **last single target this chat routed to** (stored **per chat** as `last_target_by_chat`, since a lark daemon serves many group chats). Only an explicit **single, non-`all`** target sticks; multi-target and `to all` do not. A chat's first plain message (nothing remembered yet) or one whose remembered target is offline is **not** silently defaulted — the daemon replies asking to pick a channel + lists who's online. Same core decision (`applyStickyRouting`, `channels/core/src/routing.ts`) as telegram; only the persistence shape differs (telegram: one global `last_target`; lark: keyed per chat). The old per-chat attachment-target store now rides on this same sticky store.

## HTTP API

Private installations use the authenticated Channel socket. Only legacy
installations use the configured loopback port (default 9876).

| Method | Path | Purpose |
|---|---|---|
| `POST / GET / DELETE` | `/mcp` | MCP Streamable HTTP transport. Claude Code's MCP client lives here. Session-aware (per-Claude-process). |
| `GET` | `/api/status` | Health, MCP sessions, `runtime_targets`, channel names/numbers, dispatch/reply/probe counters, Lark poll health, and per-chat watermarks. |
| `POST` | `/api/prepare-restart` | Private socket only. Service agent reserves an idle process by PID for up to 30 seconds. Read-only queries stay available; new work is refused, not queued. |
| `POST` | `/api/prepare-restart` | Private agent only: require matching PID and idle Channel, temporarily pause poll-page consumption. |
| `POST` | `/api/runtimes/codex` | Workshop registration of a Codex App Server endpoint + canonical thread. |
| `DELETE` | `/api/runtimes/codex/:name` | Unregister a Workshop-managed Codex target. |
| `POST` | `/api/runtimes/codex/:name/deliver` | Submit an automation prompt to an already registered Codex target. |
| `POST` | `/api/shutdown` | Graceful exit (loopback only) |

The `active_owners` field = `{channel name: first 8 chars of session-id}`, showing which session each channel currently belongs to.

## Common ops

```bash
ka channel status

# Live log tail (private host only)
tail -f ~/.knowledge-assistant/channels/lark-daemon/channel.log

# Recent dispatches / errors
grep "dispatch" ~/.knowledge-assistant/channels/lark-daemon/channel.log | tail -10
grep -E "error|fail|exception|uncaught" ~/.knowledge-assistant/channels/lark-daemon/channel.log | tail -10

# Inspect watermarks privately. Do not edit live state or replay by default.
```

## Adding a new Lark group

1. Edit `~/.knowledge-assistant/config/secrets.yaml` → `channels.lark.groups`:
   ```yaml
   channels:
     lark:
       groups:
         oc_NEW_CHAT_ID:
           name: "Display Name"
           webhook_url: "https://open.larksuite.com/open-apis/bot/v2/hook/..."
   ```
2. Drain turns and attachments; use the active service manager to restart Channel.
3. The daemon anchors a new group's watermark at the start of the current minute.

## Security Iron Rules

- **The adapter reads the webhook credentials.** The protocol does not forward them to mates. This is not an OS boundary between processes sharing a user.
- **self filter**: only messages whose `sender.id === self_open_id` (and `sender_type === user`) are processed; bot messages, other users' messages, and card messages are discarded (prevents prompt injection from other chat members).
- Keep `secrets.yaml` mode 0600 outside version control.

## Debug checklist (when something stops working)

1. Check `ka channel status` and verify the selected adapter. On managed hosts
   use `ka services doctor`. Do not infer ownership from a port or kill a PID.
2. Inspect the target registration, not only the MCP session count. Check
   inbound polling, delivery and acknowledgements separately.
3. If poll errors rise, verify CLI authentication and per-group configuration
   privately. Polling can intentionally hold the watermark when no target is connected.
   Do not rewind, advance or replay it automatically.
4. A `storage` poll issue means the local state commit failed. Check free space
   and directory permissions. The cursor, dedup IDs, carried images and routing
   choice advance together only after the atomic rename. A damaged existing
   state file blocks startup; preserve and inspect it, don't reset it to empty.
5. Eligible messages without a stable ID or timestamp are skipped and flagged
   as `invalid_response`. Check CLI output compatibility. Valid messages on the
   same page can still be delivered.

## Limitations / known issues

- **MCP tool hot-load**: Claude Code only connects to MCP servers at session start. If the daemon was down when Claude started, no MCP connection until Claude restart.
- **Lark polling:** each group uses its own interval (minimum 1 second). A group can poll faster or slower than the global default; a slow request never overlaps the next one for that group. Health uses the same effective interval. Keep `page_size` in 1–100 so a full page fits the group’s deduplication window.
- **Rate limits:** if `99991400` appears, increase `secrets.yaml channels.lark.groups.<id>.poll_interval_seconds` for that group, or `config.yaml channels.lark.poll_interval_seconds` for groups without overrides.
- **Single user assumption**: `self_open_id` filter — only the user's own typed messages trigger dispatch. Bot messages and other users' messages are ignored (prevents prompt injection from other chat members).
- A missing acknowledgement does not prove non-delivery. Verify before resending.
