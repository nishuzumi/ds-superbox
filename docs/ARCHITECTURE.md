# Superagent & Truebot 系统架构文档（v0.1.0）

本文档是 **Superagent（上层组织与编排层，`ds-superbox`）** 与 **Truebot（底层安全沙盒与零信任网关层，`truebot`）** 的完整技术架构总览，对应 `0.1.0` 正式收敛形态：**单一 Minimal ACP VM 运行态、强制多角色 Agent Team、零密钥入盒、零宿主机目录挂载**。

- 细粒度模块与代码索引见 [packages/dsh-superagent/docs/007-architecture.md](../packages/dsh-superagent/docs/007-architecture.md)
- 沙盒控制面与网关实现见 [truebot/README.md](../../truebot/README.md) 与 [truebot/control/README.md](../../truebot/control/README.md)
- 宿主机准备、Docker Compose 启动与运维见 [安装部署指南](DEPLOYMENT.md)
- 产品功能与日常使用见 [功能与使用文档](FEATURES.md)

---

## 1. 系统全景与分层架构

```mermaid
flowchart TB
  subgraph Channels["1. 全渠道接入层（Sources）"]
    GH["GitHub<br/>Issues / PR / Review / CI"]
    TG["Telegram<br/>私聊 / 群组 / Topic / 快捷指令"]
    FS["飞书 / Lark<br/>Bot 严格模式"]
    CHAT["DSH 主对话 & 本地任务<br/>chat-watch / local-watch"]
  end

  subgraph Hub["2. Superagent Hub 组织层（ds-superbox · DSH Web）"]
    ENG["Engine 域核心<br/>Intake · Evals · Tickets · Assignments · Replies"]
    POL["Policy & Speculative<br/>4 档接单模式 / 准入矩阵 / 投机预算"]
    ASS["MasterAssessor<br/>主会话评估器 + 窗口上下文"]
    AGT["AgentRegistry & Memory<br/>静态身份 / Inline 6KB 冻结 / Spill FTS5+BM25 / 自蒸馏"]
    DISP["Dispatch & Review Gate<br/>强制 Agent Team / 规模分流 / 防篡改审计门禁"]
    WD["Watchdog V1 + V2<br/>机械探针 + 按需语义研判 + 熔断栅栏"]
    EXEC["DshExecutor & DaemonWorkers<br/>槽位调度 / 弹性临时 VM / 分支同步 / 模型热同步"]
    MIR["VmMirror<br/>Hub 原生 Session 与 Team 谱系投影"]
    SQL[("SQLite Store<br/>Domain + KV + FTS5 + Effects Outbox")]
    UI["Web 双面板<br/>Superagent（9 Tab）+ VM 管理（8 栏 + PTY / noVNC / 预览 / LLM 网关）"]
  end

  subgraph Sandbox["3. Minimal ACP VM 沙盒执行层（gVisor runsc · 零宿主机挂载）"]
    DM["daemon.mjs（零依赖）<br/>TCP 鉴权 / MCP 代理 / gh 查询 / 心跳"]
    ACP["dsh --profile acp<br/>JSON-RPC stdio + vm-env.js（fd 3 IPC）"]
    TEAM["Team Lead + 并发队友<br/>写角色 / 只读 audit（动态工具硬守卫）"]
    WT["容器内 Worktree<br/>/home/ubuntu/workspace"]
  end

  subgraph Truebot["4. Truebot 控制面与零信任网关（truebot）"]
    CTRL["sa-control:1（:3200）<br/>容器生命周期 / 模版构建 / keyscope / WS PTY"]
    NETD["sa-netd（Rust）<br/>iptables SA-BOX / 路由 / mihomo 配置"]
    GW["sa-gateway:mihomo（172.30.0.1）<br/>TUN + sa-dns + sa-routes + sa-inject + sa-forward"]
    API["sa-api.service（172.31.0.1:3428）<br/>端口认领 → 宿主机 127.0.0.1:3100-3199"]
    BARE[("宿主机裸仓<br/>quarantine 校验 + CAS update-ref")]
  end

  Channels --> ENG
  ENG <--> SQL
  ENG <--> POL
  ENG --> ASS
  ENG --> EXEC
  AGT --> ASS & EXEC & DISP
  WD --> EXEC
  DISP <--> EXEC
  UI --> Hub

  EXEC <-->|"127.0.0.1:310x<br/>TCP JSON-RPC + MCP 帧"| GW
  GW <-->|"sa-forward"| DM
  DM <-->|"stdio JSON-RPC + fd 3 IPC"| ACP
  ACP --> TEAM --> WT
  DM -->|"事件流 _dsh_superagent/event"| MIR --> UI

  EXEC -->|"truebot API（boxes/admin scope）"| CTRL
  UI -->|"WS PTY / 规则 / 模版"| CTRL
  CTRL --> NETD --> GW
  DM -->|"control 路由认领端口"| GW --> API
  EXEC <-->|"Git bundle + quarantine"| BARE
  WT -->|"模型 / GitHub HTTPS（仅占位凭据）"| GW
  GW -->|"sa-routes / sa-inject 动态代注入真实密钥"| EXT["模型网关 / GitHub API"]
```

