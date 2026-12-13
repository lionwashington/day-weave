# Operating Day Weave

The [CLI manual](../KA_CLI_USAGE.md) covers commands. The [installation guide](../INSTALL.md)
covers deployment. The source checkout is not a running instance. `KA_HOME`
(default `~/.knowledge-assistant`) contains the installed by-part tree,
local `config/` and private `state/`.

## Connect without starting a mate

```bash
ka workshop --help
ka status
ka workshop attach
```

Use the service account in a normal host terminal. Detach with **Ctrl-b d**,
not `exit` or `ka workshop stop`. Under managed v2, KA sets `TMUX_TMPDIR`
to `$KA_STATE_DIR/service-tmux` for its commands and reads the configured
session name. An unrelated tmux server can correctly report “no sessions”.
Do not symlink sockets, change the global shell environment or start a new
server to compensate. If attach fails, leave any other tmux first, then check
`ka services status`, `ka services doctor` and `ka workshop check-defaults`.
A running server, an existing session and ready mates are separate checks;
a deliberate pause or zero defaults need not leave an attachable session.

## Ownership

| Operation | Managed v2 | Standalone |
|---|---|---|
| Channel and optional KB | Native services under systemd or system LaunchDaemons | Start the selected daemon with `ka channel start`; `ka kb start` if enabled |
| Workshop | Manager owns the tmux server; recovery restores missing defaults serially | Run `ka workshop` after configuration |
| Business tasks | `ka cron` previews edits; review before `--execute` | `ka cron install` syncs to crontab or LaunchAgents |
| Health | `ka services doctor` and `ka status` | `ka status` and `ka doctor` |

Never layer standalone keepalives over managed jobs. See the
[host runbook](service-design.md#runbook-host-terminal-never-a-mate) and
[optional KB profile](service-design.md#optional-knowledge-services).
Scheduled does not imply executed; check `ka cron status` and the specific
job result. A successful model turn does not prove message delivery.

## Source and runtime map

| Path relative to the checkout or installed root | Responsibility |
|---|---|
| `shared/bin/ka` | Stable Bash launcher for shells, scheduler, native jobs and symlinks |
| `shared/cli/` | TypeScript command tree, help, validation and dispatch; installed as `dist/ka.mjs` |
| `shared/ops/` | Path resolution, health and native services; `help.sh` forwards legacy requests |
| `workshop/ops/` | Pane lifecycle, YAML, session binding, recovery, runtime adapters |
| `channels/ops/` | Active Telegram or Lark daemon lifecycle |
| `cron/ops/` | Business catalog, schedule management and `cron-run.sh` |
| `kb/ops/` | Retrieval, lint and background distillation |
| `config/workshop.example.yaml` | Public example only; edit the installed private `config/workshop.yaml` |

The CLI passes validated arguments to existing executors without evaluating
shell strings. Legacy `workshop.sh` routes back through the same CLI;
`workshop-actions.sh` is internal. This adds no background service.
Use `pnpm docs:cli` for the [generated reference](../CLI_REFERENCE.md) and
`pnpm test:cli` to check it against the actual command tree and exercise an
isolated installation.

`OPS_CONFIG` overrides the Workshop config for a CLI run. Channel selection
and ports come from `config/config.yaml`, not a shell port override. Keep
`config/secrets.yaml` private (0600). Do not publish pane captures, configuration
dumps or health logs without review.

## Mate identity

Each mate has a unique channel, a configured cwd and a runtime. The optional
`main: true` changes one channel alias, not permissions. A shared cwd shares
files, not a transcript. For Codex mates in the same directory bind distinct
threads; see [session switching](workshop-session-switch.md). For a runtime
change see [Antigravity](workshop-antigravity.md). For changes in production
follow the [release workflow](../../CONTRIBUTING.md).
