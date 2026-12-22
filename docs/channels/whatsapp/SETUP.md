# WhatsApp channel

KA supports the [OpenClaw dedicated and personal number patterns](https://docs.openclaw.ai/channels/whatsapp):
one [Baileys](https://github.com/WhiskeySockets/Baileys) linked device inside the
existing Channel process. No public webhook, new service, browser or OpenClaw
installation. One installation selects one transport and one owner.

**Privacy and account risk:** Baileys is an unofficial WhatsApp Web client.
[WhatsApp messaging guidelines](https://www.whatsapp.com/legal/messaging-guidelines)
restrict unofficial clients; a linked account may be restricted. Prefer a dedicated
number. With a personal number, only pair with the account holder's consent.
Message filters protect KA routing; they do **not** limit the device's underlying
account access. Protect the device store as an account credential. Use separate
OS users and private KA roots for different people.

## Installation and pairing

1. Use Node 22.13+ with built-in SQLite. Follow [installation](../../INSTALL.md)
   for the target OS user; select `./install.sh --channel-kind whatsapp` at the
   deployment step. When switching a working installation, drain tasks and stop
   its old channel **before** changing kind. Upgrade CLI, shared readers and
   daemon together; `--only whatsapp-daemon` is for a compatible installation.
   For pre-WhatsApp KB installations also rebuild and deploy the core CLI,
   hooks and KB MCP: older bundles only recognize Telegram and Lark.
   The installer verifies the bundled Baileys driver and WASM offline.
2. Merge these fields into the existing `config/config.yaml` (no repeated keys):

   ```yaml
   channel_kind: whatsapp
   channels:
     whatsapp:
       transport: baileys
       self_chat: false
       port: 9875
   ```

   This port applies only to legacy loopback. Keep private socket authentication
   enabled on shared hosts. Use `ka auth status` to check.
3. In the target user's private `config/secrets.yaml` (mode `0600`), for the default dedicated mode supply
   **two distinct**, quoted international numbers, each starting with `+`,
   country code, digits only. Both must already use WhatsApp. Do not put numbers
   or keys in command lines, logs or tickets.

   ```yaml
   channels:
     whatsapp:
       service_number: ""  # dedicated account that scans the QR
       owner_number: ""    # the one person allowed to DM the service
   ```

   **Personal number instead:** explicitly set `channels.whatsapp.self_chat: true`
   in config.yaml. In secrets.yaml set only `channels.whatsapp.owner_number`;
   omit the service_number key completely. Never reuse a different pairing's
   state; neither equal numbers nor missing fields implicitly enable this mode.

4. With Channel stopped, run **`ka channel login`** as the service OS user
   in a private, interactive host terminal. On the dedicated service phone
   (or the owner's own phone for self-chat) open
   WhatsApp → Linked devices → Link a device. Scan the current QR within
   two minutes. Do not photograph, redirect or forward it. The service account
   must match the configured number before a link is selected.
   No SSH login for a service user is necessary;
   an administrator can use a local terminal as that user.
5. Review `ka services plan` and use the normal service apply/start procedure.
   Reconnect mates if switching platforms. Check `ka channel status --json`
   privately: look for `transport: baileys`, `paired: true`, `connection: connected`,
   healthy inbound and registered mates. In dedicated mode, from the **owner's** WhatsApp send
   `to main: hello` to the **service number**, then `to study: hello` and an
   unprefixed follow-up. Verify one response per message. The normal KA router
   handles names, numbers, explicit broadcasts and sticky routing; without
   a selection it asks for one. Send a test document and verify its bytes.
   Confirm a different sender and a group cannot trigger a turn.

   **Self-chat:** check `self_chat: true` and use WhatsApp's Message Yourself.
   Start **each** message or file caption with `to study:` (or another single
   name or number, e.g. `to 1: hello`). Both colon styles work. No implicit
   follow-ups, broadcasts or uncaptioned media. A plain note must not trigger a
   reply. Replies always start with `[KA] ` including every chunk of a long
   response. Never strip this prefix in transit. Verify an outbound DM to
   another contact does not trigger KA even with a command prefix.

## Behaviour and recovery

- Only new direct messages from the allowed owner are dispatched. Self-echoes,
  history imports, groups, reactions and view-once content are not supported.
  Opaque linked IDs must resolve to the allowed phone address. Replies go
  only to that address. No automatic forwarding to a different number.
- Incoming image, audio, video, sticker and document originals go through KA's
  attachment pipeline (Copyparty or private staging). The linked adapter caps
  files at 32 MiB and checks length and SHA-256. Use document mode to avoid
  phone-side image compression. Replies are text, not file uploads.
- Recent IDs are reserved before tool execution. If the process dies during
  dispatch, check the result before resubmitting. A send acknowledgement is
  not a read receipt. Unknown send outcomes are not automatically retried.
- `reconnecting`: allow backoff. `session_replaced`: stop competing clients.
  `access_denied`: check the service account. `pairing_required`: stop Channel,
  repeat private login, then start it. A failed login does not replace the
  last working session. Unlink obsolete devices from the service phone.
- Protect `$KA_STATE_DIR/whatsapp/` (default `$KA_HOME/state/whatsapp/`):
  it contains the selected pairing, private SQLite credentials including
  device keys, a lease and routing state. Keep it outside Git and workspace
  backups. Prior successful device stores are retained on relink. Do not
  repurpose an installation or copy its credentials to another user.
- Rollback: stop Channel, restore the prior selector and service plan, reconnect
  mates. Keep prior credentials and state. There is no automatic fallback.

## Existing Agent API installations only

[WhatsApp no longer supports adding new third-party agents](https://faq.whatsapp.com/1050934623978152).
If you already have one, explicitly select `transport: agent` and provide
`channels.whatsapp.token` in the private secrets file **instead of** linked-device
numbers. Only the agent creator can chat. This adapter uses outbound long
polling, not QR login. Agent chats are not end-to-end encrypted. Never run
two pollers with one key. Protect the daemon's private `state.json`.

## Offline verification

Run `pnpm --filter whatsapp-channel test` and `pnpm test:local-auth`.
These use temporary storage, synthetic platform messages, real local transport
authentication and test Codex peers. Real phone pairing and live delivery
remain separate activation checks.
