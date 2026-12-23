# 同机独立安装：本地认证与验收设计

范围：一名普通 OS 用户、一套 KA、一个 Workshop。继续使用现有 KA_HOME、
config.yaml、workshop.yaml、secrets.yaml、cron.yaml、服务名及目录；不引入
Profile、Tunnel、跨组注册表、用户切换或新的守护进程。默认不启用。

## 先定义通过条件

| 场景 | 预期 |
| --- | --- |
| 两个独立安装，同名 main、不同 Bot 和目录 | 各收自己的消息，回原 Bot，重启不串组 |
| 同名 KB 主题，内容不同 | 各自可查，无凭据、错误凭据、另一安装的凭据均不能读取 |
| Channel、KB、MCP、管理接口 | 验证先于解析和任何副作用，跨实例拒绝不投递、不关机 |
| Codex App Server | 不暴露未鉴权的本机控制口；单独验证官方支持的传输 |
| 同一私有监听地址或不安全的密钥 | 启动前报错，不接管，不发送密钥，不静默降级 |
| 独立账号退出、机器重启 | 服务仍由系统管理；分别恢复默认 Mate、采集、蒸馏及索引 |
| 升级或回退 | 单用户原配置继续可用；双用户不能一端仍裸露就宣称完成 |

## 决策：按用户部署，不改消息路由

同一份发行包可安装多次。每个 OS 用户使用自己的 HOME，KA_HOME 仍默认为
`$HOME/.knowledge-assistant`。不共享可写程序、工作区、会话、订阅登录目录、
密钥、Bot、Webhook、收件箱、备份或索引。代码版本可相同，不复制已登录的安装树。
普通账号无 sudo、对方组权限、额外 ACL、代理转发或共享宿主控制接口。
管理员仍可维护全机；同一账号内的 Mate 互相信任，不声称按 Mate 隔离。

若单独配置 Linux 单向管理挂载（如 idmapped mount），应只向受信任的管理员
开放，并分别验证管理员读写和反向拒绝。能写入另一账号的程序或凭据，等同于
信任管理员代表该账号操作。这不是 KA 默认功能，也不是双向隔离。
文件视图本身不会切换 CLI 的执行身份；服务管理仍须使用正确账号及主机授权。

每套安装只接自己的 Channel。原样使用现有 Workshop 注册、寻址和默认启动逻辑；
两边都可叫 main、都可以是 #1。各自的 Bot 还必须独立校验发送者或群授权，
本地认证不替代外部访问控制。KB 仍用本账号的 `kb.path`、捕获名单、蒸馏任务和
检索进程；给第二套单独启用 main 即可，不让任一实例扫描对方路径。

## 复用服务管理

- Linux 用现有 systemd 系统服务的 `User=`；macOS 用系统 LaunchDaemon 的
  `UserName`，不是跟登录会话一起结束的 LaunchAgent。两者均设置各自 HOME、
  安装根、工作目录、tmux 路径及 0077 掩码。现有 `shared/ops/service_plan.py`
  已按 UID 和安装根摘要生成服务名。不需要常驻 SSH 或新总控进程。
- 私有模式下 Channel 和 KB 不监听 TCP，原有地址配置留给兼容模式及逻辑寻址。
  Copyparty 仍单独认证、挂载；为每套设置独立端口、目录和凭据。不要共用订阅目录。
  主机必须允许服务账号无人值守读取自己的必要凭据；加密家目录、钥匙串解锁和
  挂载需要单独验收，不要借用另一账号的登录状态。

## 本机认证与升级步骤

所有命令都用该套安装的普通账号执行。旧安装升级代码后仍是 legacy；
先把 CLI、Channel、KB（如启用）、Workshop、Cron 和 hooks 升级到配套版本。
不要直接给旧守护进程放密钥，旧版不认识它。使用支持 Unix socket 的 Codex。
每套分别操作，先保护原有安装，再给新用户开放 shell。

1. 先运行 `ka auth doctor` 检查目录、ACL、凭据、已部署读者和服务端版本。
   `ka auth doctor --path /absolute/backup-directory` 另查一处外部备份目录。
   发现异常时返回非零和类别；workspace:N 按 workshop.yaml 中的顺序从 1 编号。
   `ka auth status` 只检查是否启用及密钥，不是联网或隔离证明。`ka auth enable` 只预览；
   `reader_versions` 表示需补齐配套版本，包括当前 Channel 与已启用 KB 的
   启动、停止、查询脚本以及发布入口。`socket_path` 表示状态路径不适用：
   检查包含 Codex 最长文件名在内的完整路径（按字节计，须小于 104 字节）及
   `:`、`?`、`#`、`%` 等保留字符。修复后重新预检。
