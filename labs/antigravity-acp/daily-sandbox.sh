#!/usr/bin/env bash
# Offline contract tests, public code/dependencies only. Tool/account data are synthetic.
set -euo pipefail
src=$(cd "$(dirname "$0")/../.." && pwd -P)
nodebin=$(realpath "$(command -v node)")
mounts=()
if [[ -n ${LAB_FIT_DEPS:-} ]];then mounts+=(--ro-bind "$LAB_FIT_DEPS" /repo/kb/skills/coros-health/node_modules);fi
if [[ -n ${LAB_HKPROP_VENV:-} ]];then mounts+=(--ro-bind "$LAB_HKPROP_VENV" /opt/hkprop);fi
if [[ -n ${LAB_PDF_VENV:-} ]];then mounts+=(--ro-bind "$LAB_PDF_VENV" /opt/pdf);fi
if [[ -n ${LAB_PLAYWRIGHT_DEPS:-} && -n ${LAB_CHROME:-} ]];then mounts+=(--ro-bind "$LAB_PLAYWRIGHT_DEPS" /opt/browser/node_modules --ro-bind "$LAB_CHROME" /opt/google/chrome);fi
exec bwrap --unshare-all --die-with-parent --new-session --clearenv --ro-bind /usr /usr \
 --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
 --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run --tmpfs /home --dir /home/lab --dir /tools --dir /opt \
 --dir /etc --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group \
 --ro-bind "$src" /repo --tmpfs /repo/.git --ro-bind "$nodebin" /tools/node "${mounts[@]}" \
 --setenv HOME /home/lab --setenv KA_TEST_SANDBOX 1 --setenv PATH /tools:/usr/bin:/bin --chdir /repo \
 /tools/node --test --test-concurrency=2 "${@:-tests/workshop-daily-tools.test.mjs}"