---

## 2. 仓库与组件分工（统一版本 `0.1.0`）

| 仓库 | 包 / 组件 | 职责边界 |
| :--- | :--- | :--- |
| **`ds-superbox`** | `packages/dsh-superagent` (`0.1.0`) | Hub 组织编排层：多渠道 Source 插件、Policy 与投机执行、域引擎与 SQLite 持久化、强制 Agent Team 编排与审计门禁、静态 Agent 身份与自演进记忆、Watchdog V1+V2、Minimal ACP 执行器与原生镜像投影、9 Tab 管理面板 |
| **`ds-superbox`** | `packages/dsh-truebot` (`0.1.0`) | VM 管理面板与受限工具集：8 栏控制台（VM 列表 / 镜像模版 / 环境变量 / LLM 网关 / 网络规则 / 密钥 / 端口占用 / 网络日志）、WebSocket xterm PTY 终端、noVNC 桌面、Cloudflare 预览隧道、`truebot_*` 审批工具、向 `dsh-superagent` 提供 `boxes` scope API 服务 |
| **`truebot`** | `control/` (`sa-control:1`, `0.1.0`) | TypeScript 零运行时依赖控制面（`:3200`）：gVisor 容器全生命周期、`ephemeral` 无卷临时容器、`autostart` 自愈、`keyscope`（`admin` / `boxes`）与属主守卫、gVisor 感知模版构建与固化、内置 `pkg-*` 可选规则组、PTY 终端桥接 |
| **`truebot`** | `netd/` + `inject/` + `gateway-image/` | Rust 零信任网络与凭据注入套件：`sa-netd`（编排 iptables 与 mihomo）、`sa-dns`（按 box 授权解析）、`sa-routes`（具名路由代鉴权）、`sa-inject`（HTTPS MITM 代注入 GitHub 等密钥并写审计日志）、`sa-forward`（回环端口转发）、`sa-api`（systemd 托管端口认领） |

---

## 3. 核心域模型与端到端工单流转

`Engine`（`src/core/engine.ts`）是所有核心聚合的**唯一写入口**，全部状态变更在单 SQLite 事务内完成，外部副作用经持久化 `Effects` 队列在事务提交后异步执行：

