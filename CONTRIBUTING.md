# Contributing

Thanks for helping. Issues and pull requests are welcome in English or Chinese.

## Layout

- `packages/dsh-superagent` — npm `ds-superbox`, the Superagent plugin. Design docs `docs/000…008` are its contract; read them before changing behavior.
- `packages/dsh-truebot` — npm `truebot`, the VM console plugin. It reuses `../dsh-superagent/src/client`, so build Superagent first.
- `deploy/` — Hub and sandbox images, Compose files and install scripts.
- The sandbox control plane and gateway live in [nishuzumi/truebot](https://github.com/nishuzumi/truebot).

## Develop

Node.js 22.19+ or 24+, pnpm 11.

```sh
cd packages/dsh-superagent && pnpm install && pnpm check
cd ../dsh-truebot && pnpm check   # node_modules links into ../dsh-superagent; see .github/scripts/prepare-truebot.sh
```

CI (`.github/workflows/ci.yml`) runs typecheck, tests, build, `npm pack --dry-run`, shell and YAML checks on every pull request.

## Pull requests

- Keep each pull request to one change, and describe what a user will notice.
- Add or update tests for behavior changes; new Superagent source and test files must be listed in `packages/dsh-superagent/docs/007-architecture.md` (`tests/docs.spec.ts` enforces it).
- UI changes: include screenshots at 1440×900 and 2560×1440; avoid layout shift.
- Never commit credentials. Runtime keys come from DSH's credential store or `0600` files.
- Add a line under *Unreleased* in [CHANGELOG.md](CHANGELOG.md).

Security issues go through [SECURITY.md](SECURITY.md), not public issues. By contributing you agree your work is licensed under the [MIT License](LICENSE).
