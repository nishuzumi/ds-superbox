# Changelog

All notable changes to `ds-superbox` (npm `ds-superbox`, `truebot`; GHCR `ds-superbox-hub`, `ds-superbox-sandbox`) are recorded here. Versions follow [SemVer](https://semver.org/).

## [0.2.0] - 2026-12-06

### Added

- **X source & public-feedback triage**:
  - Opt-in X source powered by `twitter-cli` with isolated per-process credentials, draft review panel (in-place editing and bulk approve/reject), and automatic replies.
  - Per-capability read provider routing (`cookie` or `newsliquid`) across mentions, keyword search, and thread context (including conversation-root fallback for deep chains), with multi-handle mention monitoring, optional per-handle repository routing, and a 30-entry redacted request & polling diagnostic log.
  - Per-account weighted character limits (`280` standard / `4,000` X Premium) injected dynamically into active session prompts and enforced synchronously before outbox enqueue, plus untrusted public-feedback triage defaults.
- **Owner notifications & ticket trace**:
  - Proactive owner intervention notifications (Bark push and optional Bearer-authenticated Webhook) with cooldown, hourly rate caps, overnight quiet hours, and credential isolation.
  - Read-only ticket timeline and token-usage/context-window panel in ticket details.
- **GitHub release notices**: notify a ticket's original channel when GitHub publishes a release containing its merged pull request.
- **VM sync & template builder enhancements**:
  - Direct GitHub shallow fetch, streaming chunked bundle fallback, blobless incremental branch sync, and two-stage VM repository binding after scoped box creation.
  - Configurable `memoryMB` / `cpus` quotas for template builders, runtime domain rule recommendations with reuse/one-click creation, and direct per-ticket repository VM policy updates.
- **CI & release automation**: automatic GitHub Release workflow on `v*` tags, New-User E2E Smoke workflow, SHA-pinned Actions, pnpm caching, and weekly Dependabot updates.

### Changed

- Unified X search pacing (`pollSeconds`, default 60s), pushed trigger time/follow-up filters to SQL, and surfaced latest Eval decisions on recent source activity.
- Eliminated O(N) disk/settings scans and O(N²) repository scans in `GET tasks/overview` and `GET agents` (reducing overview latency from seconds to ~10ms).

### Fixed

- Hardened X credential verification, draft concurrency/bulk-selection locking, NewsLiquid retries, and modal zero-layout-shift stability.
- Fixed HTTP LAN fallback rule-ID generation when `crypto.randomUUID` is unavailable, and fixed built-in `skill/x` composition in `composeSkill`.

## [0.1.1] - 2026-12-01

### Changed

- npm pages for `ds-superbox` and `truebot` rewritten in English with install commands, configuration and absolute documentation links.
- Root README gains an English version, badges, Quickstart and a repository/image map; deployment guide drops private-registry steps and adds a version compatibility matrix.
- `publish-npm.yml` publishes only through npm Trusted Publishing (OIDC) with provenance; `NPM_TOKEN` support removed, `verbose` input added.
- Package metadata: author, `bugs`, per-package `homepage` and keywords; copyright holder is now `nishuzumi`.

### Added

- CI workflow for pull requests and `main`: typecheck, tests, build, pack preview, shell and YAML checks.
- `SECURITY.md`, `CONTRIBUTING.md`, issue and pull request templates.

## [0.1.0] - 2026-12-01

First public release.

- npm `ds-superbox` 0.1.0: Superagent plugin for DSH — multi-source intake (GitHub, Feishu, Telegram, local), ticket engine with mandates and user acceptance, Agent Team, layered memory, watchdog and sandbox dispatch.
- npm `truebot` 0.1.0: VM console (VMs, templates, environment variables, LLM gateway, network rules, secrets, ports, network logs), PTY terminal, noVNC desktop, web previews and approval-gated `truebot_*` tools.
- GHCR `ds-superbox-hub` and `ds-superbox-sandbox` `v0.1.0`, with a clone-free production Compose and gVisor installer.

[0.2.0]: https://github.com/nishuzumi/ds-superbox/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/nishuzumi/ds-superbox/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/nishuzumi/ds-superbox/releases/tag/v0.1.0