```mermaid
sequenceDiagram
  autonumber
  participant Src as 渠道 Source
  participant Eng as Engine + Policy
  participant Ass as MasterAssessor（主会话）
  participant Exec as DshExecutor + VmHost
  participant VM as Minimal ACP VM（gVisor）
  participant Gate as Dispatch Audit Gate

  Src->>Eng: receive(Trigger)
  Eng->>Eng: 准入矩阵校验 & 线程批处理（Eval）
  alt 显式指派 / 已有工单跟进
    Eng->>Exec: 直接建单或投递 Input（无需 Eval）
  else 推断候选（observe / speculative / auto）
    Eng->>Ass: 推送候选卡片 + 线程上下文窗口
    Ass->>Eng: decide(accept / speculative / ignore)
  end

  Exec->>Exec: per-ticket 弹性拉起 eph-* 容器 或 复用共享 VM<br/>自动同步默认分支（ls-remote 快路径 + quarantine）
  Exec->>VM: 创建 worktree + 注入受控 env + 启动 ACP 会话
  VM->>VM: Team Lead 评估规模（<=20行单文件直出 / 否则 orchestrator_plan）
  VM->>VM: 并发 spawn_teammate（写角色 + 只读 audit）<br/>fd 3 IPC 动态下发工具黑名单守卫
  VM-->>Exec: _dsh_superagent/event → VmMirror 实时投影至 Hub 会话与团队面板
  VM->>Gate: audit_verdict + orchestrator_report(ready)
  Gate->>Gate: 校验工作树干净 / 分支正确 / 非空提交 / 审计期间零篡改
  Gate-->>Exec: 通过 → 回传验证后的 Git bundle 到宿主机裸仓
  Exec->>Src: Outbox 幂等回复结果 / 绑定 PR
  Exec->>Exec: 结单回收 eph-* 容器 + ExperienceDistiller 自主蒸馏经验
```

### 关键不变量
1. **单写者原则**：`Engine` 独占 Trigger/Thread/Decision/Ticket/Assignment 写入；`Settings` 独占修订配置；`Prompts` 独占提示词版本；`Outbox` 独占回复回执；`Effects` 独占持久化副作用队列。
2. **端口隔离**：`src/core` 纯逻辑零 I/O；`src/sources` 不依赖 `src/app`；`src/client` 仅通过类型契约 `src/app/api.ts` 与后端交互。
3. **执行分派**：Minimal ACP VM 始终通过 Hub 的 MCP 团队工具执行。本机有 DSH Agent Teams 服务时使用团队预设，否则使用单执行器工作流。

---

## 4. 全渠道、策略路由与后台静默投机执行

- **5 类渠道统一抽象（`SourceKind`）**：
  - **GitHub**：支持多仓库配置（`repositories: RepoVmPolicy[]`）、Issues/PR/Review/CI 监听，兼容 Fine-Grained PAT（`/notifications` 返回 403 自动降级仓库流）。
  - **Telegram**：基于 DSH 原生凭据 `tokenRef` 实时解析与指纹轮换、`isAllowedSender` 权限门禁、富文本分片、速率退避与 `/status` `/vms` `/start` `/help` 快捷指令。
  - **飞书（Lark）**：支持群聊/私聊严格准入与图片附件透传。
  - **DSH 主对话（`chat-watch`） & 本地任务（`local-watch`）**：支持面板直接派单与主会话自然语言协同。
- **4 档接单模式**：`off` / `observe` / `speculative` / `auto`，配置带乐观锁（409 冲突保护）与版本历史。
- **后台静默投机执行（`speculative`）**：
  - 针对群聊报障或 CI 异常信号，经 `triggerMode`（`dynamic` / `at`）、关键词预筛与 `inspectMemorySafety` 零 Token 防注入校验后，仅利用**空闲槽位**静默启动（正式任务到达秒级抢占）。
  - 在独立 worktree 与 `DSH_SUPERAGENT_SPECULATIVE=1` 只读 PATH 垫片（拦截 `git push` / `gh` 写 / `lark-cli` 写）和机械预算（默认 15 步 / 10 分钟）内验证，对外部渠道零打扰。
  - 成功转入「草稿就绪」支持一键采纳或同线程正式指派秒级复用；失败或丢弃则清理 worktree 并将脱敏线索沉淀至 `speculative-abandoned.md`（同步入 FTS5 索引）。

