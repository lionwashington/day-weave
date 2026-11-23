#!/bin/bash
# Operator-owned service executable. Never source model-supplied paths or echo values.
set -eu
keyring="${XDG_CONFIG_HOME:-$HOME/.config}/gogcli/keyring-env.zsh"
if [[ -e "$keyring" ]]; then
  [[ -f "$keyring" && ! -L "$keyring" && -O "$keyring" && "$(stat -c %a "$keyring")" = 600 ]] || exit 77
  . "$keyring" >/dev/null 2>&1
fi
exec gogcli "$@"
