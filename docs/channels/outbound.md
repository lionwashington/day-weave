# Outbound originals and progress

## Acceptance plan (before rollout)

* Drive the real Channel router + runtime manager with isolated App Server peers.
  Feed a completed generation twice, completion without items, final-only items,
  no assistant text, progress without a final delta, missing start notifications,
  unrelated turns, failed tools and cancelled turns. Compare
  the transmitted bytes, not just the final text. Include ACP and explicit files.
* Try untrusted targets, cron and peer traffic, absolute paths, dot paths, links,
  secret files, concurrent requests, overflow and unsupported transports. No
  contents, prompts, absolute paths or upstream errors in diagnostics.
* Telegram: mock Bot API multipart document, throttling and missing receipt.
  Lark: synthetic bot CLI, original chat only, CardKit fallback, verify temporary
  storage cleanup. WhatsApp: fake linked device, dedicated and self-chat, edits,
  missing/late acknowledgements, both forms of rejection (attribute and child
  node), disconnected device, queued messages,
  echo/restart, duplicate selectors and plain files.
* Regression: existing channel tests, isolated authenticated instances,
  deployment bundles. No real pairing, credentials or production recipients.
  Live vendor acceptance is separate.

## Contract

Channel Core owns the reply lifecycle and receipt accounting. An adapter sends
one immutable byte snapshot as a document, never a compressed preview. A receipt
means accepted by the transport, not read on the phone. Never retry an ambiguous
send. Only retry confirmed rejections with a bounded delay. One failed file
makes the delivery incomplete, without rerunning the model or resending text.
Resolve the actual reply destination before suppressing a duplicate manual
reply: Telegram owner aliases collapse to one chat, separate Lark groups do
not. Provider exceptions are not diagnostic text: the delivery log, HTTP
failure and runtime error response use fixed categories or local notices.
An interrupted scheduled turn is incomplete even if the notice was delivered.

Only an authenticated owner turn can attach originals. Generated images use
the current Codex thread's completed image items. Never scrape arbitrary paths
from prose, scan old pictures or trust a peer/cron request. Codex and Antigravity
may explicitly stage workspace originals through the existing tools-only reply
connection. This does not grant new tool permissions. The active chat owns the
recipient. There is no public download link or second permanent blob store.
Copyparty originals already projected into this turn can be returned directly.

A progress message is not a successful reply. Delay or failure of a preview
must not mask the final result. A bare selector is not a turn. Self-chat must
exclude our own placeholders, text edits, file captions and chunked replies.
Only completed turns publish staged originals. A cancelled or interrupted
turn may return a notice, but never passes its files to a subsequent turn.
Codex final-answer items supersede commentary even without a final delta.
If a completed turn has only commentary, an empty answer or a UI preview
and no deliverable original, report incomplete delivery instead of counting
the preview as a successful reply. A failed staging batch is also reported
unless corrected before the turn ends. Transport ambiguity never triggers
automatic retransmission.

## Using the bridge

For an original the user requested, call the existing owner-bound MCP tool:

```json
{"name":"reply","arguments":{"chat_id":"current","reply_ref":"<current Channel reply_ref>","files":["reports/example.pdf"]}}
```

Copy the reference from this turn only. It expires at completion. Stale or
missing references fail even if another owner turn is active for the same
mate. Never infer a reference from a file or use a previous conversation.
Antigravity requires the existing broker policy to expose `reply` as a
confirmed write. In Codex-equivalent mode only a scoped return to the current
recipient needs no additional review. Review mode still prompts locally.

The response confirms **staging only**. Finish the turn normally. Do not set
`text` in that call or claim delivery before the transport receipt. Regular
files must be owned by this OS user and not group/world writable. Use a
relative path or an absolute path inside the canonical workspace (same
restrictions on sensitive names, links and dot components), or the exact
Copyparty path projected into this turn. Up to five distinct originals and 28 MiB combined
per turn. No automatic upload of markdown links, tool results, URI references,
past turns, arbitrary absolute paths or shell output. The file checks are not
a content classifier: never request or stage sensitive material.

