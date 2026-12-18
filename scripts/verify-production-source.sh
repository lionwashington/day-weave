#!/usr/bin/env bash
# No Git remote URLs, credentials, private paths or untracked names in output.
set -eu
repo=${1:?checkout required}
export GIT_NO_LAZY_FETCH=1
fail() { printf 'Production install refused: %s\n' "$1" >&2; exit 1; }
gitc() { git -C "$repo" "$@"; }
[ "$(gitc rev-parse --show-prefix 2>/dev/null)" = "" ] || fail 'expected repository root'
[ "$(gitc symbolic-ref -q HEAD 2>/dev/null)" = refs/heads/main ] || fail 'not on local main'
head=$(gitc rev-parse --verify HEAD 2>/dev/null) || fail 'no source commit'
dirty=$(gitc status --porcelain --untracked-files=all --ignore-submodules=none 2>/dev/null) || fail 'cannot check source'
[ -z "$dirty" ] || fail 'checkout is not clean'
gitc merge-base --is-ancestor refs/remotes/origin/main "$head" 2>/dev/null ||
  fail 'missing baseline or local main does not contain last fetched origin/main'
[ -z "${2:-}" ] || [ "$head" = "$2" ] || fail 'main changed during installation'
printf '%s\n' "$head"
