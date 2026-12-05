# Superagent 与 Truebot 部署

1. **免克隆 GHCR 快速部署（推荐）** → 下载生产 Compose 并启动。
2. **从源码构建（开发者）** → 克隆两个仓库、本地构建。
3. **接入已有 DSH 面板** → 用 `dsh plugin add` 安装插件。

## 方式一：免克隆快速部署

免克隆部署使用 4 个预构建 GHCR 镜像：`truebot-gateway`、`truebot-control`、`ds-superbox-hub`、`ds-superbox-sandbox`。Compose 启动时以 `ds-superbox-sandbox` 为底座，从 `docker:28-dind` 复制 Docker 组件并在本地组装 `sa-repo-docker:0`。此过程无需克隆仓库、编译源码、运行 `apt` 或另行下载约 1.3 GB 的 Docker 沙盒镜像。

| 项目 | 要求 |
| --- | --- |
| 预构建镜像起步规格 | 4 GiB 内存、2 vCPU、15 GiB 磁盘 |
| 源码构建起步规格 | 8 GiB 内存、4 vCPU、25 GiB 磁盘 |
| Docker | Linux 系统级 Docker Engine、Compose v2.24+、`/dev/net/tun` |
| 默认端口 | `3095` Hub、`3200` 回环控制面、`3428` 网桥认领、`3100–3199` 回环转发 |
| 保留网段 | `172.30.0.0/24`、`172.31.0.0/24`，避开局域网和其他 Docker 网络 |

gVisor 用用户态内核在 Agent 沙盒与 Linux 宿主机之间增加一层隔离。见 [README.md](../README.md) 和 [ARCHITECTURE.md](ARCHITECTURE.md)。

### Linux 三步启动（amd64 / arm64）

