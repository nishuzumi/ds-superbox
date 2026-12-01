# ds-superbox

[![npm](https://img.shields.io/npm/v/ds-superbox)](https://www.npmjs.com/package/ds-superbox) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/nishuzumi/ds-superbox/blob/main/LICENSE)

**A self-driving agent team for [DeepSeek Harness](https://www.deepseek.com/en/harness/) (DSH) that takes as little human attention as possible.** It listens to GitHub (and optionally Feishu, Telegram or local tasks), turns authorized requests into Tickets, runs each in its own DSH Session and directory, and answers where the request came from — for example with a pull request. A panel inside DSH shows only what needs a person.

> 中文：DSH 的 Superagent 组织编排插件。完整中文文档与截图见 [GitHub 仓库首页](https://github.com/nishuzumi/ds-superbox#readme)。

## Install

Requires DSH `^0.2.1-alpha.2` (tested on `0.2.1-rc.5`) and Node.js 22.19+ or 24+.

```sh
dsh plugin --profile web add ds-superbox
```

Or use the one-line installer, which also writes the profile configuration (`--profile desktop` for the desktop app, `--with-truebot` to add [`truebot`](https://www.npmjs.com/package/truebot) VMs):

```sh
curl -fsSL https://raw.githubusercontent.com/nishuzumi/ds-superbox/main/deploy/install-dsh-plugin.sh | sh
```

Before the first start, give the plugin a writable absolute `stateDir` in the profile's `cordis.patch.yml` (`$DSH_HOME/profiles/<profile>/cordis.patch.yml`, default `~/.dsh`). The row id is `dsh-superagent`, not the npm name:

```yaml
- id: dsh-superagent
  config:
    stateDir: /home/me/.dsh/state/superagent
```

Restart DSH and open **Superagent** in the sidebar. For a full stack with gVisor sandboxes and the zero-trust gateway, see the [deployment guide](https://github.com/nishuzumi/ds-superbox/blob/main/docs/DEPLOYMENT.md).

## Guided setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in the ds-superbox repository and set up ds-superbox with me.

It follows [SETUP.md](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/SETUP.md): one short question at a time, one full plan, then it installs and configures everything.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/docs/000-philosophy.md)
- [001 Domain model](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/docs/001-domain.md)
- [002 Authorization](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/docs/002-authorization.md)
- [003 Execution](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/docs/003-execution.md)
- [004 Prompts](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/docs/004-prompts.md)
- [005 Panel](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/docs/005-panel.md)
- [006 Deployment](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/docs/007-architecture.md)
- [008 Cookbook](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/docs/008-cookbook.md): adding a Source

## Development

From a source checkout of `packages/dsh-superagent`, `pnpm check` runs the typecheck, the tests and the build. See [CONTRIBUTING.md](https://github.com/nishuzumi/ds-superbox/blob/main/CONTRIBUTING.md).

## Background

This is a research prototype, not an official DeepSeek product. It grew out of day-to-day development work, much of it done by coding agents, and was adapted for publication; it differs from internal versions and from *Exploring Super-agent Design: Towards a More Autonomous Agent System*, some of whose designs are future directions. Review it before using it in your environment. [000 Philosophy](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/docs/000-philosophy.md) explains its core rule: act only when asked or when a rule the team wrote allows it, and speak only when someone must act or can use a result.

## License

[MIT](https://github.com/nishuzumi/ds-superbox/blob/main/packages/dsh-superagent/LICENSE)
