# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| `ds-superbox` / `truebot` npm `0.1.x`, GHCR images `v0.1.x` | Yes |
| Older pre-release builds | No |

Security fixes land on `main` and ship in the next `0.1.x` release.

## Reporting a vulnerability

Do **not** open a public issue. Report privately through GitHub Private Vulnerability Reporting:

- This repository (plugins, Hub and sandbox images): <https://github.com/nishuzumi/ds-superbox/security/advisories/new>
- Sandbox control plane and gateway (`truebot-control`, `truebot-gateway`, `sa-netd`, `sa-inject`): <https://github.com/nishuzumi/truebot/security/advisories/new>

Include the affected component and version, reproduction steps and impact. We aim to acknowledge within 7 days. Never include real API keys or tokens in a report.

## Security boundary

What the stack is designed to guarantee, and therefore what counts as a vulnerability:

- **Sandbox isolation.** Agent workers run in gVisor (`runsc`, or `runsc-dind` for the Docker sandbox) containers with no host mounts. An escape to the host, to another VM, or to the control plane is in scope.
- **Egress control.** All VM traffic goes through `truebot-gateway` (TUN mode). Reaching a destination outside the VM's allowlist, or spoofing another VM's MAC/IP, is in scope.
- **Key injection.** The gateway injects API keys into outbound HTTPS; the agent never sees them. Any way for code inside a VM to read an injected key, a write-only secret, or the control-plane token is in scope.
- **Panel access.** `/truebot/api/*` and the Superagent panel require the DSH owner session, same-origin requests and the `x-truebot-request` header. Protected containers are read-only. Bypassing these is in scope.

Out of scope: running with `TRUEBOT_RUNTIME=runc` (documented as trusted-network only), DSH presets running as the operator's OS user on the host when the `truebot` plugin is not used (see `packages/dsh-superagent/docs/006-deployment.md`), and issues in DeepSeek Harness itself.