1. 安装 Docker Engine 与 Compose，并确保当前用户可以运行 Docker。安装 `curl` 和 `zstd` 后注册 gVisor。可信内网体验可跳过 gVisor，在部署目录 `.env` 中设置 `TRUEBOT_RUNTIME=runc`。 [Docker 安装手册](https://docs.docker.com/engine/install/)

   ```sh
   curl -fsSL https://raw.githubusercontent.com/nishuzumi/ds-superbox/main/deploy/install-gvisor.sh | sudo sh
   ```

2. 在部署目录下载 Compose 并启动：

   ```sh
   curl -fsSLO https://raw.githubusercontent.com/nishuzumi/ds-superbox/main/deploy/docker-compose.release.yml
   docker compose -f docker-compose.release.yml up -d
   ```

   固定版本时在 `.env` 中分别设置 `DS_SUPERBOX_TAG=v0.2.0` 和 `TRUEBOT_TAG=v0.1.0`，按两个仓库实际发布的兼容版本替换。
   所选 `DS_SUPERBOX_TAG` 的沙盒镜像需包含 Docker 初始化脚本，供本地组装使用。

3. 读取登录链接。远程访问时先在浏览器所在机器建立 SSH 隧道，再打开原链接。链接含凭据，Hub 重启后重新读取。

   ```sh
   sudo cat /var/lib/superagent/login-url.txt
   ssh -N -L 3095:127.0.0.1:3095 user@server
   ```

登录后打开 DSH「设置 → 模型」配置默认模型和 API Key，再用「配置引导」准备 VM 和工作来源。见 [功能与使用文档](FEATURES.md)。

### macOS（Apple Silicon / Intel）

- Docker 选择原生 `linux/arm64`（Apple Silicon）或 `linux/amd64`（Intel）镜像。
- Docker Desktop 4.34+ 开启 **Enable host networking**，也可使用 OrbStack。完整栈仍要求 Docker 的 Linux 环境支持 TUN、网桥防火墙和 netns 挂载传播。
- macOS 宿主机无原生 `runsc`。本地体验可设 `TRUEBOT_RUNTIME=runc`，并为两个数据目录配置 Docker 可共享的绝对路径。
- 生产隔离使用 Linux 宿主机或 Linux VM，在其中安装 gVisor 并按 Linux 步骤部署。

### 升级与发版

更新 `.env` 中的版本后拉取并重建服务，先备份状态。升级网关镜像或挂载的二进制时，在维护窗口停止 Hub、API 和控制面并移除 `sa-gateway` 容器，由控制面重新创建。期间 VM 出站会中断。

```sh
docker compose -f docker-compose.release.yml pull && docker compose -f docker-compose.release.yml up -d
```

维护者发布稳定版本时运行 `git tag vX.Y.Z && git push origin vX.Y.Z`。工作流同时更新 `latest`，Truebot 镜像由其仓库独立发布。4 个 GHCR 包均已公开，可匿名拉取，无需 `docker login`。

### 版本兼容矩阵

| ds-superbox（npm / `ds-superbox-*` 镜像） | truebot 插件（npm） | `truebot-control` / `truebot-gateway` 镜像 | DSH |
| --- | --- | --- | --- |
| `v0.2.x` | `0.2.0` | `v0.1.0` | `^0.2.1-alpha.2`（实测 `0.2.1-rc.5`） |

`DS_SUPERBOX_TAG` 与 `TRUEBOT_TAG` 按同一行组合固定；未列出的组合未经验证。

## 方式二：从源码构建

在安装好 Docker 和 gVisor 的 Linux 主机上，从同一父目录克隆两个仓库。需要定制时将 `.env.example` 复制为 `.env`。

```sh
git clone https://github.com/nishuzumi/ds-superbox.git ds-superbox
git clone https://github.com/nishuzumi/truebot.git truebot
cd ds-superbox
docker compose up -d --build
```

构建包含标准沙盒 `sa-repo:0` 和内置 Docker 沙盒 `sa-repo-docker:0`。启动后按方式一读取登录链接。

### 仅安装 Truebot

在 `truebot` 仓库运行 `docker compose up -d --build`。从 `ds-superbox` 根目录运行 `docker build -f deploy/Dockerfile.sandbox -t sa-repo:0 .` 准备沙盒镜像。控制面为 `127.0.0.1:3200`，主令牌默认在 `/var/lib/truebot/token`。

## 方式三：接入已有 DSH 面板（`dsh plugin add`）

无需克隆仓库。前提：

- 已安装 DSH 且版本满足 `^0.2.1-alpha.2`（推荐 `0.2.1-rc.5`）：用 `dsh --version` 检查，缺失时 `npm install -g @deepseek-ai/dsh@0.2.1-rc.5`。
- Node.js 22.19+ 或 24+，以及 `pnpm`。
- `--profile web` 写入浏览器版 profile（默认），`--profile desktop` 写入桌面版 profile；桌面版请先退出应用。以运行 DSH 的普通用户执行（勿用 `sudo`）。

```sh
# 本机工作台
curl -fsSL https://raw.githubusercontent.com/nishuzumi/ds-superbox/main/deploy/install-dsh-plugin.sh | sh

# 同时接入 Truebot VM（先按上方「仅安装 Truebot」起好服务并安全复制主令牌副本）
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 0700 "${DSH_HOME:-$HOME/.dsh}/superagent/secrets"
sudo install -o "$(id -un)" -g "$(id -gn)" -m 0600 /var/lib/truebot/token "${DSH_HOME:-$HOME/.dsh}/superagent/secrets/truebot-admin.key"
curl -fsSL https://raw.githubusercontent.com/nishuzumi/ds-superbox/main/deploy/install-dsh-plugin.sh | sh -s -- --with-truebot
```

可用 `--truebot-url` 与 `--data-dir` 指向其他位置；脚本会自动签发 `dsh-truebot` 密钥并写入 `vm-host.json` 与 `cordis.patch.yml`，完成后重启 DSH 即可生效。

只安装插件也可以直接用 DSH 原生命令（首次启动前在 profile 的 `cordis.patch.yml` 中为 `dsh-superagent` 设置可写的绝对路径 `stateDir`）：

```sh
dsh plugin --profile web add ds-superbox
dsh plugin --profile web add truebot
```

- `--profile desktop` 接入桌面版；`--version 0.2.0` 固定版本，`--version next` 安装预发布。
- 维护者推送 `v*` tag 后，`publish-npm.yml` 通过 npm Trusted Publishing（GitHub OIDC，无长期 token）构建并发布两个包并附带 Provenance（正式版 `latest`，预发布 `next`；可手动用 `dry_run` 演练、`verbose` 排障）。

## 配置变量

| 变量 | 默认值与用途 |
| --- | --- |
| `GHCR_OWNER` | `nishuzumi`，GHCR 镜像所属账号 |
| `DS_SUPERBOX_TAG` / `TRUEBOT_TAG` | `latest` / `latest`，分别固定两套镜像版本 |
| `DOCKER_DIND_IMAGE` | `docker:28-dind`，本地组装 Docker 沙盒时使用的组件镜像 |
| `TRUEBOT_DATA_DIR` / `HUB_DATA_DIR` | `/var/lib/truebot` / `/var/lib/superagent`，宿主机和容器使用相同绝对路径 |
| `TRUEBOT_RUNTIME` / `TRUEBOT_DIND_RUNTIME` | `runsc` / 空，普通沙盒和内置 Docker 沙盒的 runtime。普通 runtime 为 `runsc` 时 Docker 沙盒默认使用 `runsc-dind` |
| `HUB_HOST` / `HUB_PORT` | `127.0.0.1` / `3095`，局域网访问时使用具体网卡 IP 并加入可信 Host |
| `TRUSTED_HOSTS` | 空，额外可信 Host，逗号或空白分隔 |
| `TRUEBOT_REPO_DIR` | `../truebot`，仅用于源码构建 |

源码构建的版本与镜像源变量见 [.env.example](../.env.example)。模型和 Key 在 DSH「设置 → 模型」中配置。

## 离线迁移

在相同 CPU 架构的联网机器上使用目标部署的 `.env`，拉取 4 个 GHCR 镜像并组装 `sa-repo-docker:0`。导出的归档包含这 5 个运行镜像。

```sh
docker compose -f docker-compose.release.yml pull
docker compose -f docker-compose.release.yml build sa-repo-docker-image
docker compose -f docker-compose.release.yml config --images | sort -u | xargs docker image save -o superbox-images.tar
```

迁移既有实例前暂停工单并停止写入。备份两个数据目录、长驻 VM 的 `sa-box-home-*` 卷、自定义 `sa-tpl-*` 镜像和 `.env`。归档包含凭据，需加密并保留 UID/GID 与权限。目标机恢复同路径和卷后重建或注册长驻 VM，核对仓库绑定与端口。复制生产 Compose、`.env` 与镜像归档后执行以下命令。

```sh
docker image load -i superbox-images.tar
docker compose -f docker-compose.release.yml up -d --pull never --no-build
```

## 常见问题

| 现象 | 检查 |
| --- | --- |
| 镜像拉取失败 | 镜像为公开匿名拉取：检查网络/代理、`GHCR_OWNER` 和两个镜像 tag 是否存在。 |
| `unknown or invalid runtime name: runsc` | 用 `docker info --format '{{json .Runtimes}}'` 检查 runtime。既有实例还需核对持久化策略中的 runtime。 |
| `gateway.ready: false` | 查看控制面与 `docker logs sa-gateway`，检查 TUN、网段冲突和宿主机防火墙权限。 |
| Hub 无链接或拒绝 Host | 查看 Hub 日志，检查监听地址、端口与 `TRUSTED_HOSTS`，重启后读取最新链接。 |
| 签发 `dsh-truebot` 密钥返回 HTTP 409 | 优先从备份恢复 Hub 的 `secrets/dsh-truebot.key`。 |

```sh
docker compose -f docker-compose.release.yml config --quiet
docker compose -f docker-compose.release.yml ps -a
docker compose -f docker-compose.release.yml logs --tail=100 sa-control sa-api superagent-hub
```
