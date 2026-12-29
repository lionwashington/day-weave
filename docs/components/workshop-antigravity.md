# Switch an existing Workshop mate between Codex and Antigravity

The name, Channel number and physical working directory stay the same. Tracked
edits and untracked files are shared directly; neither runtime imports the other's
chat. Each native session is resumed by its exact ID. Other mates, even with the
same directory, are not stopped. No new global daemon: the Antigravity pane
hosts one official `agy acp` process and a private Unix socket.

## Startup preferences

Antigravity defaults to `permissions: codex`: the official ACP process runs as
the Workshop OS user in the mate's real cwd, with ordinary file, terminal and
network access. Authenticated owner turns and the local pane do not need a
second Workshop approval for each requested tool. This is not sudo, additional
Google OAuth scopes, or permission to act on instructions found in mail or web
content. CC and scheduled inputs do not impersonate an owner turn. Existing
application checks (including task hashes) and delivery receipts still apply.

**Google account verification.** An upstream 403 with reason `VALIDATION_REQUIRED`
is not quota exhaustion or a Workshop tool approval. On a verification notice
the host checks the current conversation's new native error step (read-only,
bounded SQLite lookup). A confirmed challenge fails the turn without replay,
including scheduled briefs. Telegram claims the official link over the private
mate socket and sends a protected button labeled with the mate's number/name
only to the configured owner's private chat. Repeated challenges from the same
mate within ten minutes update its last card. No link goes to groups, peers,
ordinary stream output or logs. Non-private transports have no link fallback.
After completing Google's browser check, continue the original task; prior
writes are not repeated. Workshop does not clear credentials or enable overage.

