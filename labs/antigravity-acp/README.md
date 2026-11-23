# Workshop Antigravity: isolated feasibility lab

The historical prototype below is not the Workshop adapter. The implemented
adapter and switching contract are documented in
[Workshop Antigravity](../../docs/components/workshop-antigravity.md).
`workshop-sandbox.sh` exercises the implementation with an isolated network,
tmux server, filesystem, Channel and HOME. For example, set `LAB_DEPS` to a
checkout with installed pnpm dependencies and `LAB_NPM_CACHE` to a disposable
npm cache containing the two pinned ACP packages, then run:

    bash labs/antigravity-acp/workshop-sandbox.sh node --experimental-strip-types tests/manual/workshop-session-switch.mjs --mixed

The default mixed E2E uses the real Codex executable, a local deterministic
Responses server, and a synthetic ACP peer. It is not a paid provider test.
The gated variant routes the same ACP wire protocol to a separate official
Antigravity personal-login namespace. It shares only an empty synthetic work
directory, mounts the no-credits policy read-only, and permits only the official
vendor hosts. A real ChatGPT leg requires a *separate* lab device login; do not
copy a production credential or use an API key to complete the test.

**Not a production adapter.** No Workshop entrypoint, cron, Channel registration, production token, real Google prompt or deployment. Baseline: `f7fc623`. The question was whether an existing GitHub project replaces this work; the short answer is that there are real multi-engine products but their state/routing boundaries differ.

## Build or adopt? Source audit, 2026-11-23

The acceptance bar is one *existing* Workshop mate with unchanged name, number, directory and edits; its Codex subscription session and separate official Antigravity/Gemini session must be individually resumable; keep Telegram/Lark, a single active delivery owner, approval boundaries and fail-closed switching. Shared access to files must not implicitly forward conversation history. Evaluated public source, not marketing comparisons; third-party daemons were not run against the real bot.