---

## 5. 多角色 Agent Team 与 Minimal ACP 原生协同

系统保持 `executor.dispatch = true`。Minimal ACP VM 始终使用团队协作与审计协议，本机在启用 DSH Agent Teams 时也使用该协议。

1. **规模分流**：`<= 20 行且 1 个文件` 的小改动允许 Team Lead 走 fast-pass；其余任务必须先调用 `orchestrator_plan` 制定角色分工（必含只读 `audit` 角色）。
2. **Hub 托管原生异步工具集**：在 Minimal ACP VM 中，`DaemonWorkers` 通过 `daemon.mjs` 的本地 HTTP MCP 代理（`127.0.0.1:3083/mcp/<key>`）按角色最小权限暴露 `spawn_teammate`、`send_message`、`list_agents`、`wait_agent`、`interrupt_agent`、`orchestrator_plan` 与 `audit_verdict`。
3. **容器内硬权限守卫（零外部依赖 IPC）**：`daemon.mjs` 与容器内 `dsh --profile acp` 之间通过 Node IPC（**fd 3**）直连 `dsh-superagent/vm-env` 插件，支持：
   - **`policy` 帧**：实时向指定 ACP 会话注入工具黑名单（计划含写角色后封禁 Lead 的 `write`/`edit`；所有队友封禁 `subagent`/`subagent_fork`/`workflow` 及本地同名通信工具；`audit` 角色额外封禁 `write`/`edit`，且经 `agent/created` 按 `parentSession` 自动继承防穿透）；
   - **`steer` 帧**：在回合运行中将人类追问、队友收尾汇报或 Watchdog 纠偏消息无阻塞插话注入当前回合（带 `requestId` 幂等去重）。
4. **防篡改独立审计门禁**：`BoxWorkers.dispatchGate` 结合 `RemoteEnvironments.treeOf()` 在 `ready` 汇报时强制核验：工作树干净、位于目标工单分支、存在非空提交、最新 `audit` 结论 `passed === true` 且提交树摘要与审计时完全一致（单轮最多 2 次返工，连续 5 次违规熔断转 `blocked`）。
5. **DSH 原生团队视图投影（零自建团队 UI）**：`VmMirror` 将容器内主会话及队友子会话以 `origin: 'subagent'` + `parentSession`、`subagent/descriptor (v3)`、`subagent/catalog`、v2 `team/member` 与 `team/task` 写入 Hub 持久化，直接由 DSH 官方「智能体团队」面板与谱系切换器原生呈现，即使临时 VM 已销毁仍可完整回看。

---

## 6. 静态 Agent 身份名册与自主演进经验记忆

- **三类静态身份（`AgentRegistry`，零后台空跑开销）**：
  - `orchestrator`（调度器）
  - `worker:<owner/repo>`（按监听仓库派生的专属 Worker）
  - `role:<roleId>`（内置角色 `backend` / `frontend` / `audit` 覆写，及自定义专业角色 CRUD）
- **两层记忆存储（`AgentMemoryStore`）**：
  - **Inline 冻结前缀**：每身份独立的 `MEMORY.md`（6,000 字符预算，超限自动溢出至 `topics/`），在会话首轮冻结注入，保护模型 KV 前缀缓存。
  - **Spill 按需只读召回**：`topics/<slug>.md` 建立 SQLite **FTS5 trigram** 索引并结合 **Okapi BM25 + CJK 2-gram** 排序，通过只读 `memory_recall` 工具跨身份按需检索。
- **安全与可逆演进（`ExperienceDistiller`）**：工单完结或人工纠正后自动蒸馏经验，按项目/角色严格分层归属并支持跨仓冲突 `revise` 修订；写入前强制过 `inspectMemorySafety`（拦截疑似密钥与提示词注入），所有变更追加记录至 `journal.jsonl`，支持面板审阅、单条删除与按 `journalId` 无损撤销。

