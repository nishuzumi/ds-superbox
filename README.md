# ds-superbox — Superagent & VM Console (`0.1.1`)

**中文** | [English](README.en.md)

[![npm ds-superbox](https://img.shields.io/npm/v/ds-superbox?label=ds-superbox)](https://www.npmjs.com/package/ds-superbox) [![npm truebot](https://img.shields.io/npm/v/truebot?label=truebot)](https://www.npmjs.com/package/truebot) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE) [![Release](https://img.shields.io/github/v/release/nishuzumi/ds-superbox)](https://github.com/nishuzumi/ds-superbox/releases) [![GHCR](https://img.shields.io/badge/ghcr.io-ds--superbox--hub-2496ED?logo=docker&logoColor=white)](https://github.com/nishuzumi/ds-superbox/pkgs/container/ds-superbox-hub)

`ds-superbox` 是 **Superagent 组织编排层** 与 **Truebot VM 管理控制台** 的 Monorepo，面向 DeepSeek Harness（`0.2.1-rc.5`）提供两个协作插件包，配合底层沙盒仓库 [`truebot`](https://github.com/nishuzumi/truebot) 构成零信任、可自治的多 Agent 工作台。

## Quickstart

```sh
# 方式一：GHCR 公开镜像一键全栈（Linux，需 Docker + gVisor，见安装部署指南）
curl -fsSLO https://raw.githubusercontent.com/nishuzumi/ds-superbox/main/deploy/docker-compose.release.yml && docker compose -f docker-compose.release.yml up -d
# 方式三：已有 DSH 一条命令装插件
dsh plugin --profile web add ds-superbox
```

完整步骤（gVisor 安装、登录链接、`stateDir` 配置）见 [安装部署指南](docs/DEPLOYMENT.md)。

## 界面预览


> 所有截图均在 `2560×1440`（2K）视窗下实拍，点击任意图片可查看 2K 原图。

### Superagent 组织编排与全渠道工单中心

![Superagent 任务纵览看板](docs/images/superagent-kanban.png)

| 全渠道来源工作台（GitHub 多仓 · Cloudflare Webhook） | Agent 中心与三层自主演进记忆 |
| :---: | :---: |
| ![Superagent 全渠道来源配置](docs/images/superagent-sources.png) | ![Superagent Agent 中心与经验记忆](docs/images/superagent-agents.png) |

### Truebot VM 管理与零信任网关控制台

![Truebot VM 管理控制台](docs/images/truebot-vms.png)

| 零信任 LLM 网关与 Repo 级 API Key | 全局出站网络与拦截审计日志 |
| :---: | :---: |
| ![Truebot LLM 网关](docs/images/truebot-llm-gateway.png) | ![Truebot 网络日志审计](docs/images/truebot-netlogs.png) |

## 两个仓库与 4 个镜像

| 组件 | 来源 | 作用 |
| :--- | :--- | :--- |
| npm `ds-superbox` | 本仓 `packages/dsh-superagent` | DSH 插件：全渠道接入、工单引擎、Agent Team、自主记忆 |
| npm `truebot` | 本仓 `packages/dsh-truebot` | DSH 插件：「VM 管理」面板与 `truebot_*` 审批工具（只是面板，不含沙盒本身） |
| `ghcr.io/nishuzumi/ds-superbox-hub` | 本仓 `deploy/Dockerfile.hub` | 预装 DSH + 两个插件的 Hub，默认 `3095` |
| `ghcr.io/nishuzumi/ds-superbox-sandbox` | 本仓 `deploy/Dockerfile.sandbox` | VM 底座 `sa-repo:0`（Compose 再本地组装 `sa-repo-docker:0`） |
| `ghcr.io/nishuzumi/truebot-control` | [nishuzumi/truebot](https://github.com/nishuzumi/truebot) | 沙盒控制面 `sa-control`（`127.0.0.1:3200`）与 `sa-api` |
| `ghcr.io/nishuzumi/truebot-gateway` | [nishuzumi/truebot](https://github.com/nishuzumi/truebot) | 零信任出站网关：TUN、白名单、HTTPS 密钥注入 |

- **只装 `ds-superbox`**：Worker 在 DSH 宿主机的本地会话与目录里执行，适合个人试用或可信环境。
- **再配 `truebot`**：需要每工单隔离的 gVisor VM、出站白名单和“Agent 拿不到密钥”时，先起 `truebot-control` + `truebot-gateway`，再装 `truebot` 插件。

```mermaid
flowchart LR
  S[GitHub / Feishu / Telegram / 本地任务] --> H[ds-superbox Hub<br/>总负责人 · 工单 · Agent Team]
  H -->|truebot 插件 · boxes scope key| C[truebot-control<br/>sa-control :3200]
  C --> V[gVisor 沙盒 VM<br/>ds-superbox-sandbox]
  V -->|全部出站| W[truebot-gateway<br/>白名单 + 密钥注入]
  W --> I[GitHub / LLM / 包源]
```

## 文档导航


| 文档 | 内容 |
| :--- | :--- |
| **[安装部署指南](docs/DEPLOYMENT.md)** | Docker Compose 一键全栈部署、接入已有 DSH 面板（`dsh plugin add`）、gVisor（`runsc` / `runsc-dind`）安装、配置变量、离线迁移与排障 |
| **[功能与使用文档](docs/FEATURES.md)** | Superagent（9 Tab）与 VM 管理控制台（8 Tab）全部功能介绍、安全防护机制与常见场景快速上手 |
| **[全栈系统架构](docs/ARCHITECTURE.md)** | 端到端数据流图、域模型不变量、Agent Team 协议与零信任安全边界 |
| **[Superagent 设计与开发（000–008）](packages/dsh-superagent/README.md)** | 哲学原则、领域模型、授权、执行引擎、模块索引（[007](packages/dsh-superagent/docs/007-architecture.md)）与扩展配方（[008](packages/dsh-superagent/docs/008-cookbook.md)） |
| **[dsh-truebot 插件说明](packages/dsh-truebot/README.md)** | VM 管理面板接口、安全边界与 `cordis.patch.yml` 配置参考 |

## 仓库结构

| 路径 | npm 包 | 版本 | 职责 |
| :--- | :--- | :--- | :--- |
| [`packages/dsh-superagent`](packages/dsh-superagent) | `ds-superbox` | `0.1.1` | Hub 组织编排插件（详见 [功能与使用文档](docs/FEATURES.md)） |
| [`packages/dsh-truebot`](packages/dsh-truebot) | `truebot` | `0.1.1` | 「VM 管理」8 栏控制台、PTY / noVNC 桌面与 `truebot_*` 审批工具 |
| [`deploy/`](deploy) | — | — | Hub 与沙盒基础镜像 `Dockerfile`、一键装 gVisor 脚本与免克隆生产 Compose |

## 为什么选择 gVisor（`runsc`）沙盒


- **防容器逃逸**：通过用户态内核拦截系统调用，叠加默认断网、零密钥网关注入与零宿主机挂载，防止不可信代码或提示词注入触及宿主机。
- **内置安全 Docker 沙盒**：默认自带 `sa-repo-docker:0`（预装 Docker 28 / Buildx / Compose，运行于独立 `runsc-dind`），配合宿主机 `nftables bridge`（`SA-BOX-ANTISPOOF`）逐端口源 MAC/IP/ARP 防伪造与按需 `pkg-docker` 授权，在隔离沙盒内安全运行 `docker build` 与 `docker compose`。
- **独立虚拟桌面与安全预览**：可通过「镜像模版工坊」预装轻量桌面 / Chromium / noVNC，让 Agent 在隔离桌面执行 GUI 自动化，并经内置观战/接管界面或 Cloudflare 预览隧道查看结果。
- **轻量且免嵌套虚拟化**：普通 Linux 云主机即可直接运行，支持每工单按需创建与销毁。

## 开发与校验

```sh
pnpm -C packages/dsh-superagent run check
pnpm -C packages/dsh-truebot run check
```

本仓库不保存任何明文凭据：运行期密钥全部通过 DSH 凭据中心（`0600`）或宿主机受控文件读取，沙盒内零密钥落盘。

## 社区

[安全策略](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [更新日志](CHANGELOG.md) · [MIT License](LICENSE)
