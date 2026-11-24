runtime::launch_pane_script() { printf '%s' "$KA_RUNTIMES_DIR/antigravity/bin/start-pane.sh"; }
runtime::launch_binary() { printf '%s' agy; }
runtime::ready_match() { [[ "$1" == *"Antigravity ready"* ]]; }
runtime::inject_prompt() { "${TMUX_BIN:-tmux}" send-keys -t "$1" -l "$2" && "${TMUX_BIN:-tmux}" send-keys -t "$1" Enter; }
runtime::post_launch() {
    local pane="$1" channel port i pid actual
    channel="$("$TMUX_BIN" show-options -p -v -t "$pane" @ka_channel)" || return 1
    [[ "$channel" =~ ^[a-z0-9_-]+$ ]] || return 1
    port="$(ka_channel_port)"
    for ((i=0;i<90;i++));do
        "$TMUX_BIN" display-message -p -t "$pane" '#{pane_id}' 2>/dev/null | grep -Fxq "$pane" || return 1
        [ "$("$TMUX_BIN" display-message -p -t "$pane" '#{pane_dead}')" = 0 ] || return 1
        pid="$("$TMUX_BIN" display-message -p -t "$pane" '#{pane_pid}')" || return 1
        actual="$(curl --max-time 2 -sf --unix-socket "$KA_STATE_DIR/antigravity/$channel.sock" http://localhost/status 2>/dev/null |
            node -e 'let b="";process.stdin.on("data",v=>b+=v).on("end",()=>{try{const s=JSON.parse(b);if(s.alive&&s.pid===Number(process.argv[1])&&s.name===process.argv[2]&&s.id)process.stdout.write(s.id)}catch{}})' "$pid" "$channel")"
        if [ -n "$actual" ] && curl --max-time 2 -sf -H 'content-type: application/json' -d '{"action":"status"}' \
            "http://127.0.0.1:$port/api/runtimes/active/$channel/session-switch" | node -e '
            let b="";process.stdin.on("data",v=>b+=v).on("end",()=>{try{const s=JSON.parse(b).result;process.exit(s.alive&&s.threadId===process.argv[1]&&s.runtime==="antigravity"?0:1)}catch{process.exit(1)}})' "$actual"; then return 0;fi
        sleep 0.5
    done
    return 1
}
