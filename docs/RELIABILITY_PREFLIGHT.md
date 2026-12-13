# Reliability update: isolated production-readiness review

Historical test evidence, not a deployment procedure. For current releases
see [CONTRIBUTING](../CONTRIBUTING.md) and [managed v2](components/service-design.md).

## Verified without production changes

- The candidate retains the primary worktree's existing Codex resume/start
  timeout overrides and failed-start watcher cleanup, together with their tests.
  The candidate's selector already implements the same resume timeout behavior.
  Model propagation and per-mate owner preference remain present.
- Unrelated Google-skill, Google-install documentation and research-document
  changes stay in the primary worktree. They were not overwritten, staged or
  bundled into this reliability change. Do not run a blanket skills deployment
  from this worktree; use component-scoped deployment.
- A real native installation was executed in disk-backed scratch space, with
  one CPU affinity, nice 19, idle I/O priority, a 384 MB Node heap setting,
  a private npm cache and CUDA downloads disabled. A Node heap setting is not
  a system-wide/native-memory hard cap. Production shares host resources, so
  these controls minimize contention rather than promising zero resource use.
- The installed native closure passed a LanceDB vector insert/query and ONNX
  CPU inference using a tiny synthetic Identity model. No large embedding
  model was downloaded or loaded, and no private corpus was read.
- The actual published KB entry started on an allocated loopback test port,
  became ready in FTS5 mode and served kb_status, kb_list_topics,
  kb_search(max_results=1) and kb_read_topic through the MCP transport.
  Release integrity still passed afterwards.
- The native test's processes and task-created scratch directory were cleaned
  up. Its deterministic test is `tests/kb-native-release-e2e.mjs`, opt-in with
  `KA_RUN_NATIVE_INSTALL=1`; it is intentionally outside routine lightweight
  tests because it installs real dependencies.
- After reconciliation, channel-core passed 36 tests. The rebuilt published
  artifacts then passed the Telegram Codex bridge test and all five Lark Codex
  bridge tests. Added/new content scanning found no credential-token, personal
  home-path or email pattern matches; diff whitespace validation also passed.

The earlier phase-2 note that actual native installation was untested is now
superseded by this canary. Full e5 embedding warmup/search and macOS launchctl
execution remain outside this Linux, FTS5-first acceptance.

## Production deployment record

Keep host-specific inventory, traces, approvals, identifiers, timelines,
rollback paths and acceptance receipts in private operational state.
Historical test counts above do not establish current service health.