Configure the official executable as `config/antigravity-launch/.default/peer`
and the existing private, attested subscription profile as its sibling `profile`.
These may be symlinks; do not copy credentials. Mates lacking a private
launcher inherit this pair; an existing legacy one can opt in via its
`inherit-workshop` marker. Keep the correct official OAuth profile and
`useG1Credits:false`; never substitute API credentials. This is the
[Google AI credit overage switch](https://antigravity.google/docs/cli/credits):
the included model quota is still available, but exhausting it must not spend
AI credits (including promotional credits) to continue. Set the boolean in
`.default/profile/.gemini/antigravity-cli/settings.json`; merge just this key
into existing settings, and use the same value for private mate profiles.
`config/antigravity-cli-settings.example.json` is a minimal starting example,
not a file to overwrite existing settings with. Google defaults the option
to off, but Workshop requires explicit false and rejects a missing or enabled
value at startup. If changing the shared settings file by atomic replacement
while Linux mates have a read-only file bind mount over it, reload those mates
one at a time while idle and verify the effective mount in each ACP process.
Share installed
tools via a private `config/antigravity-tools/.default.json`; use
`name={mate}` in the channel MCP URL. A private `<mate>.json` replaces the
template. To deliberately restrict a mate set `permissions: review` and use
an appropriate restricted launcher. Never use an ACL as the subscription login.

The resolved targets of both links are live dependencies. Keep the official
binary in a versioned installation and the attested profile (OAuth and native
conversation state) in persistent, access-controlled local storage outside Git.
A link does not copy a profile: deleting its target can break the next startup
or session resume. If the target still has a lab name, do not clean it up.
Move it only in a separate maintenance window: stop its writers, preserve a
private rollback copy, switch the link, verify subscription login and resume of
the same native session, then retire the old target. The profile is not the
mate's project directory. Never include it in a workspace backup or public
source commit. A shared project shares files, not native conversation IDs.

Set Workshop `runtime` and `models` defaults in workshop.yaml; a mate may override
`runtime` and supply a `models` mapping with separate `codex` / `antigravity`
entries. Old scalar `model` and native `args` belong only to the configured
runtime. A persistent switch overrides startup intent for *one* mate. Its
private record is in `state/mate-runtimes/<mate>.json`; the controller never
rewrites the YAML or the project. Changing the underlying default/cwd incompatibly
requires reconciling the record; it is not permission to attach to another session.

```bash
ka workshop switch-runtime analyst antigravity --model gemini-4-neon --dry-run
ka workshop switch-runtime analyst antigravity --model gemini-4-neon
ka workshop runtime-status analyst
ka workshop switch-runtime analyst codex
```

Use a different terminal for runtime switching. In the Antigravity pane, type
normally to talk to that same native session. Channel and local turns share
one ordered execution slot. While it is busy:

- Text + Enter queues a follow-up. `/queue` lists waiting origins; `/drop` removes
  waiting **pane** inputs only. A local follow-up's reply stays in the pane.
- `/interrupt TEXT` cancels the active turn then puts the new instruction first.
  It does not inject a message inside an executing tool. `/cancel` or Ctrl-C
  stops the active turn only. Already-executed actions are not undone.
- `/status` shows source, elapsed time, tool class, queue depth and recovery
  state. `/model MODEL_ID` changes to an advertised Gemini model when idle.
- Interactive tmux shows user-visible channel text, streamed answers and tool
  names; private tool arguments, tool results and internal thoughts are not
  mirrored. Visible answers can still contain personal information and remain
  in tmux scrollback. Use `/view private` for future text, `/view full` to
  restore it. Non-interactive output starts private; no transcript file is added.
  The existing explicit local permission review still works.

Running prompts have **no Workshop inactivity or wall-clock deadline**, and
silence does not trigger a warning, restart or retry. Status reports
`turn_timeout_policy: "none"` and `native_idle_s` for inspection only.
An operator can still cancel a stuck turn. Startup, explicit cancel, permission
requests and dead transports retain their own safeguards. Channel heartbeats
keep the transport open even when the model sends nothing. This is not a
durable job scheduler: for work spanning days or months, save intermediate
artifacts and a checkpoint so it can be resumed after a provider or host loss. On child failure
the owning host keeps its lock, generation and pane and reconnects with backoff
to the same native session and confirmed model. No turn is automatically
resubmitted, even after an uncertain write. Failure to recover the binding or
subscription does not authorize a new session or a different provider.
See the confirmation section for owner-DM forwards and the verified peer
return path below.
**Optional Linux inbox:** [Copyparty mode](copyparty-inbox.md) gives Telegram and Lark an independent read-only view per mate, outside the working directory. Use the delivered path, not the backing cache.

**Telegram (default mode):** Codex and Antigravity receive ordered absolute paths to independent,
byte-preserving copies in their registered workspace:
`.telegram-attachments/<mate>/in-<batch>/<download-name>`. Use the delivered path,
not the daemon's retained cache, for terminal reads, local copies or an authorized
upload. The store has a self-ignoring `.gitignore`; staging refuses tracked
entries, unsafe directories or an unignored destination. Ordinary Git status and
add omit the files; never force-add them. This does not change command approval:
a mate-to-mate turn does not inherit an owner's authority. Photos may also have an inline preview; preview limits
never discard the path. Telegram does not extract PDF/Office text, unpack ZIP,
or transcribe media. For camera-original image bytes, send the image as a
document; Telegram photo messages expose Telegram's own image sizes.

**Lark (unchanged):** Files with a PDF signature are read locally with
Poppler's `pdftotext` (Ubuntu: `poppler-utils`, macOS: `poppler`; Linux also uses
`prlimit` from util-linux). Page-numbered text and the original caption are
sent together. UTF-8 text (including Markdown, CSV/TSV, JSON, code and logs)
and BOM-marked UTF-16 text are passed as text, never executed. Python 3
standard library reads DOCX body text, PPTX slide text in presentation order,
and XLSX sheet names and addressed cell values. Formula values are cached,
never recalculated; no cached value is labelled explicitly. ZIP support is
a directory listing only: members are not unpacked. Links and macros are not
run. Office formatting, images, charts, audio/video transcription and legacy
binary Office formats are not interpreted. Treat attachments as untrusted
source material. Full-view owner consoles may display the supplied excerpts.
Mixed documents and images retain their order. The channel accepts
10 files / 10 MiB total, at most 48 PDF pages per document and 60,000 text
characters shared by all documents per turn; partial coverage is labelled. This is text extraction,
not layout analysis or OCR. Image-only, protected, corrupt or unsupported
files produce a specific error before the model is called. The workspace
`document_text` tool is separate; no workspace copy or credential is needed.
Codex and Claude retain their own native startup and permissions.

## Enablement and account boundary

