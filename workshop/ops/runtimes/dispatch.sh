#!/bin/bash
# workshop/ops/runtimes/dispatch.sh — source the adapter files for a runtime.
#
# Usage (from a `ka` CLI subcommand):
#
#     source "$KA_RUNTIMES_DIR/dispatch.sh"
#     runtime_load "cc"                 # loads the CC adapter contract
#     runtime::ready_match "$content"   # call any adapter function
#
# Adapters live at `workshop/ops/runtimes/<name>/*.sh` and define shell functions
# named `runtime::<verb>` (see docs/components/workshop-runtime-interface.md). Only one runtime
# is active per CLI invocation — we use a flat `runtime::` namespace instead of
# an associative dispatch table to stay bash 3.2 compatible.
#
# cc, codex and the opt-in official antigravity adapter; gemini remains reserved.

if [ -z "${KA_RUNTIMES_DIR:-}" ]; then
    KA_RUNTIMES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

# Resolve the default runtime from a parsed-config stream (output of
# yaml-parse.sh). Falls back to "cc" when no record is present (backwards-
# compatible with pre-phase-1 configs).
runtime_default_from_config() {
    local cfg="$1"
    local rt="cc"
    if [ -n "$cfg" ] && [ -f "$cfg" ]; then
        local rec kind a
        while IFS= read -r rec; do
            [ -z "$rec" ] && continue
            IFS=$'\t' read -r kind a _ <<<"$rec"
            if [ "$kind" = "runtime_default" ]; then
                rt="$a"
                break
            fi
        done < <("$KA_RUNTIMES_DIR/../yaml-parse.sh" "$cfg" 2>/dev/null)
    fi
    printf '%s' "$rt"
}

# Source only adapter definition modules, never standalone service programs.
# A service may exec a credentialed CLI even if sourced with no arguments.
# Does not fail if the
# adapter dir is missing specific topic files — the interface only mandates the
# function names, not the filename layout.
runtime_load() {
    local rt="$1"
    [ -z "$rt" ] && rt="cc"
    local dir="$KA_RUNTIMES_DIR/$rt"
    if [ ! -d "$dir" ]; then
        echo "runtime_load: unknown runtime '$rt' (dir $dir not found)" >&2
        return 1
    fi
    case "$rt" in
        cc|codex|antigravity) ;;
        gemini)
            echo "runtime_load: '$rt' adapter not yet implemented (phase 3+); see docs/components/workshop-runtime-interface.md" >&2
            return 1
            ;;
        *) echo 'unknown runtime' >&2; return 1 ;;
    esac
    # The namespace is intentionally flat for bash 3.2. Clear every contract
    # function before switching adapters so optional capabilities cannot leak
    # from a previously loaded runtime in the same process.
    local fn
    for fn in runtime::launch_pane_script runtime::launch_binary runtime::ready_match runtime::inject_prompt runtime::post_launch; do
        unset -f "$fn" >/dev/null 2>&1 || true
    done
    local f module
    for module in launch post-launch ready-signals send-prompt; do
        f="$dir/$module.sh"
        [ -f "$f" ] || continue
        # shellcheck disable=SC1090
        source "$f"
    done
    return 0
}

# Convenience: does the currently-loaded runtime support a concept? Adapters
# that don't implement an optional function either leave it undefined or
# define it as a stub printing "n/a". Callers can use this before branching.
runtime_has() {
    local fn="$1"
    # `declare -F` is locale-independent; `type | grep 'is a function'` would
    # break under non-English LANG settings.
    declare -F "$fn" >/dev/null 2>&1
}