---

## 7. 独立卡死监测与按需语义看门狗（Watchdog V1 + V2）

统一覆盖本机与 Minimal ACP VM（含活跃队友遥测透传），支持 `off` / `observe` / `auto` 三档模式：

- **V1 零开销机械探针（`src/app/watchdog.ts`）**：实时追踪静默超时、连续工具报错（解析 DSH `bash`/`pwsh` 的 `[exit code: N]` 非零尾标）、同文件/同动作死循环与步数上限，自动豁免等待/轮询类工具。
- **V2 按需语义研判（`src/app/watchdog-judge.ts`）**：健康短任务 **0 次额外模型调用**；仅在命中机械异常或长任务每 25 步 / 15 分钟时，携带脱敏近 15 条轨迹调用独立模型研判，输出：
  - `on_track`：正常放行；
  - `nudge`：通过实时 `steer` 注入 `[Watchdog 纠偏]`（单轮限 2 次，常规巡检 5 分钟冷却，单轮最多 4 次研判额度）；
  - `circuit_break`：确认停机（`waitTurnSettled`），将工单安全转入「待人工处理（`blocked`）」并写入 `watchdogFenced` 栅栏防止重启误续跑。

---

## 8. Minimal ACP 单一沙盒与自动化运维闭环

系统已彻底移除 Full DSH VM 形态，所有沙盒统一运行轻量 **Minimal ACP VM**：

- **容器内极简运行态**：零宿主机目录挂载，核心进程为零依赖 `daemon/daemon.mjs`（TCP 鉴权、端口认领、本地 MCP 转发、`gh` 代理、10s 心跳）与无头 `dsh --profile acp`（加载 `dsh-superagent/vm-env`）。内置 `sa-repo-docker:0` 额外运行盒内 `dockerd`，通过本地套接字提供 Docker、Buildx 与 Compose。子容器共享沙盒的网络命名空间，镜像拉取可显式授权 `pkg-docker`。
- **共享池 vs 每工单弹性临时 VM（`per-ticket`）**：
  - 仓库可在 `RepoVmPolicy` 中绑定默认镜像模版、隔离模式（`shared` 或 `per-ticket`）与单仓并发上限（1–8）；
  - `per-ticket` 模式来单即拉起无持久卷 `eph-*`（`ephemeral: true`）临时容器，自动继承模版默认网络规则（并剥离与 GitHub 凭据注入冲突的明文规则），结单由持久化 `reclaimEphemeral` 等待停稳、回传分支并销毁回收；追问或停机恢复时按仓库最新模版冷重建并还原分支；启动自动清扫孤儿容器。
- **默认分支自动同步**：新单建 worktree 前与 PR 合入后，通过隔离 VM 自动检查上游默认分支（`git ls-remote` 零传输快路径 + 同仓并发合并 + 30s 冷却防抖 + `quarantine` / fast-forward / 符号链接校验 + CAS `update-ref` 原子更新）。
- **模型路由与凭据在线热同步**：监听 DSH 模型配置与凭据变更事件，自动串行刷新 `sa-control` 密钥、网关转发路由与在线 Minimal VM 的 `cordis.patch.yml`（空闲时无感重载 `dsh`，单纯轮换密钥零容器配置重写）。
- **镜像模版工坊**：通过受限预设 `dsh-superagent-template-builder`（工具白名单仅暴露 `exec_in_builder` / `update_template_spec` / `todo_write`）+ 折叠终端交互构建自定义 `sa-tpl-*` 镜像。创建构建会话时自动拉取控制面全部可用镜像目录（含 `sa-repo:0`、`sa-repo-docker:0` 及已有 `sa-tpl-*`）注入构建 Agent 系统提示词，支持扫描仓库后通过 `update_template_spec` 推荐切换更合适的底座（如 Docker 底座 `sa-repo-docker:0` 或复用已有模版）与建议出站规则；面板工作台支持先建后删一键切换推荐底座（自动携带原仓库与各轮真实用户指令），固化弹窗自动过滤并预勾选建议规则（支持 `pkg-npm`/`pkg-python`/`pkg-rust`/`pkg-go`/`pkg-apt`/`pkg-docker` 等），固化时经 gVisor 上层 tar 导出注入 overlay2 diff 并强制擦除构建态 Git 凭据配置，引用中的模版/规则删改受 `409` 保护。

