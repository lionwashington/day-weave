# Knowledge Assistant 安装指南

[English](../INSTALL.md)

**同机多人**：每人用独立普通系统账号安装。先升级、启用并验证[本机认证](local-instance-auth.md)，
再允许第二位用户执行命令。仅改端口不能隔离用户，安装新版也不会自动切换连接方式。

配置自动会话捕获、MCP 工具、定时任务以及 Telegram workshop。WhatsApp 见 [单号和双号配置](../channels/whatsapp/SETUP.md)。Lark 见 [Ubuntu 安装说明](../INSTALL_UBUNTU.md)。

**先选一种服务管理方式。** 无人值守的 Linux（systemd）与 macOS（系统 LaunchDaemons）建议使用[托管 v2](../components/service-design.md)。先部署代码并设置私有配置，再按托管手册预览、授权和验收。跳过下文独立启动、整套 `--switch` 和 `ka cron install`，不要重复注册服务或调度。生产发布遵循[仓库流程](../../CONTRIBUTING.md)。

受保护的生产安装保留原标记 `state/require-published-main`。先把测试通过的改动合入本地 `main`，从干净且包含最近拉取的 `origin/main` 的工作树安装。生产验收通过后才推送，再用 `ka doctor` 核对安装记录、本地与远端。推送前仅提示 `publication pending` 属于预期；远端无法核实不能算发布完成。验收失败不推送，恢复保留的上一版组件和安装记录。