Codex completed image items and ACP assistant image blocks are automatic.
A terminal failure/cancellation revokes a previously seen generated image.
A failed or cancelled attempt that never produced a path does not consume
a file slot or count as a rejected attachment. If no original is available,
the channel reports incomplete generation and preserves the final explanation.
A completed image with no usable path still counts as a rejected attachment.
A completed item without a path may reuse the earlier path for that same
item in that same turn. A text-only adapter gets no file-staging instructions.
For a provider that only returns a path, explicitly stage the requested file.
To resend an earlier Codex image, explicitly pass the absolute path of a
PNG, JPEG or WebP directly inside the bound thread's `generated_images`
subdirectory. The extension and signature must match. Showing a tool preview
with `generatedImage()` is not a channel upload. Never enumerate other threads.

After Channel replacement the Codex bridge uses a single best-effort
`list_channels` read on the first eligible owner turn to reconnect the old
tools session before staging. No global MCP reload or model switch is needed.
If a persistent Codex thread still exposes only `chat_id` and `text`, the
reserved compatibility form is `chat_id="current"` and `text` equal to
`"@files:" + JSON.stringify({reply_ref, files})`. This is accepted only by
the Codex owner bridge, never posted as text, and shares the same checks,
staged bytes, quota and deduplication as the normal call.
Use structured arguments whenever available.

Antigravity broker rules still apply. Legacy consumers without a tools-only
runtime connection retain their prior capabilities.

* Telegram: owner private chat, Bot API document upload. Confirm the chat and
  message ID for every chunk and check the original ID on edits. Document
  creation retries only explicit rate limiting, at most twice. A mismatched
  receipt or network ambiguity requires review.
* Lark: original configured owner group. Requires an app bot in the group,
  file upload and IM send permissions, and lark-cli supporting
  [im +messages-send --as bot --file](https://github.com/larksuite/cli/blob/main/skills/lark-im/references/lark-im-messages-send.md).
  Webhooks alone cannot deliver files. A private temporary file feeds the CLI;
  the text fallback is independent of file delivery. A failed preview may
  fall back to a webhook; an ambiguous final edit must not replay the answer.
  The uploader re-enters
  that directory after shell startup; it must not pick up an unrelated file
  with the same name from the login directory.
* WhatsApp: Baileys dedicated/self-chat, document bytes. A local message ID is
  not success: match the server ACK to both ID and destination. Refused edits
  may fall back to a new message; ambiguous outcomes never trigger a replay.
  Progress edits are throttled, including a heartbeat every 30 seconds while
  editable. If still running, renew at increasing intervals (12, 24, 48, then
  60 minutes). Outside the edit window use a new final. The older Agent API
  is text-only.

## Verification and upgrade

Run `node --test tests/install-failure.test.mjs` before publishing. It builds a
temporary Telegram release and drives real polling and document upload against
a local mock. Source tests alone cannot detect a bundler renaming the
`AbortSignal` constructor checked by the current HTTP client. Keep the
Telegram build's `--keep-names` option when changing the installer.

`ka channel status --json` exposes process-lifetime `files_accepted_total`,
`files_rejected_total`, `files_unknown_total` and the last completed stream's
`last_delivery_timing` in milliseconds (preview setup, queue until runtime
start, first text from dispatch, runtime and final delivery). These intervals
overlap. A missing value is not zero. WhatsApp linked devices also expose
`last_intake_timing` from local arrival, including pre-dispatch wait and media;
it can refer to a different turn. Neither measures phone-side delivery.
`codex_image_failure_turns_total` counts owner turns with one or more failed
or cancelled image attempts, even if a later attempt succeeds. It measures
generation, not the number of undelivered files.

Update the CLI/ops and active Channel bundle together, drain and restart
Channel. Refresh runtime MCP discovery for the new file schema. Reload idle Antigravity
hosts for inline images; new hosts only emit them to opted-in channels.
No pairing, config migration or new keys required. Verify a disposable
document and image with the intended recipient before relying on delivery.
Roll back the same code components together. Never replay an uncertain send.
