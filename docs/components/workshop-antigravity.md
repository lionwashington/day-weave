# Switch an existing Workshop mate between Codex and Antigravity

The name, Channel number and physical working directory stay the same. Tracked
edits and untracked files are shared directly; neither runtime imports the other's
chat. Each native session is resumed by its exact ID. Other mates, even with the
same directory, are not stopped. No new global daemon: the Antigravity pane
hosts one official `agy acp` process and a private Unix socket.

## Startup preferences

Set Workshop `runtime` and `models` defaults in workshop.yaml; a mate may override
`runtime` and supply a `models` mapping with separate `codex` / `antigravity`
entries. Old scalar `model` and native `args` belong only to the configured
runtime. A persistent switch overrides startup intent for *one* mate. Its
private record is in `state/mate-runtimes/<mate>.json`; the controller never
rewrites the YAML or the project. Changing the underlying default/cwd incompatibly
requires reconciling the record; it is not permission to attach to another session.

    ka workshop switch-runtime analyst antigravity --model gemini-4-neon --dry-run
    ka workshop switch-runtime analyst antigravity --model gemini-4-neon
    ka workshop runtime-status analyst
    ka workshop switch-runtime analyst codex

Use a different terminal from the target pane. Channel carries messages, not
model overrides. In the Antigravity console use `/status`, `/model MODEL_ID`,
`/cancel`, or the displayed one-shot permission command. Only advertised Gemini
IDs with matching session readback are accepted. Antigravity chat approvals are
not delegated to Telegram or Lark; use the owning console. Text and supported
ordered images are handled; unsupported files are rejected, not silently dropped.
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
The subscription sandbox additionally pins the settings read-only and denies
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
conversation handoff, Antigravity KB capture, or import of Codex credentials,
plugins or global tool settings is performed by this adapter.

## Daily tools for a mate

The operator can opt one mate into existing tools. Nothing is enabled by default.
Start with [the inactive example](../../config/antigravity-tools.example.json).
Adapt it **outside the workdir**, at `$KA_CONFIG_DIR/antigravity-tools/<channel>.json`
(owner directory 0700, regular file 0600). Never copy the example unchanged: verify
the private data scope, actual service ports and account aliases first. No API key,
token or password belongs in this file. Restart only the test mate to reload it.
Same cwd does not confer another mate's grants. Removing the file and restarting
returns that mate to native tools only; do not delete its native session.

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
  `gogConfig` names the existing XDG **parent** of gogcli/. The wrapper may load
  its 0600 keyring environment in that subprocess only. Use separate local service
  accounts/scopes where appropriate; not the Google model's subscription credentials.
* **Confirmation:** `unattended` is an optional explicit subset of enabled reads
  (and optionally the bounded wellness refresh). It matches the official ACP
  structured tool name for this gateway, not an untrusted display title. Unknown
  identities fail closed. Mutations cannot be on that list: Gmail sends, calendar
  changes, board/meal edits and inter-mate sends require a separate local
  `/review ID` followed by `/allow ID`. Review displays the requested arguments
  on the **local console**: do not record that console when reviewing private data.
  A refused, expired or stale action is not executed. When a local review is denied
  or times out, the Channel reports the kind of step not taken, not its arguments
  or the approval ID. A useful partial answer remains visible; a cancelled turn is
  not replayed. Approvals stay in the local console. Normal Telegram/Lark finals
  are delivered by Channel, not by a second manual reply. Enabling a tool does
  not schedule a brief or prove that any particular real account is authorized.
* **Scheduled daily brief:** cron runs the fixed `coros_wellness_refresh` once
  for the configured Antigravity mate, using its bound directory and enabled
  capabilities. Only the remote status is forwarded; main reads the local
  wake-date cache. A scheduled turn never inherits owner or arbitrary-write
  privileges. The daily-brief workflow can query a bounded public forecast,
  dated market bars, and headline feeds via `brief_public_lookup` (no API
  keys); for native `search_web`, pass only `query`. Disclosure of individual
  missing sources is valid. An empty/receipt-only report returns a failed turn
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
  Desktop-only node_repl, Codex plugins, conversation capture, and media
  transcription are not implied by registering MCP.

Validation: `labs/antigravity-acp/daily-sandbox.sh` runs offline contracts.
Point LAB_FIT_DEPS at code dependencies only; LAB_HKPROP_VENV, LAB_PDF_VENV,
LAB_PLAYWRIGHT_DEPS and LAB_CHROME enable the real optional services. Check
the skip count. The explicit `labs/antigravity-acp/test/live-daily.mjs` acceptance
requires the authenticated, subscription-only network namespace, a synthetic /work
and a read-only source mount; it is not a production smoke command.
