#!/usr/bin/env bash
# Full Workshop but no host home, network, bot, socket, configuration or credentials.
set -euo pipefail
src=$(cd "$(dirname "$0")/../.." && pwd -P)
deps=${LAB_DEPS:?source of read-only pnpm dependency directories}
nodebin=$(realpath "$(command -v node)")
codexbin=$(realpath "$(command -v codex)")
mounts=()
prefix=()
if [[ -n ${LAB_TELEGRAM_BUNDLE:-} ]];then mounts+=(--ro-bind "$LAB_TELEGRAM_BUNDLE" /tools/telegram.mjs --setenv KA_TEST_TELEGRAM_BUNDLE /tools/telegram.mjs);fi
if [[ -n ${LAB_LARK_BUNDLE:-} ]];then mounts+=(--ro-bind "$LAB_LARK_BUNDLE" /tools/lark.mjs --setenv KA_TEST_LARK_BUNDLE /tools/lark.mjs);fi
if [[ -n ${LAB_FIT_DEPS:-} ]];then
  mkdir -p "$src/kb/skills/coros-health/node_modules"
  mounts+=(--ro-bind "$LAB_FIT_DEPS" /src/kb/skills/coros-health/node_modules)
fi
if [ -n "${LAB_AGY:-}" ];then mounts+=(--ro-bind "$LAB_AGY" /tools/agy --setenv LAB_AGY /tools/agy --setenv DAY_WEAVE_ACP_LAB offline);fi
if [ -n "${LAB_NPM_CACHE:-}" ];then mounts+=(--ro-bind "$LAB_NPM_CACHE" /sdk-cache);fi
if [ -n "${LAB_PEER_GATE:-}" ];then
  [ -S "$LAB_PEER_GATE/agy.sock" ] && [ -d "$LAB_PEER_GATE/work" ] || exit 2
  mounts+=(--dir /peer --ro-bind "$LAB_PEER_GATE/agy.sock" /peer/agy.sock --bind "$LAB_PEER_GATE/work" /work --setenv KA_LIVE_AGY 1)
fi
if [ "${LAB_DUAL_SUBSCRIPTION:-0}" = 1 ];then
  # Only the separately created lab login; never accept a production auth.json.
  lab_auth="$(realpath -e "${LAB_TEST_AUTH:?separate test login required}")"
  case "$lab_auth" in "$HOME"/.local/state/agy-subscription-lab.*/codex-lab-home/.codex/auth.json) ;; *) exit 2;; esac
  [ -S "$LAB_PEER_GATE/openai.sock" ] || exit 2
  mounts+=(--ro-bind "$lab_auth" /home/lab/.codex/auth.json --ro-bind "$LAB_PEER_GATE/openai.sock" /gate/proxy.sock
    --ro-bind "$LAB_TEST_RELAY" /tools/test-relay.py --ro-bind /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
    --setenv KA_DUAL_SUBSCRIPTION 1 --setenv HTTPS_PROXY http://127.0.0.1:11828 --setenv HTTP_PROXY http://127.0.0.1:11828
    --setenv NO_PROXY localhost,127.0.0.1,::1 --setenv SSL_CERT_FILE /etc/ssl/certs/ca-certificates.crt)
  prefix=(python3 /tools/test-relay.py)
fi
for d in node_modules channels/core/node_modules channels/lark/node_modules channels/telegram/node_modules kb/core/node_modules kb/mcp-server/node_modules; do
  mkdir -p "$src/$d"
  mounts+=(--ro-bind "$deps/$d" "/src/$d")
done
# The legacy pnpm tree mounted above may not contain the opt-in SDKs. Use
# standalone node_modules from npm ci on the adapter's lock, like the installer.
if [[ -n ${LAB_ACP_DEPS:-} ]];then mounts+=(--ro-bind "$LAB_ACP_DEPS" /src/workshop/ops/runtimes/antigravity/node_modules);fi
# Legacy installer failure-injection test stubs the KB build; supply its unchanged
# library build as a read-only dependency, never a live KB or database.
if [ -d "$deps/kb/core/dist" ];then mkdir -p "$src/kb/core/dist";mounts+=(--ro-bind "$deps/kb/core/dist" /src/kb/core/dist);fi
exec bwrap --unshare-all --die-with-parent --new-session --clearenv --ro-bind /usr /usr \
  --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --dir /etc --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --ro-bind /etc/terminfo /etc/terminfo --ro-bind /etc/alternatives /etc/alternatives \
  --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run --tmpfs /home --dir /home/lab \
  --dir /tools --ro-bind "$nodebin" /tools/node --ro-bind "$codexbin" /tools/codex \
  --ro-bind "$src" /src --tmpfs /src/.git --bind "$src/channels/lark/tests/mock-bin" /src/channels/lark/tests/mock-bin "${mounts[@]}" \
  --setenv PATH /tools:/usr/bin:/bin --setenv HOME /home/lab --setenv SHELL /bin/bash --setenv TERM xterm-256color \
  --setenv LANG C.UTF-8 --setenv KA_TEST_SANDBOX 1 --chdir /src -- "${prefix[@]}" "$@"
