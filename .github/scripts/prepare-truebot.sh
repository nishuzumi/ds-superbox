#!/bin/sh
# Prepare packages/dsh-truebot on a clean runner: it has no lockfile of its own, so its toolchain links to the
# node_modules of packages/dsh-superagent (install that first) and its client-only libraries go to node_modules/.client-deps.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
pkg="$root/packages/dsh-truebot"
deps="$root/packages/dsh-superagent/node_modules"
[ -d "$deps" ] || { echo "Run pnpm install in packages/dsh-superagent first" >&2; exit 1; }
[ ! -e "$pkg/node_modules" ] || { echo "$pkg/node_modules already exists" >&2; exit 1; }
mkdir "$pkg/node_modules"
npm install --prefix "$pkg/node_modules/.client-deps" --no-audit --no-fund --no-save \
  @xterm/addon-fit@0.11.0 @xterm/xterm@6.0.0 @novnc/novnc@1.5.0
ln -s "$deps/.bin" "$deps/@deepseek-ai" "$deps/@types" "$deps/jsdom" "$deps/react" "$deps/react-dom" \
  "$deps/vitest" "$deps/zod" "$deps/tsdown" "$deps/typescript" "$pkg/node_modules/"
ln -s .client-deps/node_modules/@xterm .client-deps/node_modules/@novnc "$pkg/node_modules/"
