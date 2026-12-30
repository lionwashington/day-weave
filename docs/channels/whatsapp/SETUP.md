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

   **Self-chat:** check `self_chat: true` and use the linked phone's Message
   Yourself conversation. Test `to main` followed by `hello`, then switch
   targets and send an uncaptioned file. An outgoing DM to another contact,
   an incoming DM, a group message or a KA reply must not trigger a turn.

## Shared routing (all WhatsApp transports)

Telegram, Lark and WhatsApp use the same routing parser and selection rules.
Send `to main` without quotes to select a mate. The channel confirms the
selection locally; no empty request goes to a model. A name or number works
with `to` or `2`. A colon is optional: `to study hello`, `to study: hello`
and `2 study：hello` all switch and send. A leading quote escapes routing:
`'to study` sends literal text to the previously selected mate.

- Subsequent plain messages and uncaptioned attachments use the last single
  selection, even after a daemon restart. Multi-target messages such as
  `to study,life: hello` and broadcasts such as `to all: hello` do not replace it.
- With no selection the channel asks for a target. An offline or unknown
  target is reported, never silently redirected. Select another mate explicitly.
- **Privacy change for Message Yourself:** after upgrading from command-only
  mode, previous destinations are not reused. Select a mate once. From then on,
  treat this chat as an AI conversation, not a private notepad. Ordinary notes
  and files also go to that mate. No history is replayed. The reserved `[KA]`
  prefix on every reply chunk prevents feedback loops; do not strip it.

For [in-chat turn controls](../../KA_CLI_USAGE.md#in-chat-turn-controls)
such as `to study: /interrupt Use the corrected problem`, send a text
message to one mate, including in Message Yourself mode.

## If connected but silent

Start with `ka channel status`. The human view reports `baileys self-chat` or
`baileys dedicated`, connection state, pending work and delivery failures.
Linked devices are event-driven: a missing poll timestamp is not an outage.
Try `to main` then a separate test message. A selection confirmation is
generated locally; only the second message should need a model response.

Compare the private status JSON's `self_inbound` before and after sending a fresh
message from the paired phone to itself. Counters restart with the daemon.
`notify` counts live events after transport filtering, `append_ignored` non-live
items, and `echo_ignored` framed replies. Check `lid_ready` and `identity_rejected`
for address issues, `no_payload` for unsupported bodies, and `invalid`,
`before_pairing` or `duplicate` for rejected events. `accepted` and
`last_message_at` include selectors and routing misses, not just model
dispatches. Check `dispatches_total` and reply counters separately.
No numbers, text or message IDs are included in these diagnostic counters.

## Behaviour and recovery

- Only new direct messages from the allowed owner are dispatched. Self-echoes,
  history imports, groups, reactions and view-once content are not supported.
  Opaque linked IDs must resolve to the allowed phone address. Replies go
  only to that address. No automatic forwarding to a different number.
- Incoming image, audio, video, sticker and document originals go through KA's
  attachment pipeline (Copyparty or private staging). The linked adapter caps
  files at 32 MiB and checks length and SHA-256. Use document mode to avoid
  phone-side image compression. Linked devices deliver requested originals
  as documents, not re-encoded previews. See [outbound files and status](../outbound.md).
- A routed turn posts a framed placeholder immediately, including in self-chat.
  Short replies edit it in place. Long-running turns renew the preview with
  increasing intervals, capped at one renewal per hour. Progress is best effort; long or multipart
  replies may finish in new messages. After long waits check `ka channel status`
  for intake vs runtime timing. A selector alone never opens a preview.
- Recent IDs are reserved before tool execution. If the process dies during
  dispatch, check the result before resubmitting. A local ID alone is not
  success; the driver checks the matching server acknowledgement. This is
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
This legacy adapter keeps its existing read/typing and text-only behavior.
An automatic file attempt reports incomplete delivery; no transport switch.

## Offline verification

Run `pnpm --filter whatsapp-channel test` and `pnpm test:local-auth`.
These use temporary storage, synthetic platform messages, real local transport
authentication and test Codex peers. Real phone pairing and live delivery
remain separate activation checks.
