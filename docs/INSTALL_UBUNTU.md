# Installing the full ka stack on Ubuntu (incl. WSL2) — with the channel daemon on Lark

Install the entire knowledge-assistant stack onto a single Linux machine: ka CLI + the various MCPs + hooks + skills +
workshop (multi-agent tmux collaboration) + **channel daemon = Lark** (not telegram) +
cron scheduled tasks. Each workshop mate can use Claude Code or Codex: a Lark message is routed to the selected mate, and its explicit runtime reply returns to the group.

> Verified end-to-end in Docker Ubuntu (Linux aarch64 / Node 22 / pnpm / python3): the install flow,
> the lark daemon build+run, the lark tests, the crontab cron backend — all passed (`tests/ubuntu-lark.Dockerfile`).
> Lark attachments ARE supported (image/file/audio/video → downloaded via `lark-cli +messages-resources-download` to the daemon's `attachments/`). Single attachments retain `meta.attachment_path`; conservative multi-image bursts are delivered once with ordered `attachment_N_path` metadata, and Codex receives them as multiple `localImage` inputs in one turn. Claude Code and Codex targets can coexist in one workshop and share the same Lark routing bus. See `docs/MULTI_ATTACHMENT_BATCHING.md` for batching boundaries and recovery behavior.

---

## 1. Prerequisites

```bash
# Node 22.5+ (nvm recommended; install.sh sources ~/.nvm/nvm.sh)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
. ~/.nvm/nvm.sh && nvm install 22

corepack enable                          # enable pnpm
sudo apt update && sudo apt install -y python3 git tmux cron   # basics
# Antigravity channel file reading: plain text needs no extras; Office/ZIP uses
# the system Python 3 above; Linux workers use prlimit. PDF also needs pdftotext.
sudo apt install -y poppler-utils util-linux                  # pdftotext + prlimit
curl -LsSf https://astral.sh/uv/install.sh | sh                # uv (python MCP venv)
```

- **lark-cli**: install it separately and **complete authentication** (your Lark app credentials, requiring read-message permission).
  Verify: `lark-cli im +chat-messages-list --chat-id <some group id> --page-size 1 --format json` returns `{"ok":true,...}`.

`./install.sh` has a dependency precheck at the top that clearly warns about anything missing.

### WSL2

Managed mode requires working systemd as PID 1 and the other host
prerequisites. Without systemd, choose standalone and ensure cron is running
for scheduled work. Neither profile runs during a stopped WSL instance.

## 2. Get the Code + Build

```bash
git clone <repo-url> knowledge-assistant && cd knowledge-assistant
pnpm install --frozen-lockfile
# pnpm 10+ blocks native build scripts by default; rerun esbuild's (needed for the daemon/MCP bundling):
pnpm rebuild esbuild
pnpm build            # produces dist for hooks/core/opennutrition etc. (needed by install's deploy step)
```

---

## 3. Obtain Lark Credentials (3 items)

1. **`self_open_id`** (your own `ou_…`) — the daemon only delivers messages **you** sent (to prevent injection).
2. **Each group's `chat_id`** (`oc_…`) — the groups to listen to.
3. **Each group's `webhook_url`** — obtained in the group via "Add Bot → Custom Bot" as the Webhook
   (`https://open.larksuite.com/open-apis/bot/v2/hook/<token>`). The daemon uses it to send messages back to the group.
   ⚠️ the token is a secret — don't share it, don't commit it to git.

---

## 4. Stage one active adapter

```bash
./install.sh --channel-kind=lark --dry-run
./install.sh --channel-kind=lark
export PATH="$HOME/.knowledge-assistant/shared/bin:$PATH"
ka workshop --help
```

For a new [no-KB installation](components/service-design.md#optional-knowledge-services)
add `--without-kb` to both commands. Edit the installed `config/workshop.yaml`
and configure Lark privately as described in [Lark setup](channels/lark/SETUP.md).
The installer never provisions real credentials. Keep `config/secrets.yaml` mode
0600. Only one adapter should own polling; review the old owner before switching.

## 5. Choose one lifecycle

* **Managed systemd**: follow the [v2 runbook](components/service-design.md).
  Preview `ka services plan` and review the proposed jobs before activating
  them. The native recovery job starts defaults. Check `ka services doctor`.
  Do not add a crontab watchdog or run standalone installation commands.
* **Standalone**: after configuration, start `ka channel start`, optionally
  `ka kb start`, then `ka workshop`. To register client hooks or skills,
  review the appropriate [component switch](INSTALL.md) first.

From a host terminal use `ka workshop check-defaults`, `ka channel status`
and `ka workshop attach`. Detach with Ctrl-b d. The managed tmux server
does not use your terminal's default socket.

## 6. Scheduled tasks

Use `ka cron help` and `ka cron list`. Managed hosts apply reviewed catalog
edits through the native manager. **Standalone only**: `ka cron install`
syncs the catalog to crontab. See the [cron manual](KA_CLI_USAGE.md#ka-cron--declarative-scheduled-jobs).
Verify execution separately from schedule registration.

## 7. End-to-End Verification

1. In the group, **using your own account**, send `hello`; within a few seconds the corresponding CC receives it (with a lark source tag + `chat_id`).
2. The CC calls `reply` (passing `chat_id`) → the group receives `**[#number-name]** …`.
3. `to <another channel>: …` → routes to that CC.
4. After any approved restart, verify a real reply. Reconnection does not preserve interrupted turns.

For isolated adapter tests run `pnpm --dir channels/lark test`.

---

## 8. Troubleshooting

| Symptom | What to check |
|---|---|
| `/api/status` unreachable | the daemon didn't start; look at `~/.knowledge-assistant/channels/lark-daemon/channel.log` |
| `poll_errors_total` rising | lark-cli calls are failing: auth? `lark_cli_bin` path? chat_id? run that lark-cli command manually and read the error |
| CC not receiving | ① was it sent from your own account (self_open_id) ② does config have that group's chat_id ③ does the daemon log show a dispatch ④ is the CC actually connected (does /api/status's channels_online list that name) |
| Can receive but can't reply | is the webhook_url correct, is the custom bot still in the group; check the daemon log for `reply failed` |
| standalone cron not firing | the cron daemon isn't running (WSL: `sudo service cron start`); does `crontab -l` have a `# ka-cron:` line |
| node/pnpm not found (in cron) | cron-run.sh already sources nvm; confirm `~/.nvm/nvm.sh` exists |

---

## 9. Platform Differences Quick Reference (macOS ↔ Ubuntu)

| Item | macOS | Ubuntu |
|---|---|---|
| managed jobs | system LaunchDaemons | systemd services/timers |
| standalone scheduler | LaunchAgents | crontab |
| active channel | Telegram or Lark | Telegram or Lark |
