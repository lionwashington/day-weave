# Multi-attachment inbound batching

For the optional shared read-only backend and its different path contract, see [Copyparty inbox](components/copyparty-inbox.md). The legacy cache paths below apply when it is disabled.

## Contract

One owner action containing several related images must become one channel
delivery, one runtime turn, and one streamed reply. Attachment order is stable.
Legacy single-attachment consumers continue to receive `attachment_path` and
`attachment_kind`; batch-aware consumers also receive `attachment_count` and
ordered `attachment_N_*` metadata. Codex receives the same ordered set as
multiple `localImage` items in one `turn/start` request.

## Telegram

Telegram media messages with the same `chat_id` and `media_group_id` form an
exact album. The daemon persists the pending update references, advances its
offset, and resets a one-second trailing timer for each member. A flush downloads
the members concurrently, preserves update order, and dispatches once. Pending
groups are rescheduled on daemon startup. Messages without `media_group_id`
retain the immediate legacy path. A later standalone message or different album
is an exact boundary and flushes the older group first, preserving input order.
That includes members appended while the earlier snapshot is downloading:
they must be drained before a later message can change the sticky target.

## Lark

The current polling interface exposes no album identifier. The daemon therefore
uses a conservative burst rule: image-only messages must have the same chat,
sender, thread scope, minute timestamp, and consecutive non-zero
`message_position` values.
A trailing image burst is persisted for one additional poll. The next poll
either joins compatible leading images or flushes the carry. Text, sender,
timestamp, position gaps, and routing boundaries end a burst. This adds at most
one poll interval to a standalone Lark image while avoiding speculative merging
across unrelated requests.

Resource downloads run in ordered groups of at most four per chat. With
Copyparty enabled, a burst over the 20-file limit (including any carry from
the previous page) is not downloaded, split into model turns or sent as a
partial set. The daemon attempts one notice asking the sender to divide it.

## Failure behavior

- A failed member download does not discard successfully downloaded siblings.
- A member that arrives after its group's flush has started remains pending and
  is delivered in the next ordered turn instead of being removed with the
  in-flight snapshot.
- Stable platform/message identifiers become the batch id and dedup evidence.
- Platform cursor/watermark changes and pending batches are written to private
  daemon state; no credentials enter batch metadata or logs.
- Models receive only the exact downloaded paths named by the delivery and must
  not enumerate a shared attachment directory.
- Telegram: a failed pre-dispatch route write is retried automatically. If the
  last consumer disconnects during download, the album remains pending until
  a consumer returns. If the final state write fails after dispatch, the running daemon
  retries just the write. A crash before that write succeeds can still replay
  the pending snapshot. A stable `batch_id` helps diagnose this narrow window.
- Lark: claim the batch **before** dispatch. A rejected state write leaves the
  batch unclaimed; a crash after a successful claim does not replay it. These
  cursor semantics do not guarantee exactly-once downstream delivery.

## Observability

`/api/status` exposes `pending_attachment_batches`. Telegram also reports
`failed_attachment_batches` and degraded inbound health for a failed flush.
Waiting for a consumer alone is not a failure. Telegram logs a count-only
`media group flush` event; Lark logs a count-only
`image batch flush` event. Neither log entry includes captions, file paths, or
credentials.

## Regression coverage

- Exact Telegram albums, including members returned in separate polls.
- Telegram standalone images and non-image attachments retain old behavior.
- Lark same-poll and cross-poll image bursts, plus every grouping boundary.
- Restart with a persisted pending group flushes once.
- Core metadata remains all-string for MCP consumers.
- Codex creates one turn with ordered `localImage` inputs.
- Download failure, sticky routing, multi-target routing, replay, and streaming
  behavior do not regress.