不需要本地 KB 时先执行 `./install.sh --without-kb --dry-run` 预览，确认后去掉 `--dry-run`。安装器会保留 `config/kb-disabled` 标记，后续升级仍生效。不会主动删除旧数据、订阅或停止现有进程。已有部署请先读[转换与恢复](../components/service-design.md#optional-knowledge-services)。

## 安装如何运作（design ↔ runtime）

KA 在 **design**（本仓库）与 **runtime**（`~/.knowledge-assistant`，即 `KA_HOME`）之间保持严格边界。你在仓库里构建，然后由 `./install.sh` 把构建产物拷贝/打包进 runtime 目录树。**runtime 永不依赖仓库** —— 一旦部署完成，正在运行的 `ka`、MCP 服务、hooks 和守护进程都是自包含的副本，而不是指回你检出目录的符号链接。`KA_HOME` **本身**就是按四部分组织的目录树（没有 `runtime/` 外壳）；你的线上配置 + 状态与代码并列，分别在 `config/` 和 `state/` 两个数据桶里。

```
clone + build  ──►  ./install.sh  ──►  ~/.knowledge-assistant/   (= KA_HOME)
   (design)          (deploy)            shared/bin/ka, {shared,workshop,
                                         channels,cron,kb}/ops, kb/{core/dist,
                                         mcp,hooks,skills,venvs},
                                         channels/<kind>-daemon
                                         + config/ + state/（你的数据）
```

## 前置要求

- **运行时**：按需安装 Claude Code、Codex 或 [Antigravity](../components/workshop-antigravity.md)，单独完成授权。
- **Node.js** >= 22.5 —— 运行 `ka` CLI、Node MCP 服务、hooks 和 Channel 守护进程。
- **pnpm** >= 9 —— 构建 TypeScript 包。
- **uv** —— 构建 Python MCP 的虚拟环境（`hkprop`、`ibkr`）。仅在你使用这些 MCP 时才需要。
- **tmux** —— workshop 会把每个 CC mate 布局到各自的 pane 里。

## 第一步：克隆并构建

```bash
git clone <repo-url> knowledge-assistant
cd knowledge-assistant
pnpm install --frozen-lockfile
pnpm build
```

`pnpm build` 产出 `dist/` 输出，供 `install.sh` 打包进 runtime（core CLI、MCP 服务、CC hooks）。对于 OpenNutrition MCP（原生 `better-sqlite3` + 内置数据集），安装器首次部署时会自行运行 `npm ci && npm run build`，所以该组件的首次部署会比较慢。

## 第二步：部署到 runtime —— `./install.sh`

```bash
./install.sh --dry-run     # 预览：打印每个动作，不做任何改动
./install.sh               # 把所有组件部署进 ~/.knowledge-assistant/（KA_HOME）
```

务必先跑 `--dry-run`。普通的 `./install.sh` 只会把副本**部署**到 runtime 目录树 —— 它**不会**触碰你当前正在运行的任何东西的注册项（你线上的 `~/.claude.json` MCP 条目、正在运行的守护进程、cron plists、`~/.claude/settings.json` hooks、skill 符号链接）。把这些切换到新部署的 runtime 是独立、显式的 `--switch` 步骤（见第六步）。

### runtime 里会落地哪些内容

下表所有路径都相对于 `KA_HOME`（`~/.knowledge-assistant`）。

| 组件 | runtime 路径 | 如何构建 |
|-----------|--------------|----------------|
| `ka` CLI + ops 脚本 | `shared/bin/ka`、`shared/cli/dist/ka.mjs`、`{shared,workshop,channels,cron,kb}/ops/` | 打包 TypeScript 和 Commander，复制入口和业务脚本 |
| Node MCP：kb、market | `kb/mcp/kb/dist/{index,daemon}.mjs`, `kb/mcp/market/index.mjs` | esbuild `--bundle` 单文件 |
| Node MCP：opennutrition | `kb/mcp/opennutrition/` | 构建 + 拷贝（原生 sqlite + 数据集） |
| Python MCP：ibkr、hkprop | `kb/venvs/{ibkr,hkprop}/` | `uv build` 出 wheel → 安装进 venv |
| Channel 守护进程（telegram + lark + whatsapp） | `channels/{telegram,lark,whatsapp}-daemon/` | esbuild `--bundle` + 脚本（不含密钥） |
| CC hooks（capture/compact） | `kb/hooks/` | esbuild `--bundle`（折叠进 `@ka/core`） |
| core CLI（供 `/kb` 使用） | `kb/core/dist/` | 直接拷贝（tsup 自包含 ESM，并生成 runtime `package.json`） |
| skills（kb、daily-brief 等） | `kb/skills/<name>/SKILL.md` | 直接拷贝；`--switch` 同时链接到 Claude 与 Codex 的技能目录 |
| 配置模板 + 数据目录 | `config/`（`*.example.*` 模板）+ `state/` + `raw/` + `pending-topics/` | 初始化播种，永不覆盖 |

`--only daemon` 会同时构建 Telegram、Lark 和 WhatsApp 三个 runtime；使用 `--only telegram-daemon`、`--only whatsapp-daemon` 或 `--only lark-daemon` 可只部署一个平台。`--switch` 只会启动或重启与 `channel_kind` 一致的目标。对任一 daemon 目标显式传入 `--channel-kind` 时，安装器会把该选择写入共享的 `config/config.yaml`，但不会改动平台配置值或密钥。

### 单组件部署及其他参数

```bash
./install.sh --only node-mcp        # 只重新部署一个组件
./install.sh --only daemon --dry-run
```

| 参数 | 作用 |
|------|--------|
| `--dry-run` | 打印每个动作；不做任何改动。 |
| `--only <component>` | 只部署单个组件。有效值：`ka`、`node-mcp`、`kb-mcp`、`python-mcp`、`daemon`、`telegram-daemon`、`lark-daemon`、`whatsapp-daemon`、`hooks`、`core-cli`、`skills`、`config`。 |
| `--without-kb` | 跳过 KB 检索服务、捕获和标准提炼任务，保留其他工具。 |
| `--skill <name>` | 与 `--only skills` 配合，仅部署并切换指定 Skill，不触碰其他 Skill。 |
| `--switch` | 部署后，把线上注册项切换到 runtime（MCP、ka 链接、cron、hooks、daemon、skills）。见第六步。 |
| `--cleanup-old` | 在确认切换无误后，删除旧的独立守护进程目录和 `.pre-switch` 备份（不可逆）。 |

每个 `--switch` 步骤会先写一份 `.pre-switch-*` 备份；**没有 `--rollback` 命令** —— 要回退需手动还原这些备份（见第六步）。

`KA_HOME=/tmp/ka-itest ./install.sh --dry-run` 会针对一个临时根目录做隔离测试，绝不触碰你真实的 runtime。

带资源的 Skill（包括 `securelink-renewal`）会以完整目录部署。安装器先在同一文件系统的
干净暂存目录构建，再通过带恢复 trap 的替换流程切换；若遭遇硬中断，下次运行会先协调
遗留的 stage/backup 再替换 runtime。正式安装方式是：

```bash
./install.sh --only skills --skill securelink-renewal --switch --dry-run
./install.sh --only skills --skill securelink-renewal --switch
```

仓库和部署后的 Skill 目录只允许包含代码与文档。截图、日志、账户标识、TOTP
值和主机私密配置不得进入 `kb/skills/`。需要持久化的凭据只能放在权限为
`0600` 的 `$KA_HOME/config/secrets.yaml`；`securelink-renewal` 不需要持久化密钥，
也绝不会把 TOTP 写入该文件。数据边界及验证方法见
[`docs/skills/securelink-renewal.md`](../skills/securelink-renewal.md)。

## 第三步：把 `ka` 加入 PATH

`./install.sh --only ka` 用源码仓库锁定的依赖构建并检查 CLI。安装后只需已有的
Node.js 22.5+ 即可解析命令，不依赖源码仓库、pnpm 或 CLI 的 `node_modules`。
若定时任务的 PATH 找不到 Node，入口会检查安装时记录的 `shared/cli/node` 链接。
原有 Python 和 Shell 业务脚本的依赖不变。只在源码目录试用时，先执行
`pnpm build:cli`，再运行 `KA_HOME="$PWD" shared/bin/ka help`。
完整参数见[自动生成的命令参考](../CLI_REFERENCE.md)。

部署后的 CLI 位于 `~/.knowledge-assistant/shared/bin/ka`。把它所在目录加入 PATH，或者做个符号链接：

```bash
# 方案 A：符号链接到一个已在 PATH 中的目录
ln -sf ~/.knowledge-assistant/shared/bin/ka ~/.local/bin/ka

# 方案 B：加入 PATH（追加到 ~/.zshrc 或 ~/.bashrc）
export PATH="$HOME/.knowledge-assistant/shared/bin:$PATH"
```

（在执行 `--switch` 时，`install.sh` 也会替你管理 `~/.local/bin/ka` 这个符号链接。）验证：

```bash
ka help
```

## 第四步：配置一个 Channel

每套安装只启用一个 `channel_kind`。同机服务不同用户时分别安装，先完成
[本地认证和隔离验收](local-instance-auth.md)。不同端口或不同 mate 名称不构成隔离。
以下三选一；选择 Lark 或 WhatsApp 时无需再配 Telegram。

- **Lark**：按 [Lark 指引](../channels/lark/SETUP.md) 配置授权群与发送方式。
- **WhatsApp**：按[完整步骤](../channels/whatsapp/SETUP.md)配置 Baileys。
  双号模式在私有 `secrets.yaml` 中分别填写扫码的 `service_number` 和获准发消息的
  `owner_number`。单号模式在 `config.yaml` 设置 `channels.whatsapp.self_chat: true`，
  私密配置只填 `owner_number`，不能重复填同一号码。取得账号持有人同意后，停掉
  Channel，以安装所属用户在宿主机私密终端运行 `ka channel login` 扫码。配对不启动服务。
  非官方客户端存在账号风险，二维码与配对状态不可分享或入库。

### 聊天中打断或更正任务

Telegram 主人私聊、Lark 授权聊天、WhatsApp（含自聊）在 Codex 和 Antigravity 下使用相同命令。单独发送纯文字，建议写明目标，例如：

- `to main: /stop`：请求停止当前任务，不清除后续消息。
- `to main: /interrupt 改用第二版资料`：请求停止，并把更正指令放在等待队列最前。
- `to main: /queue`：查看本聊天的当前任务与用时、等待消息的序号、摘要、附件数和等待时间。摘要超过 100 个字符时保留前 100 个，后加 `......`。
- `to main: /queue 2`：展开序号 2 的等待消息，保留正文或附件说明的换行，不重发附件。
- `to main: /clear 2`：只移除序号 2 的等待消息，不中断当前任务。
- `to main: /clear`：移除本聊天中发给该 mate 的所有等待消息，不影响当前任务。
- `to main: /stopall`：停止当前任务并清空等待队列。多条消息都发错时，先用它再发送正确内容。

序号不是行号。已有等待消息不改号。新消息取本聊天、该 mate **当前等待的最大序号加 1**；没有等待消息时从 1 开始，正在执行的任务不占号。比如 1、2、3 中删掉 2，下一条是 4；再删掉 4，下一条仍用 4。优先更正可能排在序号更小的消息之前。

`/queue N` 和 `/clear N` 只看当前队列，序号不存在时提示找不到。**序号可能被新消息复用**，重复删除前或切换目标后请先用 `/queue` 核对。`/stop` 不接受序号。

命令只针对本聊天向指定 mate 提交的任务，不影响其他聊天、控制台、定时任务或其他 mate 的委托。群聊中，摘要和详情对群成员可见。可用 mate 编号替代名称，例如 `to 10: /clear 2` 移除发给 10 号 mate 的第 2 号等待消息。停止请求不会撤销已执行的外部操作；请核对最终回执。详见[命令和升级边界](../KA_CLI_USAGE.md#in-chat-turn-controls)。

### Telegram

该守护进程是一个独立的后台进程，把你的 Telegram 私信与一个或多个 agent runtime 会话（Claude Code、Codex 或 Antigravity）桥接起来。它在单一出口持有 bot token —— **agent 进程永不接触 token**。（它取代了已停用的 Claude Code Telegram *插件*；不要使用 `/plugin install telegram` 或 `/telegram:configure`。）

部署后的守护进程代码位于 `~/.knowledge-assistant/channels/telegram-daemon/`，但它**自身不持有任何配置或密钥** —— 它从共享的 `config/` 桶读取：端口（及轮询调优）来自 `config/config.yaml`（`channels.telegram.port`，默认 `9877`），token + owner id 来自 `config/secrets.yaml`（`channels.telegram.{token,owner_chat_id}`）。安装器可以初始化 `config.yaml` 并写入其顶层 `channel_kind`，但不会写入平台配置值，也绝不写入 `secrets.yaml`。

1. 通过 [@BotFather](https://t.me/BotFather) 创建一个 bot，记下 token。

2. 找到你的数字 Telegram user id（例如私信 [@userinfobot](https://t.me/userinfobot)）。

3. 配置密钥。把 `channels.telegram` 块加进 `~/.knowledge-assistant/config/secrets.yaml`（若文件不存在，先从模板创建 —— 见[服务凭据](#服务凭据可选)），并 `chmod 600`：

```yaml
# ~/.knowledge-assistant/config/secrets.yaml
channels:
  telegram:
    token: "<your bot token>"               # 来自 @BotFather
    owner_chat_id: "<your numeric telegram user id>"   # 只有此用户能触达守护进程
```

   端口是非密钥项，位于 `config/config.yaml` 的 `channels.telegram.port`（默认 `9877`）；仅在需要改端口时才在那里编辑。守护进程**fail-closed** —— token 或 owner id 为空/缺失则不启动（跑 `ka doctor` 暴露配置错误）。

4. **仅独立部署**：配置完成后先执行 `ka channel start` 和 `ka channel status`。Workshop 不负责启动 Channel。不要公开完整的状态输出。

## 第五步：首次启动 —— `ka workshop`

```bash
ka workshop                 # 仅独立部署：拉起 workshop（分屏 pane 布局）
ka workshop --window        # 每个 CC 一个 tmux 窗口，而非 pane
ka workshop --dry-run       # 预览布局，不实际启动
```

`ka workshop` 会启动 `~/.knowledge-assistant/config/workshop.yaml`（首次安装时由 `config/workshop.example.yaml` 初始化播种 —— 编辑它来声明 pane/cwd）中所有标记为 `default: true` 的 mate。每个 mate 都是在独立 tmux pane + cwd 中运行的已配置运行时（`cc`、`codex` 或 `antigravity`）。在 Telegram 里用 `to <name>: <message>` 把消息路由给某个 mate。

对于 Codex mate，Workshop 会管理每个 mate 独立的 loopback App Server，并恢复 cwd 精确匹配的最新会话（或显式指定且 cwd 匹配的 thread）。如果没有既有会话，TUI 会创建 canonical thread，Workshop 随即接管；rollout 可恢复后，Channel 在原连接上升级订阅，因此新会话与恢复会话具有相同的流式输出行为。

用 `ka workshop --help` 查看帮助，用 `ka workshop startup-plan` 预览默认列表。托管模式等待自动恢复后用 `ka workshop check-defaults` 核验，不写死数量。不同 mate 可共享工作目录；同目录的 Codex mate 应分别绑定不同 thread。

在宿主机普通终端运行 **`ka workshop attach`**，按 **Ctrl-b d** 分离。托管模式使用独立 socket，普通 tmux 显示 “no sessions” 不代表 Workshop 已停止。无法连接时先退出其他 tmux，再查 `ka services status` 和 `ka services doctor`。

**消息验收**：在聊天中单独发送 `to main`（不加引号），应收到本地选择确认，不消耗模型轮次。
随后直接发送正文，或用 `to study 你好`、`to study: 你好` 一次完成选择和发送。
多目标和广播不改变上次的单选。WhatsApp 单号请在“发消息给自己”中测试：
选定后普通笔记和无说明附件也会发给该 mate，Channel 重启后仍然生效。
用 `ka channel status` 区分设备连接、收件和回复；`accepted` 包括选择命令，不等于模型已回复。

常用动作：

```bash
ka workshop start <name>           # 启动一个已声明的 mate
ka workshop stop  <name>           # 停止一个 pane（不带名字 = 整个 workshop）
ka workshop spawn-mates <name> <workdir>   # 注册一个新 mate 并启动它
ka workshop restart                # 重启整个 workshop（不带名字 = 全部）
```

## 第六步（可选）：把线上注册项切换到 runtime

在全新机器上，你可以直接注册 runtime。在已经跑着旧部署的机器上，`--switch` 会把你线上的注册项切换到新部署的 runtime，并在切换前先备份每个目标：

```bash
./install.sh --switch --dry-run    # 预览切换
./install.sh --switch              # 重新接线 MCP / ka 链接 / cron / hooks / daemon / skills
```

`--switch` 会把 `~/.claude.json` 的 MCP 条目重新指向 `$KA_HOME/kb/mcp/*`，把 `ka` 符号链接指向 `$KA_HOME/shared/bin/ka`，把 cron plists 和 CC hook 路径重新指向 runtime，把任何遗留的守护进程 `state.json` 迁移进 `$KA_HOME/channels/<kind>-daemon/` 并重启活动守护进程，并将技能链接到 Claude Code 与 Codex 的发现目录。（守护进程**密钥**不会自动迁移 —— 请先填好 `config/secrets.yaml channels.<kind>`。）每一步都会先留一份 `.pre-switch-*` 备份。**没有 `--rollback` 命令** —— 如果发现哪里不对，手动还原：把各个 `~/.claude.json.pre-switch-*` / `~/.claude/settings.json.pre-switch-*` / `*.plist.pre-switch` 拷回原处，把 `~/.local/bin/ka` 符号链接指回它的 `.pre-switch-target`，再重启旧 daemon。（确认无误前不要跑 `--cleanup-old` —— 它会删掉这些备份。）

确认切换健康后，可选择性地回收旧布局：

```bash
./install.sh --cleanup-old         # 删除旧守护进程目录 + .pre-switch 备份（不可逆）
```

两种部署方式都一样：`channels.<kind>` 只配置通信渠道，`kb.capture.mates`
控制采集授权；`cron.yaml` 中每个 `inject-prompt` 任务用 `mate` 指定收件人。
知识库目录、蒸馏执行参数和检索配置分别归入 `kb.path`、`kb.distill` 和
`kb.retrieval`。蒸馏周期仍只看 `cron.yaml` 的 `kb-distill` 任务；迁移不会
移动知识库数据，也不改变主机的 `kb-disabled` 标记。
升级旧机器时，先运行 `ka config migrate` 只读预演。`fields` 列出迁移后的
字段，`removed` 列出待删除的旧开关 `memory.frozen_snapshot`。它只控制过
读取日志，没有缓存主题。新版 `kb_read_topic` 每次直接读取 Markdown 文件，
无需传 `force`。迁移保留其他 `memory` 设置和历史日志，不影响蒸馏进度。
核对所有提示任务（含已停用的任务）并升级、重载读取器后，才可执行
`ka config migrate --readers-reloaded --execute`。不会自动选择收件人。
托管模式下看预演的 `requires_host`：仅清理旧开关、等价迁移蒸馏配置且不影响服务时，
安装账户可直接执行；为 true 时须在 Workshop 外的主机终端先运行 `sudo -v`。
执行时会重新核验。遇到短时锁冲突，最多等待 8 秒，不重复执行写入。
替换磁盘文件不会刷新常驻进程内已加载的采集模块，详见
[旧配置迁移](../KA_CLI_USAGE.md#retiring-old-routing-settings)。

## 第七步（仅独立部署）：定时任务 —— `ka cron install`

KA 的 cron 任务（如 `kb-distill`、`daily-brief`）在 `~/.knowledge-assistant/config/cron.yaml` 中声明，并实体化为操作系统级的 launchd/cron 单元。编辑该 yaml 后（或为修复漂移），同步它们：

```bash
# ka-profile: standalone
ka cron install --dry-run     # 预览将创建的 OS 单元
ka cron install               # 幂等同步：yaml → OS 单元
ka cron list                  # 列出任务及其调度 / 上次运行 / 状态
```

其他子命令：`ka cron add --name N --schedule S --kind K --command C`、`ka cron disable <name>`、`ka cron run <name>`（前台运行，用于调试）、`ka cron uninstall`（移除 OS 单元，保留 yaml）、`ka cron import`（导入旧的 `com.knowledge-assistant.ka.{kb-distill,daily-brief}` plists）。详见 [cron 命令手册](../KA_CLI_USAGE.md#ka-cron--declarative-scheduled-jobs)。

## 第八步：验证

```bash
ka help services           # 也可在命令、子命令后加 -h 或 --help，不会触发操作
ka services agent --help  # 可选服务代理，默认未登记
ka status                  # 部署模式、默认 mate、收消息、附件、可选 KB 和任务
ka doctor                  # 深入诊断和按部署模式区分的建议
ka channel status --json   # 当前 Telegram、Lark 或 WhatsApp 的状态；不要公开原始输出
```

`status` 退出码 0 表示正常，1 表示降级，2 可能表示会话不存在。`doctor` 有警告或错误返回 1。
二者的参数或通道配置错误返回 2。托管部署另查 `ka services status` 和 `ka services doctor`。
`scheduled` 只代表已调度，执行结果看 `ka cron history NAME`。`apply required` 表示存在差异，先预览
`ka services plan` 和 `ka services apply`。如需让指定系统用户维护既有 Channel 或 KB，
请先阅读[服务代理安装和撤销说明](../components/service-agent.md)。普通安装不自动提权。
Linux 和 macOS 上可单独审批 `ka services agent export 目录 all 操作员UID`，覆盖该实例已安装的服务、任务、
定时器和 Channel/KB 代码升级回滚。每个实例独立登记，不自动扩权到新单元。
macOS 上管理员需分别核验并安装系统控制代理和普通用户发布进程的两份 LaunchDaemon 定义，
并在升级旧授权时先撤销旧登记。已有受限授权不会自动升级。代理命令默认预览，
`job.NAME` 指单次执行，`timer.job.NAME` 指调度。在 macOS 上二者共用一份 plist；
暂停调度需等任务空闲，手动运行要求调度已加载，停止本次执行不卸载调度。
不要在计划触发时刻暂停。失败标志重置仅适用于 systemd。下行的立即操作
规则仅指不经过 agent 的传统服务命令。
安装、更新、卸载服务默认预览；
`start/stop/restart` **立即操作**，省略角色会作用于全部服务。详见[命令手册](../KA_CLI_USAGE.md)。

如使用 Claude Code，在会话里：

```
/kb status       # 知识库路径、主题数量、待处理项
/kb topics       # 列出主题（首次安装时为空）
```

## Google 套件（Gmail + 日历）

`/mail` 和 `/calendar` skill 通过 [gogcli](https://github.com/steipete/gogcli) 访问 Google Workspace。

```bash
brew install gogcli
gogcli auth credentials set /path/to/client_secret.json   # 从 Google Cloud Console 下载的桌面应用客户端 JSON
gogcli auth add user@example.invalid                            # 打开浏览器 OAuth；每个账户重复一次
gogcli auth list                                          # 验证
```

无桌面的 Linux 使用文件 keyring 时，可将密码保存在权限为 600 的
`~/.config/gogcli/keyring-env.zsh`。Google skills 只会在每次 `gogcli`
命令所在的 shell 内加载它；不要把密码全局导出到 Workshop 或 cron。

如果遇到 "missing client_id/client_secret"，请展平 JSON —— 把 `installed` 键的内容移到顶层。在 `memory/topics/tools.md` 中配置哪些账户用于邮件、哪些用于日历。

| 命令 | 说明 |
|---------|-------------|
| `/mail` 或 `/mail check` | 查看所有账户的未读邮件 |
| `/mail search <query>` | 搜索邮件 |
| `/mail send <to> <subject>` | 发送邮件（发送前先确认） |
| `/calendar` / `/calendar week` | 今日 / 本周日程 |
| `/calendar add <title> <time>` | 创建日程（创建前先确认） |

## 服务凭据（可选）

某些 MCP 需要 key/凭据。它们存放在 `~/.knowledge-assistant/config/secrets.yaml`（已 gitignore —— 切勿提交）：

```bash
(umask 077; cp -n config/secrets.example.yaml ~/.knowledge-assistant/config/secrets.yaml)
chmod 600 ~/.knowledge-assistant/config/secrets.yaml
```

只在本机编辑必要的键。COROS 健康数据使用官方 OAuth；不要在文档、日志或工作区保存授权令牌。

如果某个 key 缺失，对应功能会被跳过。

## MCP 工具（由 KA 注册）

| MCP | 工具 | 认证 |
|-----|-------|------|
| knowledge-assistant | `kb_search`、`kb_read_topic`、`kb_list_topics`、`kb_status` | 无 |
| market-data | `crypto_price(s)`、`stock_quote(s)`（CoinGecko / Yahoo） | 无 |
| opennutrition | `search-food-by-name`、`get-food-by-id`、`get-foods`、`get-food-by-ean13` | 无 |
| hkprop | `search_listings`、`get_listing_detail`、`list_districts`、`agent_contact`、`commute_to_school` | 无（Python venv） |
| ibkr | `portfolio_positions`、`portfolio_pnl`、`stock_quote(s)`、`historical_*` | IBKR Gateway |
| amap | 天气 / 地理编码 / 导航 / POI | `amap_api_key` |

购物（`/taobao-native` 通过淘宝桌面版 app，`/jd` 通过 Playwright）以及娱乐（豆瓣）相关的 skill/MCP 也可用；具体细节见各自的 skill 文件。

## /kb 命令与数据流水线

在私有 `config/config.yaml` 的现有 `channels` 下设置 `capture`（mate 名称列表，默认不采集）。
Codex、Antigravity 可共用工作目录，不共享授权和会话。设置 `kb.distill.source: turns` 按轮蒸馏；
`kb.distill.runtime` 仅指定执行器。兼容默认值 `auto` 对 Codex 使用按轮模式，对 Claude Code
保留旧流程。先看 `ka kb capture status --json`、`ka kb distill --dry-run`，再检查
`ka kb distill status` 与 `ka kb status`。[配置示例与迁移边界](../components/kb-turn-capture.md)。

| 命令 | 说明 |
|---------|-------------|
| `/kb distill` | 在后台按配置处理已授权的待蒸馏记录 |
| `/kb search <query>` | 搜索知识库 |
| `/kb topics` / `/kb read <topic>` | 列出 / 读取主题 |
| `/kb status` / `/kb config` | 知识库状态 / 当前配置 |
| `/kb pause` / `/kb resume` | 暂停 / 恢复捕获（跨会话持久） |
| `/kb suggest-topic` / `/kb approve-topic <name>` | 查看 / 批准建议的主题 |

驱动流水线的触发器：

| 触发器 | 执行内容 |
|---------|--------------|
| `/kb distill`（手动） | 固定本批快照，核验逐项确认，更新每日记录、主题并尝试增量刷新索引 |
| `kb-distill` cron | 与手动相同 —— 在有未处理内容时按调度运行 |
| Codex 完成事件 / Stop | 按 mate、运行时、会话、轮次去重，写入私有 `raw/` |
| Antigravity 宿主 | 成功完成后保存用户文字和模型答复，不扫描原生历史 |

LLM 即是提炼引擎 —— 无任何外部 API 调用。知识库是纯 Markdown，兼容 Obsidian，对 git 友好，且可移植。

### 知识库目录结构

```
workspace_path/               # kb.path 的上级目录
├── SOUL.md  USER.md  IDENTITY.md  AGENTS.md  MEMORY.md（可选）

memory/ = kb.path/    # 默认 ~/knowledge-base/
├── INDEX.md                  # 自动同步的主题索引
├── raw/                      # 原始会话记录（Stop/PostCompact hooks）
├── conversations/            # 每日摘要（提炼输出）
├── topics/                   # 带 frontmatter 的结构化知识
├── pending-topics/           # 待审批的主题建议
└── .vectors/                 # fts5/kb.sqlite（默认）；lancedb/（按需启用）
```

每个角色可以有独立的 `cwd` 和 `AGENTS.md`。把审核过的共同约定、用户资料与记忆索引
放在私有工作区，明确引用需要的文件。共享检索与 `kb.capture.mates` 采集名单分开设置。
角色说明不是 OS 权限。修改后用安装所属账号逐个检查空闲、重载和核验，详见
[工作区与会话](../KA_CLI_USAGE.md#workspace-instructions-and-reload)。

## 自定义配置（可选）

编辑已安装的配置。仅当文件不存在时从模板初始化，密钥单独配置：

```bash
cp -n config/config.example.yaml ~/.knowledge-assistant/config/config.yaml
```

| 设置项 | 默认值 |
|---------|---------|
| `kb.path` | `~/knowledge-base/` |
| `workspace_path` | `kb.path` 的上级目录 |
| 状态目录 | `~/.knowledge-assistant/state` |
| 密钥文件 | `~/.knowledge-assistant/config/secrets.yaml` |
| 提炼间隔 | `2h` |
| 最大搜索结果数 / 最低分数 | 5 / 0.7 |

## 迁移到新机器

1. 按前三步部署已发布版本。单独恢复工作区与经过审阅的配置，核对路径、权限、会话及 KB 模式。
2. 凭据经私密渠道配置，按需重新授权。密钥文件、令牌和运行日志不入 Git。
3. 切换前先排空旧部署，避免两台机器同时轮询或触发任务，私下保留回滚材料。
4. 只激活一种管理方式，分别核验 `ka status`、`ka doctor`、`ka workshop attach`、实际收发和下一次定时任务的结果。

## 测试

```bash
pnpm test                                   # 所有包的单元测试
cd kb/tools/hkprop-mcp && uv run pytest      # hkprop MCP 测试
```