2. 维护窗口内由现有管理器暂停任务和自动恢复，排空并停掉 Mate、Channel 及 KB。
   用独立终端运行 `ka auth enable --drained --execute`。程序检查部署锁、已有
   启动锁、Channel PID 和 KB 新旧 PID 位置（包括配置中的 `state_dir`）。
   受管 KB 的 PID 统一写入 `KA_STATE_DIR`，日志仍在原处，不迁移历史数据。
   `--drained` 是操作者确认，不能替你停止进程或发现所有外部客户端。
   重复启用不会替换健康密钥。生成中断时先检查状态，禁止同时删除两个标记目录。
3. 按原管理方式恢复组件和 Mate。检查 `ka auth status` 为 private、
   `ka channel status --json` 的 local_transport 为 ka-local-v1、
   `ka kb status`（若启用）、实际 MCP 调用、原端口无本套匿名服务及任务恢复。
   两边都完成后，分别验收 Bot 白名单、文件目录、附件、备份、采集和索引。
4. 后续更新不换密钥。`ka auth rotate` 预览，`ka auth rotate --execute` 在线原子换钥。
   服务端和受管客户端按请求读取，旧密钥不能发起新请求；切换瞬间旧请求可能失败，
   不自动重放写入。已建立的流不会被强制断开。怀疑泄露时还要排空并重启客户端与服务。
5. 丢失或损坏时保持关闭，先检查权限和完整性。预览 `ka auth recover`，停机后执行
   `ka auth recover --drained --execute` 并按第 3 步复验。健康密钥不能走恢复。
   优先回退到认识私有传输的版本；必须回退旧匿名版本时先隔离其他账号并停掉所有读者，
   再配套恢复安装和配置快照。没有自动降级开关。

## 边界与测试

- `config/local-auth/key`：本安装随机生成的 256 位认证密钥，文件 0600，
  两个 local-auth 目录均为 0700。禁止同步、提交、打印、写入命令参数或普通备份。
  `state/local-auth/` 只放本机套接字和非秘密客户端配置。任一目录存在即要求认证。
- Channel 与 KB 在私有 Unix socket 上验证每个 HTTP 请求，先验证再路由。
  Codex App Server 单独使用用户私有 WebSocket-over-Unix。受管 Codex/Claude
  MCP 通过按需启动的 stdio 适配器连接，Antigravity 沿用自己的工具策略。
  独立启动的编辑器、旧 URL、第三方脚本不会自动迁移。订阅、外部 API 和 Bot 凭据不变。
- 启用前按实际安装文件对照构建时生成的读者清单，防止混装。检查关键目录及配置中的
  工作区和 KB 路径，要求有当前账号独占的目录边界；额外 ACL 或权限无法核实时拒绝。
  只检查已知路径、真实目标及父目录，不递归扫描所有内容，不自动 chmod。另行检查
  未登记的外部目录、共享卷及其他链接。修复后重跑；日常可用 `ka doctor` 复查。
- Linux/macOS 通过已接受的 Unix 连接取得对端进程，再核验用户和 tmux pane 祖先。
  仍需既有策略授权；重名、断连或无法验证时保留普通审批，不以实例密钥代替 Mate 身份。
- daemon 明确返回会话失效时，stdio 客户端合并并发重连，重新握手；旧连接等
  在途请求分别返回后关闭。已知只读操作最多重试一次。写操作、认证失败和结果
  不明的传输错误不自动重放。私有 Claude 消费端在通知流打开后才参与收件路由；
  服务重启或套接字短暂不可用时，只对订阅 GET 退避重连，间隔上限 5 秒。
  不依赖用户发起工具调用，不保证平台离线期间所有消息都能补投。
- 运行 `pnpm install --frozen-lockfile --ignore-scripts` 后执行 `pnpm test:local-auth`。
  需要仓库要求的 Node、Python、curl 和支持 Unix socket 的 Codex。
  测试会构建组件，在临时 HOME 安装、启用、换钥、覆盖升级和恢复，使用真实
  Channel、FTS5、Codex 本地连接、模拟 Telegram/Lark；不进行模型付费调用。
  Linux/macOS 服务文件按合成账号生成，不安装系统服务。单 UID 的多个临时 HOME
  不能替代两个真实账号的权限测试；双账号、实机开机、订阅和真实 Bot 需另行验收。
