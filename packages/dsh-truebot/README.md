# truebot

[![npm](https://img.shields.io/npm/v/truebot)](https://www.npmjs.com/package/truebot) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/nishuzumi/ds-superbox/blob/main/LICENSE)

**VM management console and approval-gated agent tools for [DeepSeek Harness](https://www.deepseek.com/en/harness/) (DSH).** Create, inspect and control gVisor sandbox VMs, network rules, secrets, ports, an LLM gateway and live PTY / noVNC sessions from the DSH sidebar.

> **Which truebot?** This npm package `truebot` is the DSH **panel and tool plugin**. The gVisor sandbox control plane (`sa-control`) and zero-trust egress gateway it talks to live in [nishuzumi/truebot](https://github.com/nishuzumi/truebot) (images `truebot-control` / `truebot-gateway`).
>
> 中文：DSH 的「VM 管理」面板插件；底层沙盒控制面见 [nishuzumi/truebot](https://github.com/nishuzumi/truebot)。

## Install

Requires DSH `^0.2.1-alpha.2` (tested on `0.2.1-rc.5`) and a running `sa-control` on `http://127.0.0.1:3200` ([install it](https://github.com/nishuzumi/ds-superbox/blob/main/docs/DEPLOYMENT.md#仅安装-truebot)).

```sh
dsh plugin --profile web add truebot
```

The installer issues a scoped key and writes the configuration for you (put an admin token copy at `$DSH_HOME/superagent/secrets/truebot-admin.key` first, see [deployment](https://github.com/nishuzumi/ds-superbox/blob/main/docs/DEPLOYMENT.md#方式三接入已有-dsh-面板dsh-plugin-add)):

```sh
curl -fsSL https://raw.githubusercontent.com/nishuzumi/ds-superbox/main/deploy/install-dsh-plugin.sh | sh -s -- --with-truebot
```

Manual configuration goes in the profile's `cordis.patch.yml` under the row id `dsh-truebot`:

```yaml
- id: dsh-truebot
  config:
    url: http://127.0.0.1:3200
    keyFile: /path/to/dsh-truebot.key        # 0600, boxes-scope key for agent tools
    panelKeyFile: /path/to/truebot-admin.key # 0600, admin key for the owner-only web console
    grants: [models, control, github-push]
    protect: []                              # containers listed read-only
```

Restart DSH and open **VM 管理** in the sidebar. Pair it with [`ds-superbox`](https://www.npmjs.com/package/ds-superbox) to run each Ticket in a sandbox VM.

## Features (中文)


- **左侧栏「VM 管理」八栏控制台**：
  - **VM 列表**：查看全部沙盒（含共享长驻 VM 与每工单临时 `eph-*` 筛选）、状态、镜像、出网授权、内存、Skills 管理、版本更新、启停/删除、**WebSocket xterm PTY 实时终端**与独立的单机 **「网络日志」** 页签。
  - **内置「桌面」（noVNC `1.5.0`）**：检测到盒内 VNC 监听（或从「网络与端口」点「打开桌面」）后出现；默认观战（`viewOnly=1`，网关丢弃输入帧），「接管控制」以 `viewOnly=0` 重连；支持自适应 / 1:1 缩放、剪贴板双向同步、全屏与重连。
  - **「网页预览」（Cloudflare Quick Tunnel）**：VM 详情「网络与端口」列出盒内监听端口，一键生成长期公网 HTTPS 预览（每次点「打开」签发 60 秒一次性链接，可复制关闭前长期有效且带防爬虫确认页的访客链接）；全局活跃上限由「端口占用」页集中管理。
  - **镜像模版**：内置 `sa-repo:0` 与预装 Docker 28 / Buildx / Compose 的 `sa-repo-docker:0`（`runsc-dind`）；通过嵌入式 DSH 原生会话（`dsh-superagent-template-builder`）与折叠终端交互式构建自定义 gVisor 镜像模版（`sa-tpl-*`），构建时自动注入宿主机全部可用镜像目录以支持智能推荐底座、工作台一键切换重建及固化弹窗自动预勾选建议出站规则（如 `pkg-docker`），持久化 `Dockerfile` 与默认出站网络规则（引用中模版受 `409` 删除保护）。
  - **环境变量 / LLM 网关**：Vercel 风格 Repo 级环境变量（自动同步至绑定 VM，支持高危标记只写遮蔽与出站/Git 推送/Hub 外发防护）；单屏 LLM 网关实时展示 DSH 已配置模型、管理自定义上游并签发/编辑带模型白名单的 Repo 级 API Key。
  - **网络规则 / 密钥 / 端口占用 / 网络日志**：可视化管理内置 `pkg-*` 可选包源组与自定义域名/路由规则、只写密钥录入、宿主机端口认领表，以及支持时间分片筛选、顶级域名表内原地展开与右侧抽屉明细下钻的全局网络日志。
- **Agent 审批工具**：
  - 只读：`truebot_list`、`truebot_status`、`truebot_logs`
  - 变更（经 DSH 原生 `approval` 人工逐次放行）：`truebot_create`、`truebot_start`、`truebot_stop`、`truebot_delete`、`truebot_set_allow`、`truebot_autostart`
- **`truebot` 内部服务**：向同实例的 `dsh-superagent` 暴露受限 `boxes` scope 客户端，用于新建/启停/回收 Minimal ACP VM 与查询端口认领。

`GET /truebot/api/egress` 向 `sa-control` 转发 `filter`、`box`、`action`、`kind`、`q`、`target`、`from`、`to`、`windowFrom`、`windowTo`、`slices` 和 `limit`。`limit` 默认 200，范围为 1 至 500。

网页预览路由包括 `GET boxes/:name/ports`、`GET previews`、`GET|POST boxes/:name/previews`（`{ port }`，60 s 超时）、`POST previews/:id/links` 和 `DELETE previews/:id`。签发访客链接时，省略 `ttlSeconds` 或传 `null` 可在预览存活期间兑换，指定有效期则传 60–604800 秒。`confirm` 和 `reusable` 可选。受保护 VM 的端口、预览、链接与停止一律返回 `403`。`/truebot/ws?kind=vnc&box=&port=5900&viewOnly=1|0` 桥接到 `/v1/boxes/:name/vnc`，并透传 `Sec-WebSocket-Protocol`（noVNC 的 `binary`）。`kind` 缺省为 `terminal`，其他值返回 `400`。

仓库环境变量（`repo-envs`）、VM 仓库绑定（`boxes/:name/repo`）和 LLM 网关（`llm-gateway`）通过 `/truebot/api/` 访问，控制面需配置有 admin 权限的 `panelKeyFile`。受保护 VM 的仓库绑定变更返回 `403`。网关自动合并 DSH 模型目录，支持上游管理及 Repo 级密钥签发、模型白名单编辑与吊销；签发响应中的明文密钥只返回一次。

## 安全边界

- **最小权限 Key**：使用 `truebot` 颁发的 `boxes` scope API key（`keyFile` 权限 `0600`，仅放请求头，绝不进入工具输出、页面、日志或模型上下文），仅允许盒生命周期操作与 `models` / `control` / `github-push` 受限授权，且遵循创建者归属校验；不持有读写密钥、改全局规则或容器内 exec 权限。
- **面板鉴权与防 CSRF**：`/truebot/api/*` 强制登录态（`owner`）、同源校验与 `x-truebot-request: 1` 请求头；未登录返回 `401`，跨站或缺头返回 `403`。
- **保护容器与脱敏**：`protect` 列表内的容器仅允许只读展示，API 与工具写操作一律返回 `403`；终端与日志中的 `?token=` 自动脱敏为 `<hidden>`。

## Development (Monorepo)

```sh
pnpm run typecheck && pnpm run test && pnpm run build
```

The client reuses controls and styles from `../dsh-superagent/src/client`, so this package must sit next to `dsh-superagent` under `packages/` in [ds-superbox](https://github.com/nishuzumi/ds-superbox). See [CONTRIBUTING.md](https://github.com/nishuzumi/ds-superbox/blob/main/CONTRIBUTING.md).

## License

[MIT](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-truebot/LICENSE)
