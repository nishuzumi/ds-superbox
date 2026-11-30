#!/bin/sh
set -eu

usage() {
  cat <<'HELP'
Usage: install-dsh-plugin.sh [options]
  --profile <web|desktop>   DSH profile (default: web)
  --version <version|tag>   npm version, latest or next (default: latest)
  --with-truebot           Install and configure the Truebot plugin
  --local-dir <dir>        Install existing pnpm pack archives from this directory
  --dsh-home <dir>         DSH home (default: $DSH_HOME or $HOME/.dsh)
  --data-dir <dir>         Data directory (default: $DSH_HOME/superagent)
  --truebot-url <url>      Truebot URL (default: http://127.0.0.1:3200)
  --truebot-data <dir>     Truebot data directory (default: /var/lib/truebot)
  --registry <url>         Custom npm registry
  -h, --help               Show this help
HELP
}

fail() { printf '%s\n' "$*" >&2; exit 1; }
profile=web version= local_dir= data= with_truebot=false registry=
dsh_home=${DSH_HOME:-$HOME/.dsh}
truebot_url=http://127.0.0.1:3200
truebot_data=/var/lib/truebot

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --with-truebot) with_truebot=true; shift; continue ;;
    --profile|--version|--local-dir|--dsh-home|--data-dir|--truebot-url|--truebot-data|--registry)
      [ "$#" -ge 2 ] && [ -n "$2" ] || fail "Missing value for $1"
      case "$2" in --*) fail "Missing value for $1" ;; esac
      case "$1" in
        --profile) profile=$2 ;;
        --version) version=$2 ;;
        --local-dir) local_dir=$2 ;;
        --dsh-home) dsh_home=$2 ;;
        --data-dir) data=$2 ;;
        --truebot-url) truebot_url=$2 ;;
        --truebot-data) truebot_data=$2 ;;
        --registry) registry=$2 ;;
      esac ;;
    *) fail "Unknown argument: $1" ;;
  esac
  shift 2
done

case "$profile" in web|desktop) ;; *) fail '--profile must be web or desktop' ;; esac
if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ -z "${DSH_HOME:-}" ]; then
  fail 'Run this script as the DSH user without sudo (or pass --dsh-home explicitly).'
fi
command -v dsh >/dev/null || fail 'dsh is required'
command -v node >/dev/null || fail 'Node.js is required'
DSH_HOME=$(node -p 'require("node:path").resolve(process.argv[1])' -- "$dsh_home")
export DSH_HOME
if [ -z "$data" ]; then
  data=$DSH_HOME/superagent
fi
if [ -n "$registry" ]; then
  npm_config_registry=$registry
  export npm_config_registry
fi
if [ -n "$local_dir" ]; then
  local_dir=$(CDPATH='' cd -- "$local_dir" && pwd -P)
fi

package_spec() {
  if [ -z "$local_dir" ]; then
    printf '%s%s\n' "$1" "${version:+@$version}"
  elif [ -z "$version" ] || [ "$version" = latest ] || [ "$version" = next ]; then
    set -- "$local_dir/$1-"*.tgz
    [ "$#" -eq 1 ] && [ -f "$1" ] || fail 'Expected one archive per plugin in --local-dir, or pass its exact --version'
    printf '%s\n' "$1"
  else
    archive=$local_dir/$1-$version.tgz
    [ -f "$archive" ] || fail "Missing archive: $archive"
    printf '%s\n' "$archive"
  fi
}

superagent_spec=$(package_spec dsh-superagent)
set -- "$superagent_spec"
if [ "$with_truebot" = true ]; then
  truebot_spec=$(package_spec dsh-truebot)
  set -- "$@" "$truebot_spec"
fi
dsh plugin --profile "$profile" add "$@"