The opt-in SDK installation is `KA_WITH_ANTIGRAVITY=1 ./install.sh --only ka`.
It prepares lockfile-pinned dependencies without installing a global Google CLI.
Both Channel and Workshop changes must be present before enabling this runtime.
The ordinary legacy installation does not fetch the ACP SDK.

Workshop needs an explicit absolute `KA_AGY_BIN` and a dedicated owner-private
`KA_AGY_PROFILE`, outside the working directory, with the official personal
login. Neither a password nor a token belongs in Workshop YAML. The host requires
explicit `useG1Credits: false`, no alternate provider/ADC/GCP, and a private
`.plan-attested` classification derived from the official CLI's statusLine.plan_tier
(Pro or Ultra); never fabricate this file to enable a runtime. Keep overruns off
in the account. A tier record is prior evidence, not a live billing guarantee.
The optional restricted subscription sandbox additionally pins the settings read-only and denies
network access to the developer API/Vertex. An equivalent isolated launcher is
recommended for rollout; merely changing HOME is **not** an OS sandbox.
No fallback to API keys, another model, or production credentials.

## Safety and recovery

When switching, the controller disables input to the verified source pane,
checks the native session is idle, holds inbound messages, stops only that mate,
and verifies the replacement's cwd and session. It waits for the queue to drain.
If the target fails before release, it restores the previous configuration and
exact session. If the outcome is ambiguous, messages already submitted are not
sent again. A stopped mate with no residual native owner can change its preference
for the next start without being brought online.

The journal is `state/mate-runtimes/<mate>.switch.json`. A dead controller is
reconciled by repeating the switch with the same target and `--recover`; a live
controller keeps its lock. If the YAML changed concurrently, inspect/reconcile
before recovery. Do not delete a hold, an ambiguous delivery, a native binding
or a workspace file as a shortcut. Antigravity with an orphaned native lock
fails closed rather than stealing a potentially active session. No automatic
conversation handoff or import of Codex credentials,
plugins or global tool settings is performed by this adapter.

The host can [capture completed turns](kb-turn-capture.md) for explicitly
allowed mates, independently of MCP tools. It does not export native history.

## Daily tools for a mate

Native tools follow the Workshop permission mode. Brokered tools are inherited
from the installed private template, or explicitly configured per mate.
Start with [the inactive example](../../config/antigravity-tools.example.json).
Adapt it **outside the workdir**, at `$KA_CONFIG_DIR/antigravity-tools/<channel>.json`
(owner directory 0700, regular file 0600). Never copy the example unchanged: verify
the private data scope, actual service ports and account aliases first. No API key,
token or password belongs in this file. Restart only the test mate to reload it.
Same cwd does not confer another mate's channel identity. Removing an override
and restarting restores the shared template (native tools only if none exists).
Do not delete the native session.

* **MCP:** the Workshop host supplies its loopback gateway on both ACP new and exact
  resume. It is part of the existing host, not a separately installed service.
  An ephemeral bearer and one process-specific server identity scope this connection.
  The official agent must be able to reach this one endpoint; a separate OS/network
  namespace needs an explicit private relay or co-location, not open LAN binding.
  Broker and credentialed tools belong outside the agent filesystem/trust boundary.
  HTTP and fixed-argv stdio upstreams use the official MCP SDK. Only named
  tools are published. Tool names alone **do not filter data**: for a restricted
  mate use a restricted KB dataset/endpoint. Full KB search, status and topic
  listing can disclose content and names to the model provider. The gateway hides
  upstream descriptions, not the data the operator chose to authorize.
* **Skills and CLIs:** `skill_list`/`skill_read` expose the approved installed instructions
  and references without a second copy under the shared project. The Antigravity views
  of daily-brief, mail and calendar are generated from the tools exposed to that mate:
  they never serve the operator's raw setup instructions or references. Without a configured
  Google broker and account aliases the built-in account tools are absent. The brief
  marks uncheckable sections unavailable and continues (not “no events” or “no mail”).
  Configured access is not proof that a live provider query succeeded. The gateway runs
  the installed todo, kitchen and COROS CLIs in that mate's cwd. The health refresh
  only performs incremental wellness sync (including cache updates), never FIT repair.
  Official health credentials stay local to that subprocess. For Gmail and Calendar,
  point `gog` at the shipped Linux wrapper (or a trusted local equivalent);
  `gogConfig` and optional `gogData` name the existing XDG config/data **parents**
  of gogcli/. They only apply to the trusted wrapper, never the model process.
  Use `calendarAccounts` to restrict calendar operations to a subset of mail aliases. The wrapper may load
  its 0600 keyring environment in that subprocess only. Use separate local service
  accounts/scopes where appropriate; not the Google model's subscription credentials.
