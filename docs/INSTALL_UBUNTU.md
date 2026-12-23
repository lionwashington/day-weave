# Installing the full ka stack on Ubuntu (incl. WSL2) — with the channel daemon on Lark

Install the entire knowledge-assistant stack onto a single Linux machine: ka CLI + the various MCPs + hooks + skills +
workshop (multi-agent tmux collaboration) + **channel daemon = Lark** (not telegram) +
cron scheduled tasks. Each workshop mate can use Claude Code or Codex: a Lark message is routed to the selected mate, and its explicit runtime reply returns to the group.

See [Lark setup](channels/lark/SETUP.md) for adapter configuration and the
[service runbook](components/service-design.md) for systemd. A container
smoke test does not verify host service activation or live Lark delivery.

---

## 1. Prerequisites

```bash
# Activate Node 22.5+ in the build shell before running install.sh.
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
. ~/.nvm/nvm.sh && nvm install 22

corepack enable                          # enable pnpm
sudo apt update && sudo apt install -y python3 git tmux
# Standalone scheduling only: sudo apt install -y cron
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
pnpm build
KA_HOME="$PWD" shared/bin/ka help
```

For CLI-only development use `pnpm build:cli` instead of the full build.
If esbuild is blocked, review the build approvals in `pnpm-workspace.yaml`
and rebuild the approved dependency before continuing. Do not ignore build
failures. The installer bundles Commander into `shared/cli/dist/ka.mjs` and
retains `shared/bin/ka` as the entry point. The installed CLI needs Node,
not pnpm or the checkout. Existing Python and shell executors are still used.
See the [command reference](CLI_REFERENCE.md).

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
| CLI bundle missing | Check `shared/cli/dist/ka.mjs` under the installed root; review the build and installation result. For a checkout run `pnpm build:cli`. |
| Node missing or wrong version in a scheduled job | Check the job's effective PATH. The launcher uses the first Node there, then checks the installed `shared/cli/node` link and common system paths if Node is absent. Check the managed service PATH separately from your login shell. |
| Managed timer registered but no successful run | Check `ka services doctor`, `ka cron status NAME` and `ka cron history NAME`. A registration is not a delivery receipt. Do not add a second crontab entry. |

---

## 9. Platform Differences Quick Reference (macOS ↔ Ubuntu)

| Item | macOS | Ubuntu |
|---|---|---|
| managed jobs | system LaunchDaemons | systemd services/timers |
| standalone scheduler | LaunchAgents | crontab |
| active channel | Telegram, Lark or [WhatsApp](channels/whatsapp/SETUP.md) | Telegram, Lark or [WhatsApp](channels/whatsapp/SETUP.md) |
