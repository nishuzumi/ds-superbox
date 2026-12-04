# Changelog

All notable changes to `ds-superbox` (npm `ds-superbox`, `truebot`; GHCR `ds-superbox-hub`, `ds-superbox-sandbox`) are recorded here. Versions follow [SemVer](https://semver.org/).

## Unreleased

- Pin GitHub Actions to commit SHAs, scope write permissions to publishing jobs, and check for Action updates weekly with Dependabot.
- Cache pnpm dependencies in CI and let manual GitHub releases use revised changelog entries from the selected branch.
- Add an opt-in X source with draft review and automatic replies to recorded conversations.
- Configure X read providers per capability and inspect the latest 30 redacted X requests with intake counts.
- Monitor mentions for multiple X handles with optional per-handle repository routing and support for NewsLiquid reads without Cookies.
- Recognize monitored X handles in keyword results and refresh older messages on requeue. Include the latest decision in recent source activity.
- Notify a ticket's original channel when GitHub publishes a release containing its merged pull request.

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

[0.1.1]: https://github.com/nishuzumi/ds-superbox/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/nishuzumi/ds-superbox/releases/tag/v0.1.0