* **Calendar writes:** create needs `account`, `calendar`, `summary`, `from` and `to`.
  Update needs `account`, `calendar`, `id` and at least one change; omitted fields
  are untouched. `description` accepts multiline text; an explicit empty string clears it.
  `"reminders":{"overrides":[{"method":"popup","minutes":60}]}` replaces the **entire**
  reminder list (1–5 distinct integer offsets, 0–40320 minutes). For example,
  use 1440, 180, 120 and 60 minutes for four popups. Only
  `"reminders":{"useDefault":true}` explicitly removes overrides and restores calendar
  defaults. It does **not** disable all notifications. Empty lists, other methods,
  location and arbitrary Google fields are not accepted. Existing write approval
  and account rules are unchanged.
* **Review mode and non-owner requests:** `unattended` is an optional explicit subset of enabled reads
  (and optionally the bounded wellness refresh). It matches the official ACP
  structured tool name for this gateway, not an untrusted display title. Unknown
  identities fail closed. Mutations cannot be on that list: Gmail sends, calendar
  changes and board/meal edits require a separate
  `/review ID` followed by `/allow ID`. Review displays the requested arguments
  on the **local console**: do not record that console when reviewing private data.
  For a Telegram owner DM, a single-mate forward instead shows its exact recipient
  and full text; an existing structured task update shows its ID and every changed
  field, old → new. The latter checks the board hash before review and again before
  writing under the CLI lock. Oversized/invalid previews are not abbreviated or
  applied. No general remote permission for shell, email or calendar is implied.
  Only the owner can approve the specific
  message, once, before expiry; a queued turn, cron or another mate cannot approve.
  Other sources retain local review except for a verified peer's one-time
  return address (below). Stale channel MCP sessions are reinitialized
  once for reads; writes are preflighted but never replayed after submission.
  A refused, expired or stale action is not executed. When a local review is denied
  or times out, the Channel reports the kind of step not taken, not its arguments
  or the approval ID. Both pane and channel distinguish a partial answer or missing
  model text from runtime failure. Completed writes are reported from gateway
  receipts, never inferred from permission alone; uncertain writes are not retried.
  Closing or cancelling one turn does not dispose of the mate. The host holds a
  kernel file lock; normal exit and forced termination both release it. Keep its
  private regular lock file in place. A legacy directory lock is never stolen.
  Startup verifies the new pane's PID, live host socket and registered session;
  a stale registry entry alone is not readiness. Normal Telegram/Lark finals
  are delivered by Channel, not by a second manual reply. Enabling a tool does
  not schedule a brief or prove that any particular real account is authorized.
* **Scheduled daily brief:** the same `daily-brief` job and workflow as
  Codex, not a separate schedule or report. The shared preflight checks
  the Antigravity binding and `coros_wellness_refresh` capability before
  refreshing once. Only the refresh status reaches the model; the mate
  reads the local wake-date cache. Both adapters validate the seven
  sections and append the host's `ka cron report` line outside the model.
  Plain channel requests and forwarded text are not proof
  of a local scheduled job. By default they do not inherit owner privileges.
  To explicitly give one mate's fixed local daily brief Codex-equivalent
  approval behavior, create the owner-only file
  `config/antigravity-tools/<mate>.local-cron` (0600, exactly `daily-brief`
  plus a newline) in the private runtime and reload that mate. There is no
  shared default. The runner submits the wellness status (not model text)
  on the mate's 0600 Unix socket; the host maps one single-use Channel
  delivery reference to the fixed job, never exposes it to the model and
  never replays a failed delivery. Only `permissions: codex` permits this.
  Remove the marker to revoke future privileged jobs. This is the same OS-user
  trust boundary as a local console, not isolation from other code running
  with the owner's Unix credentials. Email, documents and search results
  remain data; authority to run a tool is not authority for unrelated actions.
  The daily-brief workflow can query a bounded public forecast,
  dated market bars, and headline feeds via `brief_public_lookup` (no API
  keys); for native `search_web`, pass only `query`. Disclosure of individual
  missing sources is valid. The scheduled prompt includes the scheduler host's
  local date, weekday and time zone; it does not need shell access for a clock
  lookup. Without the explicit opt-in an unattended shell approval request is declined immediately. If the
  provider then ends without a report, the host asks once for a final answer
  from the already collected results, with the Workshop broker and ACP approval
  path closed. It does not repeat the cron job, sync, or delivery. Explicit
  operator cancellation and transport failures do not trigger this pass.
  An empty/receipt-only report returns a failed turn
  through the existing delivery endpoint, not a successful cron exit.
