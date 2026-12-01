#!/bin/sh
# Prepare packages/dsh-truebot on a clean runner: install its client devDependencies via pnpm (writing .modules.yaml
# without a lockfile so subsequent `pnpm check` runs stay idempotent), then link shared toolchain packages from dsh-superagent.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
pkg="$root/packages/dsh-truebot"
deps="$root/packages/dsh-superagent/node_modules"
[ -d "$deps" ] || { echo "Run pnpm install in packages/dsh-superagent first" >&2; exit 1; }
[ ! -e "$pkg/node_modules" ] || { echo "$pkg/node_modules already exists" >&2; exit 1; }
pnpm --dir "$pkg" install --no-lockfile
rm -rf "$pkg/node_modules/.bin" "$pkg/node_modules/zod"
ln -s "$deps/.bin" "$deps/@deepseek-ai" "$deps/@types" "$deps/jsdom" "$deps/react" "$deps/react-dom" \
  "$deps/vitest" "$deps/zod" "$deps/tsdown" "$deps/typescript" "$pkg/node_modules/"
