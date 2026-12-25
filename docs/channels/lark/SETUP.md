# Lark Channel installation and checks

Lark uses the shared Channel router and Workshop registrations. Each
configured group has its own owner filter, cursor and last target. A user
identity reads messages; a bot sends cards and files. The group's webhook
allows text replies when cards are unavailable. None of those capabilities
proves that the others work.

Use [managed services](../../components/service-design.md) (systemd on Linux,
system LaunchDaemons on macOS). Private installations use an authenticated
Unix socket, not a public HTTP listener. The optional
[Copyparty inbox](../../components/copyparty-inbox.md) gives the selected
mate read-only originals. Do not add a cron watchdog or a second poller.

## 1. Prerequisites

- **Node 22.5+**: `node -v`
- **pnpm**: `npm i -g pnpm`
- **lark-cli**: installed and **authenticated** (logged in with your Lark app credentials; needs `im:message`/read-message permission).
  The daemon uses `im +chat-messages-list --as user` and downloads as that user.
  Bot message, CardKit and file permissions are separate. Verify using the checks below.
- This repo is cloned and `pnpm install` has been run (needed for the esbuild bundle step).

---

## 2. Get Lark Credentials (3 items)

1. **`self_open_id`** (your own Lark open_id, `ou_…`) — the daemon only delivers messages **you yourself** sent (anti-injection).
   - How to get it: query yourself in the Lark Open Platform "API Explorer", or use `lark-cli` (e.g. a contact query) to obtain `open_id`.
2. **Each group's `chat_id`** (`oc_…`) — the groups to listen to.
   - How to get it: list groups via `lark-cli`, or check the group settings; you can also send a message and grab it from the API Explorer.
3. **Each group's `webhook_url`** — the daemon uses it to **send messages back to the group**.
   - How to get it: in that group, "Add Bot → Custom Bot" → copy its Webhook URL
     (looks like `https://open.larksuite.com/open-apis/bot/v2/hook/<token>`).
   - ⚠️ The token in this URL is a secret — **don't share it, don't commit it to git**.

---

## 3. Deploy + Configure

```bash
# Build & deploy the daemon bundle. Make lark the active kind:
./install.sh --channel-kind=lark --only lark-daemon
```

This produces `~/.knowledge-assistant/channels/lark-daemon/` (a self-contained `daemon.mjs` + the
`daemon.sh`/`start.sh`/`stop.sh`/`status.sh` scripts; no `.ts`, no `node_modules`). The daemon reads
config + secrets from the SHARED `~/.knowledge-assistant/config/` bucket — there is no per-daemon
`config.json`.

**Non-secret tuning** — `~/.knowledge-assistant/config/config.yaml` (template: `config/config.example.yaml`):

```yaml
channel_kind: lark            # makes lark the active daemon
channels:
  lark:
    port: 9876
    poll_interval_seconds: 1  # default for groups without an override
    page_size: 10             # integer from 1 to 100 (per-group dedup window)
    lark_cli_bin: lark-cli    # path or $PATH name
```

**Secrets** — `~/.knowledge-assistant/config/secrets.yaml` (`chmod 600`; template: `config/secrets.example.yaml` has a commented `channels.lark` block):

```yaml
channels:
  lark:
    self_open_id: "ou_your_openid"
    groups:
      oc_group1_chatid:
        name: "Test Group 1"
        webhook_url: "https://open.larksuite.com/open-apis/bot/v2/hook/xxx"
        poll_interval_seconds: 5   # independent interval; may be faster or slower
      oc_group2_chatid:
        name: "Test Group 2"
        webhook_url: "https://open.larksuite.com/open-apis/bot/v2/hook/yyy"
```

- 🔴 `self_open_id` and the per-group `webhook_url` come **only** from `secrets.yaml channels.lark` — never from `config.yaml` or the environment. `secrets.yaml` holds the webhook token; **never commit it** (it is `chmod 600` and gitignored).
- The daemon **fails closed**: an empty/missing `self_open_id` means it refuses to start (run `ka doctor` to surface a misconfig).

---

## 4. Start and inspect

On a managed installation, review `ka services plan` and
`ka services apply` before `ka services apply --execute`. For a code-only
upgrade you can instead use the [optional service agent](../../components/service-agent.md).
Use `ka channel start` only on a standalone installation.

```bash
ka services status channel
ka channel status
ka doctor
```

## 5. Verify the service account

Use the installed service account, not the administrator's interactive CLI.
The daemon makes an immediate first poll of each group, then observes the
configured intervals. The CLI reads that evidence without prompting, probing
another identity, or sending a message. Require healthy inbound, all groups
checked and no current poll issues. Group counts are **since process start**;
a stale or failed group can still have succeeded earlier.

On macOS test before GUI login and again after login. If a login shell works
but the service reports authentication failure, check credential availability
to that user in the LaunchDaemon context. Do not copy a login keychain or add
tokens to the plist. On Linux also check the service user's executable path.
A noninteractive process cannot complete an interactive authorization.
Set `lark_cli_bin` to one executable name or absolute path, not a shell line.

## 6. Connect a Workshop mate

Configure the mate in `config/workshop.yaml`. Check `ka workshop check-defaults`
for managed defaults or start the declared mate via `ka workshop start <name>`.
Inspect the intended registration with `ka channel status`; use
`ka workshop attach` for console access.

## 7. End-to-end Verification

1. From the configured owner account send `to main: hello` to a registered
   test mate. Verify one delivery and one response in the same group. Send a
   plain follow-up to check sticky routing. A new group has no default target.
2. Verify CardKit independently of webhook fallback. Check
   `last_card_start` and the final message in the group. A successful webhook
   does not prove the bot can send a file.
3. Send a synthetic document, then request the original back. Compare bytes
   privately. Check `last_file` and the original counters. Never resend an
   uncertain upload automatically. Test a split image burst as one request.
4. After a drained restart confirm the roster, polling and another test
   message separately. With zero targets the poller holds its watermark;
   this is not an unlimited offline queue.

## 8. Troubleshooting

| Observation | Next check |
|---|---|
| Service unreachable | Inspect `ka services doctor channel` and local authentication. Do not assume a loopback port is available. |
| User poll authentication / permission | Service account login and credential access / user read scopes and group membership, respectively. Hints are not proof of token expiry. |
| CLI unavailable / timeout | Service PATH, binary, CLI version and network; don't run a login prompt in the daemon. |
| Polls healthy but no receipt | Check the configured owner ID, chat, message type, target registration and last route. |
| Card fallback | Check app bot membership, message send and CardKit write access. Verify text delivery separately. |
| File rejected / unknown | Check bot file and message permissions and the group before any manual retry. |
| Duplicate delivery | Keep logs and IDs private; compare watermarks and receipts without editing live state. |

## 9. Running Tests (no real Lark needed)

```bash
pnpm --filter lark-channel test
```

The e2e uses a fake lark-cli (script) + mock webhook + the real channel-core daemon, with zero dependency on real Lark, verifying the full send/receive/filter/dedup/routing.
</content>