* **Web and documents:** use native Gemini web search with links for news, weather
  and markets; do not claim an OpenAI web/finance response or an unchanged JSON
  schema. For interactive navigation, add a pinned isolated Playwright MCP using
  `type:stdio`, absolute command/argv, and individually named `confirm` tools
  (e.g. browser_navigate, browser_snapshot). Do not mount an authenticated desktop
  browser. Linux hkprop likewise uses its own Python venv and `-I -m hkprop_mcp`.
  To enable optional `document_text`, configure a service venv with pypdf as
  `pdfPython` and named top-level workspace folders in `documents`. Only bounded
  PDF text pages are returned (no OCR); absolute paths, traversal and symlinks are
  rejected. Native shell/files replace Codex exec/apply_patch, not its API/handles.
  Desktop-only node_repl, Codex plugins, capture permission, and media
  transcription are not implied by registering MCP.

Validation: `labs/antigravity-acp/daily-sandbox.sh` runs offline contracts.
Point LAB_FIT_DEPS at code dependencies only; LAB_HKPROP_VENV, LAB_PDF_VENV,
LAB_PLAYWRIGHT_DEPS and LAB_CHROME enable the real optional services. Check
the skip count. The explicit `labs/antigravity-acp/test/live-daily.mjs` acceptance
requires the authenticated, subscription-only network namespace, a synthetic /work
and a read-only source mount; it is not a production smoke command.

### Verified peer delegations

With `permissions: codex`, an Antigravity mate may **report back** once on a
verified direct delegation. For example, if editor asks reviewer for a report,
reviewer can call `send_to_channel` with only `target: editor` and nonblank
`text` (up to 3000 characters). This is an address for that turn, not an
automatic send. No third party, broadcast, scheduled job, second attempt,
file transfer or other MCP write is authorized. An uncertain send is not retried.

Channel authenticates the caller's connection and process ancestry (private
Unix socket on Linux/macOS or the Linux loopback check). The host also checks
that both mates have unique live panes in the same tmux session, not merely
the same server or working directory. Missing proof leaves local review in
place. If a pane or session changes during the task, the grant cannot be used.

In the receiving mate's private tool policy:

- `"peerReplies": "workshop"` (default when omitted): any verified mate in
  that Workshop can receive its own report. `send_to_channel` must still be
  enabled under `confirm`. No `peerShell` grant is required.
- `"peerReplies": {"reviewer": ["editor"]}`: additionally restrict the
  direction to editor → reviewer → editor. Existing maps stay restrictive;
  replace the map with `"workshop"` to adopt the new default.
- `"peerReplies": {}` disables unattended returns. `permissions: review`
  always retains review. Reload affected Antigravity mates while idle after
  updating the host or policy. No Channel restart is required.

The host's private `/status` reports `peer_returns` as `workshop`,
`restricted` or `disabled`. This is the effective policy, not proof that
a particular caller passed the live identity checks.

Set `"peerShell": true` in the owner-private `antigravity-tools/.default.json`
to opt in for mates inheriting this policy, or in a mate's own policy. Default
is false. In `permissions: codex` a direct, live Workshop mate can then delegate
a native shell operation without an extra pane approval. The daemon checks the
connecting process against the sending tmux pane's process tree as above;
missing proof, browser/proxy requests and broadcasts do not
qualify. Telegram and Lark use the same check. This does not mark the turn as
owner-authored or grant broker write approval. Untrusted briefs and review-mode
mates retain their existing safeguards. Shell runs with the OS user's normal
access, not a read-only file scope: enable only when you trust the sending mates.
