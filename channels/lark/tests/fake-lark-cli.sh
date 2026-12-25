#!/usr/bin/env bash
# Fake lark-cli for e2e tests. Handles polling, downloads, and raw CardKit APIs.
#
#   im +chat-messages-list --chat-id <id> --page-size <n> --format json
#     → emit the canned JSON at $LARK_MOCK_DIR/<chat-id>.json (shape
#       {ok,data:{messages}}), or an empty-messages response if none queued.
#
#   im +messages-resources-download --message-id <mid> --type <t> --file-key <k>
#                                   --output <name> --as user
#     → write a small dummy file at <cwd>/<name> (cwd is the daemon's attachments/
#       dir) and report {"ok":true,"data":{"saved_path":"<abs path>"}} like lark-cli.
set -u
if [ "${2:-}" = +chat-messages-list ]; then
  [[ "$3" = --as && "$4" = user ]] || exit 1
  if IFS= read -r -t 1 unexpected; then exit 1; fi
fi
if [ "${1:-}" = im ] && [ "${2:-}" = +messages-send ]; then
  [[ "$3" = --as && "$4" = bot && "$5" = --chat-id && "$6" = oc_test &&
     "$7" = --file && "$8" = ./* && -f "$8" ]] || exit 1
  cp "$8" "$LARK_MOCK_DIR/received"
  printf '{"ok":true,"data":{"chat_id":"oc_test","message_id":"om_fixture"}}'
  exit 0
fi
sub=""
chat=""
output=""
method=""
path=""
data=""
while [ $# -gt 0 ]; do
  case "$1" in
    api)                          sub="api" ;;
    POST|PUT|PATCH)               [ "$sub" = "api" ] && [ -z "$method" ] && method="$1" ;;
    /open-apis/*)                 [ "$sub" = "api" ] && path="$1" ;;
    +chat-messages-list)          sub="list" ;;
    +messages-resources-download) sub="download" ;;
    --chat-id) chat="${2:-}"; shift ;;
    --output)  output="${2:-}"; shift ;;
    --data)    data="${2:-}"; shift ;;
  esac
  shift
done

if [ "$sub" = "api" ]; then
  printf '%s\t%s\t%s\n' "$method" "$path" "$data" >> "${LARK_MOCK_DIR:-/tmp}/api-calls.tsv"
  if [ "$method" = "POST" ] && [ "$path" = "/open-apis/cardkit/v1/cards" ]; then
    if [ "${LARK_MOCK_CARDKIT_FAIL:-0}" = "1" ]; then
      printf '{"ok":false,"error":{"code":99991672,"message":"missing card scope"}}' >&2
      exit 1
    fi
    printf '{"ok":true,"data":{"card_id":"card-1"}}'
  elif [ "$method" = "POST" ] && [ "$path" = "/open-apis/im/v1/messages" ]; then
    if [ "${LARK_MOCK_CARDKIT_SEND_FAIL:-0}" = "1" ]; then
      printf '{"ok":false,"error":{"code":99991672,"message":"private error fixture"}}' >&2
      exit 1
    fi
    printf '{"ok":true,"data":{"message_id":"om_test"}}'
  elif [ "$method" = "PUT" ] && [ "${LARK_MOCK_CARDKIT_UPDATE_FAIL:-0}" = "lost" ]; then
    exit 1
  elif [ "$method" = "PUT" ] && [ "${LARK_MOCK_CARDKIT_UPDATE_FAIL:-0}" = "1" ]; then
    printf '{"ok":false,"error":{"code":99991672,"message":"card update unavailable"}}' >&2
    exit 1
  else
    printf '{"ok":true,"data":{}}'
  fi
  exit 0
fi

if [ "$sub" = "download" ]; then
  if [ -f "$LARK_MOCK_DIR/delay-download" ]; then sleep 2; fi
  name="${output:-att.bin}"
  if [ -f "${LARK_MOCK_DIR}/resource.bin" ]; then
    cp "${LARK_MOCK_DIR}/resource.bin" "$name" || exit 1
  else
    printf 'fake attachment bytes' > "$name" 2>/dev/null || true
  fi
  saved="$PWD/$name"
  if [ -f "$LARK_MOCK_DIR/relative-result" ]; then saved="./$name"; fi
  if [ -f "$LARK_MOCK_DIR/unrelated-result" ]; then saved="$LARK_MOCK_DIR/resource.bin"; fi
  printf '{"ok":true,"data":{"saved_path":"%s"}}' "$saved"
  exit 0
fi

# default: chat-messages-list
f="${LARK_MOCK_DIR:-/nonexistent}/${chat}.json"
if [ -f "$f" ]; then
  cat "$f"
else
  printf '{"ok":true,"data":{"messages":[]}}'
fi
