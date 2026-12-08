#!/usr/bin/env bash
# No Git remote URLs, credentials, private paths or untracked names in output.
set -eu
repo=${1:?checkout required}
fail() { printf 'Production install refused: %s\n' "$1" >&2; exit 1; }
gitc() { git -C "$repo" "$@"; }
head=$(gitc rev-parse --verify HEAD 2>/dev/null) || fail 'no source commit'
dirty=$(gitc status --porcelain --untracked-files=all 2>/dev/null) || fail 'cannot check source'
[ -z "$dirty" ] || fail 'checkout is not clean'
refs=$(GIT_TERMINAL_PROMPT=0 gitc ls-remote --exit-code origin refs/heads/main 2>/dev/null) || fail 'remote main is unavailable'
[ "$refs" = "$(printf '%s\trefs/heads/main' "$head")" ] || fail 'HEAD is not the published main'
printf 'Verified published production source: %s\n' "$head"