node --input-type=module - "$profile" "$data" "$with_truebot" "$truebot_url" "$truebot_data" <<'JS'
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const [profile, data, withTruebot, truebotUrl, truebotData] = process.argv.slice(2);
const home = process.env.DSH_HOME;
const profileDir = join(home, 'profiles', profile);
const superagent = join(profileDir, 'node_modules', 'dsh-superagent');
const { isMap, isSeq, parseDocument } = createRequire(join(superagent, 'package.json'))('yaml');
const dataDir = resolve(data);
const stateDir = withTruebot === 'true' ? join(dataDir, 'hub-state') : dataDir;
const patchPath = join(profileDir, 'cordis.patch.yml');

function write(path, text) {
  const temp = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function makeDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

const original = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '';
const patch = parseDocument(original);
if (patch.errors.length) throw new Error(`Invalid YAML in ${patchPath}`);
if (patch.contents === null) patch.contents = patch.createNode([]);
if (!isSeq(patch.contents)) throw new Error(`Expected a YAML list in ${patchPath}`);
if (patch.contents.items.length === 0) patch.contents.flow = false;
let changed = false;
function configure(id, defaults) {
  const entry = patch.contents.items.find(item => isMap(item) && item.get('id') === id);
  if (!entry) {
    patch.add({ id, config: defaults });
    changed = true;
    return;
  }
  if (entry.get('config') == null) entry.set('config', patch.createNode({}));
  const config = entry.get('config');
  if (!isMap(config)) throw new Error(`Expected a config mapping for ${id} in ${patchPath}`);
  for (const [key, value] of Object.entries(defaults)) {
    if (!config.has(key)) {
      config.set(key, value);
      changed = true;
    }
  }
}

if (withTruebot === 'true') {
  const url = new URL(truebotUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('--truebot-url must be an HTTP(S) base URL');
  }
  const baseUrl = url.href.replace(/\/+$/, '');
  const secrets = join(dataDir, 'secrets');
  const tokenFile = join(secrets, 'truebot-admin.key');
  const keyFile = join(secrets, 'dsh-truebot.key');
  const vmHost = join(dataDir, 'vm-host.json');
  const catalog = join(dataDir, 'catalog');
  const repos = join(dataDir, 'repos');
  const runtimeRoot = join(dataDir, 'runtime');
  configure('dsh-superagent', { stateDir, vmHost });
  configure('dsh-truebot', { url: baseUrl, keyFile, panelKeyFile: tokenFile, grants: ['models', 'control', 'github-push'] });

  for (const dir of [dataDir, stateDir, secrets, catalog, join(catalog, 'skills'), repos, runtimeRoot]) makeDir(dir);
  chmodSync(secrets, 0o700);
  if (!existsSync(tokenFile)) {
    const token = readFileSync(resolve(truebotData, 'token'), 'utf8').trim();
    if (!token) throw new Error('Truebot admin token is empty');
    write(tokenFile, `${token}\n`);
  }
  if (!existsSync(keyFile)) {
    const token = readFileSync(tokenFile, 'utf8').trim();
    const response = await fetch(`${baseUrl}/v1/keys`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'dsh-truebot', scope: 'boxes' }),
    });
    if (!response.ok) throw new Error(`Could not issue the Truebot boxes key (HTTP ${response.status})`);
    const { key } = await response.json();
    if (typeof key !== 'string' || !key.startsWith('tb_')) throw new Error('Truebot returned an invalid key');
    write(keyFile, `${key}\n`);
  }
  if (!existsSync(vmHost)) {
    write(vmHost, `${JSON.stringify({
      truebot: { url: baseUrl, tokenFile }, runtimeRoot, secrets, superagent, catalog, repos,
      image: 'sa-repo:0', memoryMB: 4096,
    }, null, 2)}\n`);
  }
} else {
  configure('dsh-superagent', { stateDir });
  makeDir(stateDir);
}

if (changed) {
  let wasJson = false;
  try { wasJson = Array.isArray(JSON.parse(original)); } catch { /* YAML input */ }
  makeDir(dirname(patchPath));
  write(patchPath, wasJson ? `${JSON.stringify(patch.toJS(), null, 2)}\n` : patch.toString());
}
JS

printf 'Restart DSH (%s) to load the installed plugins.\n' "$profile"