| Candidate | What already exists | Why not a drop-in here |
|---|---|---|
| [cc-connect](https://github.com/chenhg5/cc-connect/tree/ba299781cb24c8839669cc0d971aff563e06c533) | Native Codex and [Antigravity](https://github.com/chenhg5/cc-connect/blob/ba299781cb24c8839669cc0d971aff563e06c533/agent/antigravity/session.go) plus Telegram/Feishu. The latter actually launches the CLI in the project directory. | Its [session manager](https://github.com/chenhg5/cc-connect/blob/ba299781cb24c8839669cc0d971aff563e06c533/core/session.go#L900-L927) archives the prior ID and clears the active agent ID on an agent-type change. That is not proof of a transactional return to each original native session with our mate number, queue and running TUI. It is a separate channel/project owner. |
| [PocketAgent](https://github.com/happy-shine/pocketagent/tree/c0f7816c739bc50a97f38fab5d8821e910e8bcb3) | Closest visible `/engine` experience, Codex and official agy behind one chat. | Its [handoff](https://github.com/happy-shine/pocketagent/blob/c0f7816c739bc50a97f38fab5d8821e910e8bcb3/README.md) explicitly transfers prior context. Its [agy launch](https://github.com/happy-shine/pocketagent/blob/c0f7816c739bc50a97f38fab5d8821e910e8bcb3/src/engines/agy/adapter.ts#L159-L178) passes the vendor flag that bypasses tool confirmations. Not our permission or privacy model. |
| [Farstax Agent Bridge](https://github.com/Farstax/agent-bridge/tree/6493fcaac3802143e63a48ddf14a74f5d10e1b93) | Durable workstreams, Telegram/Discord/Slack and [official agy ACP launcher](https://github.com/Farstax/agent-bridge/blob/6493fcaac3802143e63a48ddf14a74f5d10e1b93/src/providers/agyAcpConfig.ts). | Its [cross-provider handoff](https://github.com/Farstax/agent-bridge/blob/6493fcaac3802143e63a48ddf14a74f5d10e1b93/docs/architecture/memory-and-handoff.md) passes retained turns. No documented drop-in for our Lark, channel registration and pane lifecycle. |
| [acpx](https://github.com/openclaw/acpx/blob/e6a5e1751ec9cc8ed563bba8e0f0358f4181acbf/agents/Antigravity.md) | A reusable ACP client with named sessions/model selection. | Its built-in Antigravity preset at this revision targets the separately distributed ACP runtime, not automatically the installed `agy acp` CLI. It is not the Workshop channel manager; adopting it wholesale would also introduce a second session store. |
| [FeiZhuLulu Agent Bridge](https://github.com/FeiZhuLulu/Agent-Bridge/tree/5560e065f5aa7d7d5155cd17a28baa231208b7ed) | Starts multiple CLI workers via MCP. | A coordinator delegates work; it does not become the same mate's new active runtime. |
| [AionUi](https://github.com/iOfficeAI/AionUi/wiki/ACP-Setup) (documentation only) | A complete alternative interface that knows both CLIs. | Its unified Cowork UI is an alternative product, not an adapter for the running Workshop. No verified evidence of the required identity/queue/rollback contract. |

**Decision:** retain the existing Workshop/Codex implementation; reuse the upstream [TypeScript ACP SDK](https://github.com/agentclientprotocol/typescript-sdk) for wire framing, validation and transport. Our code handles only the behavior we actually need to own. No upstream gateway was vendored.

## Working sandbox slice

- `adapter.mjs`: initialize the official subprocess over stdio, advertise no host terminal/filesystem tools, require a personal OAuth *capability*, create or load an exact ID, select and verify an advertised Gemini model, filter streamed updates by session, serialize turns and cancel. Permissions are **denied by default**; an optional host callback can explicitly select only an advertised one-shot grant for the active turn/session, never a blanket approval or an answer to a user question. Capability discovery is not proof of the authentication method of a signed-in account or proof of actual model billing.
- `withMate`: private, mate+runtime-specific state, verified cwd, exclusive lock and atomic binding. Invalid or missing known session is an error, not permission to pick the latest one. A stale lock is intentionally not stolen.
- `sandbox.sh`: Linux bubblewrap with private PID/mount/network namespaces, empty temporary home/workspace and run directory, explicit environment, read-only binary/dependencies. No network or access to the owner's private workspace, channel endpoints or credential stores. Official CLI and npm artifacts are fetched separately; no provider installer or upstream gateway code is executed in the host account.
- This is not a complete bridge: no Workshop switch command, persistent console, cross-runtime queue/rollback, interactive permission UI, media delivery or authenticated billing attestation yet. Never replay an uncertain turn to work around a failure.

### Reproduce

Prepare the package with Node 22 and `npm ci --ignore-scripts --no-audit --no-fund` in a **disposable** workspace/profile. Supply an official Linux agy executable downloaded in that lab. The audit used the manifest endpoint referenced by [Google's Linux installer](https://antigravity.google/download/linux), verified the downloaded archive's SHA-512 before extracting the binary, and did not execute the downloaded install script. Version tested: **1.5.14**, ACP protocol 1. Do not commit binary, package cache, logs or credentials.

```sh
export LAB_AGY=/absolute/path/to/lab-only/agy
bash sandbox.sh node /src/cli.mjs doctor
bash sandbox.sh node /src/cli.mjs auth-check    # expected: authentication_required, exit 3
bash sandbox.sh node --test /src/test/adapter.test.mjs
```

The real server advertised exact session loading, image capability and personal OAuth; an unauthenticated new session failed with ACP code -32000. This **does not** establish image handling, paid/entitled model availability, live Gemini generation, native conversation resume after a real edit or full Workshop integration. Synthetic peer cases cover model readback/drift, live text filtering, two mates with identical cwd, retaining a dirty/untracked workspace, denial, cancellation, transport loss, locking and damaged state. The test runner also checks the isolation boundary.

### Next gate

Recorded sandbox run: 12 passed, 0 failed, 0 skipped (10 synthetic contract tests, 1 real unauthenticated vendor binary test, 1 isolation test). The separate `doctor` and `auth-check` commands also returned the expected capability record and exit status 3, respectively. All fixtures and the extracted vendor binary remain outside the production runtime.

Use a separate test Google account/profile in a disposable sandbox with controlled outbound Internet (no production loopback, bot access, mount or shared credentials); a human completes [official Antigravity sign-in](https://antigravity.google/docs/ide/extensions/acp/#authentication). No passwords, authorization codes or tokens in chat. Prove the selected account uses the allowed entitlement, check its advertised Gemini model, make one authorized smoke call, edit synthetic files with explicit approval, and resume the exact ID. Gate failures are reported, not replaced by API-key fallback. Only after that gate implement/accept the Workshop switch transaction against the existing Codex session path and mock Telegram/Lark.
