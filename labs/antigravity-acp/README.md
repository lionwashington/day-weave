# Workshop Antigravity sandbox

For the runtime and switching contract see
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