---

## 9. 企业级零信任安全边界（Truebot）

| 防护层 | 核心机制 |
| :--- | :--- |
| **内核与文件隔离** | 默认使用 gVisor，普通沙盒使用 `runsc`，Docker 沙盒使用 `runsc-dind`。宿主机挂载白名单为空（`rwRoots: []` / `roRoots: []`）。普通长驻 box 使用独立 Docker 命名卷 `sa-box-home-<name>`，`ephemeral` 容器无持久卷。盒内 Docker 数据存于 `/var/lib/docker` 的 tmpfs。代码同步经宿主机裸仓 `quarantine`、符号链接外逸扫描与 CAS `update-ref`。 |
| **网络默认断网** | 容器连入隔离网桥 `sa-net`（`172.30.0.0/24`），由 `sa-gateway`（mihomo TUN + `sa-dns`）实施默认全拒。`sa-netd` 通过逐 `veth` 的 `nftables bridge`（`SA-BOX-ANTISPOOF`）规则校验源 MAC、IP 和 ARP，防止启用原始套接字的沙盒冒用其他沙盒的网络身份。外网放行由管理员显式配置白名单。 |
| **零密钥入盒** | 模型 API Key 与 `GITHUB_TOKEN` 均留在宿主机/网关侧，沙盒内仅持无害占位符；出站经 `sa-routes` / `sa-inject` 动态代注入真实鉴权头并写入 `inject-audit.jsonl` 审计日志 |
| **控制面分级鉴权** | `sa-control` 通过 `keyscope` 严格区分 `admin` 与 `boxes` scope（`dsh-truebot` 仅持 `boxes` key，仅允许生命周期操作与 `models`/`control`/`github-push` 受限授权，且校验创建者归属；`protect` 名单容器在 API 与工具层均返回 403） |
| **Web 面板防 CSRF** | `/orchestrator/api/*` 与 `/truebot/api/*` 强制校验登录态（`owner`）、同源 `Origin` 及自定义请求头（`x-orchestrator-request: 1` / `x-truebot-request: 1`）；修改/删除 VM 等高危操作经 DSH 原生审批或二次确认 |

---

## 10. Web 前端交互架构

- **Superagent 面板（9 Tab）**：总览（四列全渠道任务纵览看板 + 3 步配置引导）、本地任务、Agent 中心（身份名册 + 团队公约 + 三层自主记忆审阅与回滚）、统一「来源」工作台（配置 + 运行与诊断 + GitHub Webhook）、触发与线程、评估决策、执行工单、VM 只读摘要、系统设置（评估 / 执行 / 公网隧道 / 部署）。
- **VM 管理控制台（`dsh-truebot`，8 栏）**：VM 列表（含临时 VM 筛选、启停/授权/Skills/版本升级、xterm PTY 终端、内置 noVNC 桌面、Cloudflare 网页预览与单机网络日志）、镜像模版工坊、Repo 级环境变量（含高危外泄防护）、LLM 网关（DSH 模型目录同步 + Repo Key 白名单）、网络规则、只写密钥、端口占用与全局网络日志。
- **体验基线**：遵循 Linear / Trello 一层极简原则（一层只呈标题与弱色状态角标，详情与表单下沉二层弹窗）、`scrollbar-gutter: stable` 零布局跳动（`0.00px` 位移）、核心操作 ≤ 3 级点击触达。详细功能说明见 [docs/FEATURES.md](FEATURES.md)。
