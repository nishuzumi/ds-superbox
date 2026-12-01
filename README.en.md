# ds-superbox — Superagent & VM Console (`0.1.0`)

[中文](README.md) | **English**

[![npm ds-superbox](https://img.shields.io/npm/v/ds-superbox?label=ds-superbox)](https://www.npmjs.com/package/ds-superbox) [![npm truebot](https://img.shields.io/npm/v/truebot?label=truebot)](https://www.npmjs.com/package/truebot) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE) [![Release](https://img.shields.io/github/v/release/nishuzumi/ds-superbox)](https://github.com/nishuzumi/ds-superbox/releases) [![GHCR](https://img.shields.io/badge/ghcr.io-ds--superbox--hub-2496ED?logo=docker&logoColor=white)](https://github.com/nishuzumi/ds-superbox/pkgs/container/ds-superbox-hub)

`ds-superbox` is the monorepo of two cooperating plugins for DeepSeek Harness (DSH, `0.2.1-rc.5`): **Superagent**, a self-driving agent team that turns requests from GitHub, Feishu, Telegram or local tasks into Tickets and delivers results where they came from; and **truebot**, a VM console that runs that work in gVisor sandboxes. Together with the sandbox repository [`truebot`](https://github.com/nishuzumi/truebot) they form a zero-trust, autonomous multi-agent workbench that takes as little human attention as possible.

## Quickstart

```sh
# Option 1: full stack from public GHCR images (Linux with Docker + gVisor, see the deployment guide)
curl -fsSLO https://raw.githubusercontent.com/nishuzumi/ds-superbox/main/deploy/docker-compose.release.yml && docker compose -f docker-compose.release.yml up -d
# Option 3: add the plugin to an existing DSH
dsh plugin --profile web add ds-superbox
```

The [deployment guide](docs/DEPLOYMENT.md) (Chinese) covers gVisor, the login link and `stateDir`. Package pages: [ds-superbox](packages/dsh-superagent/README.md), [truebot](packages/dsh-truebot/README.md).

## Screenshots

All shots taken at 2560×1440.

![Superagent ticket board](docs/images/superagent-kanban.png)

| Sources (multi-repo GitHub, Cloudflare webhook) | Agent center and layered memory |
| :---: | :---: |
| ![Sources](docs/images/superagent-sources.png) | ![Agents](docs/images/superagent-agents.png) |

![Truebot VM console](docs/images/truebot-vms.png)

| Zero-trust LLM gateway and repo API keys | Egress log and block audit |
| :---: | :---: |
| ![LLM gateway](docs/images/truebot-llm-gateway.png) | ![Network log](docs/images/truebot-netlogs.png) |

## Two repositories, four images

| Component | Source | Role |
| :--- | :--- | :--- |
| npm `ds-superbox` | `packages/dsh-superagent` | DSH plugin: sources, ticket engine, Agent Team, memory |
| npm `truebot` | `packages/dsh-truebot` | DSH plugin: VM console and approval-gated `truebot_*` tools (panel only, not the sandbox) |
| `ghcr.io/nishuzumi/ds-superbox-hub` | `deploy/Dockerfile.hub` | Hub with DSH and both plugins, port `3095` |
| `ghcr.io/nishuzumi/ds-superbox-sandbox` | `deploy/Dockerfile.sandbox` | VM base `sa-repo:0` (Compose assembles `sa-repo-docker:0` locally) |
| `ghcr.io/nishuzumi/truebot-control` | [nishuzumi/truebot](https://github.com/nishuzumi/truebot) | Sandbox control plane `sa-control` (`127.0.0.1:3200`) and `sa-api` |
| `ghcr.io/nishuzumi/truebot-gateway` | [nishuzumi/truebot](https://github.com/nishuzumi/truebot) | Zero-trust egress gateway: TUN, allowlist, HTTPS key injection |

- **`ds-superbox` alone**: workers run in local DSH Sessions and directories on the host. Good for trying it out or trusted machines.
- **Add `truebot`** when you need per-ticket gVisor VMs, an egress allowlist and keys the agent never sees: start `truebot-control` + `truebot-gateway`, then add the `truebot` plugin.

```mermaid
flowchart LR
  S[GitHub / Feishu / Telegram / local tasks] --> H[ds-superbox Hub<br/>manager · tickets · Agent Team]
  H -->|truebot plugin · boxes scope key| C[truebot-control<br/>sa-control :3200]
  C --> V[gVisor sandbox VM<br/>ds-superbox-sandbox]
  V -->|all egress| W[truebot-gateway<br/>allowlist + key injection]
  W --> I[GitHub / LLM / package mirrors]
```

## Why gVisor (`runsc`)

- **Escape resistance**: a user-space kernel intercepts syscalls; with default-deny egress, gateway-injected keys and no host mounts, untrusted code or prompt injection cannot reach the host.
- **Safe Docker inside**: the built-in `sa-repo-docker:0` (Docker 28, Buildx, Compose on `runsc-dind`) plus per-port MAC/IP/ARP anti-spoofing lets agents run `docker build` and `docker compose` in isolation.
- **Desktops and previews**: templates can add a desktop, Chromium and noVNC for GUI automation, watched or taken over from the console or shared via Cloudflare preview tunnels.
- **No nested virtualization**: runs on ordinary Linux cloud hosts, one VM per ticket on demand.

## Documentation

- [Deployment](docs/DEPLOYMENT.md), [Features](docs/FEATURES.md), [Architecture](docs/ARCHITECTURE.md) (Chinese)
- [Superagent design docs 000–008](packages/dsh-superagent/README.md#documentation) (English)

## Development

```sh
pnpm -C packages/dsh-superagent run check
pnpm -C packages/dsh-truebot run check
```

No plaintext credentials live in this repository; runtime keys come from the DSH credential store (`0600`) or controlled host files.

## Community

[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
