#!/bin/sh
set -eu
umask 077
exec node --input-type=module - "$@" <<'JS'
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';

const env = process.env;
const data = env.HUB_DATA_DIR || '/var/lib/superagent';
const truebot = env.TRUEBOT_DATA_DIR || '/var/lib/truebot';
const url = 'http://127.0.0.1:3200';
const host = env.HUB_HOST || '127.0.0.1';
const port = env.HUB_PORT || '3095';
const tokenFile = join(truebot, 'token');
const release = '/opt/superagent/release';
const runtime = '/usr/local/lib/node_modules';
const superagent = join(release, 'dsh-superagent');
const panel = join(release, 'dsh-truebot');
const stateDir = join(data, 'hub-state');
const secrets = join(data, 'secrets');
const keyFile = join(secrets, 'dsh-truebot.key');
const vmHost = join(data, 'vm-host.json');
const dshHome = join(data, 'dsh-home');
const home = join(data, 'home');
const profile = join(dshHome, 'profiles/web');
const loginFile = join(data, 'login-url.txt');
const initialize = process.argv[2] === 'initialize';

function write(path, value) {
  const temp = `${path}.${randomBytes(8).toString('hex')}`;
  try {
    writeFileSync(temp, value, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
function seed(path, value) {
  if (!existsSync(path)) write(path, `${JSON.stringify(value, null, 2)}\n`);
}

for (const dir of [profile, stateDir, secrets, home, join(data, 'repos'), join(data, 'logs'), join(data, 'catalog/skills')]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

if (!initialize) {
  const deadline = Date.now() + 120_000;
  let headers;
  while (Date.now() < deadline) {
    try {
      const token = readFileSync(tokenFile, 'utf8').trim();
      const auth = { Authorization: `Bearer ${token}` };
      const response = await fetch(`${url}/v1/health`, { headers: auth, signal: AbortSignal.timeout(3000) });
      if (response.ok && (await response.json()).ok === true) {
        headers = auth;
        break;
      }
    } catch {
      // The token and HTTP listener appear during Truebot bootstrap.
    }
    await setTimeout(1000);
  }
  if (!headers) throw new Error('Timed out waiting for authenticated Truebot health');
  if (!existsSync(keyFile)) {
    const response = await fetch(`${url}/v1/keys`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'dsh-truebot', scope: 'boxes' }), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Could not issue the dsh-truebot boxes key (HTTP ${response.status})`);
    const { key } = await response.json();
    if (typeof key !== 'string' || !key.startsWith('tb_')) throw new Error('Truebot returned an invalid key');
    write(keyFile, `${key}\n`);
  }
}

seed(vmHost, {
  truebot: { url, tokenFile }, runtimeRoot: '/opt/superagent/runtime',
  secrets, superagent, catalog: join(data, 'catalog'), repos: join(data, 'repos'),
  image: 'sa-repo:0', memoryMB: 4096,
});
const baseBundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
const renamedBundles = new Map([['dsh-superagent', 'ds-superbox'], ['dsh-truebot', 'truebot']]);
const bundles = [...baseBundles, ...renamedBundles.values()];
const manifestPath = join(profile, 'package.json');
seed(join(profile, 'cordis.yml'), []);
const modules = join(profile, 'node_modules');
mkdirSync(join(modules, '@deepseek-ai'), { recursive: true });
for (const [name, target] of [...baseBundles.map(name => [name, join(runtime, name)]), ['ds-superbox', superagent], ['truebot', panel]]) {
  const link = join(modules, name), temp = `${link}.${randomBytes(6).toString('hex')}`;
  try {
    symlinkSync(target, temp, 'dir');
    renameSync(temp, link);
  } finally {
    rmSync(temp, { force: true });
  }
}
seed(manifestPath, { name: 'dsh-profile-web', private: true, dsh: { profile: { bundles } } });
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const installedBundles = manifest.dsh?.profile?.bundles;
if (Array.isArray(installedBundles) && installedBundles.some(name => renamedBundles.has(name))) {
  manifest.dsh.profile.bundles = [...new Set(installedBundles.map(name => renamedBundles.get(name) ?? name))];
  write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
for (const name of renamedBundles.keys()) {
  const link = join(modules, name);
  if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(link);
}
const patches = [
  { id: 'dsh-superagent', config: { stateDir, vmHost } },
  { id: 'dsh-truebot', config: { url, keyFile, panelKeyFile: tokenFile, grants: ['models', 'control', 'github-push'] } },
  { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: 'standard', selectedDefault: 'ptc' } },
];
// JSON is a YAML subset and keeps paths safely quoted.
seed(join(profile, 'cordis.patch.yml'), patches);
if (initialize) process.exit(0);

const trustedHosts = new Set([`${host}:${port}`, `127.0.0.1:${port}`, `localhost:${port}`]);
for (const name of (env.TRUSTED_HOSTS || '').split(/[\s,]+/).filter(Boolean)) trustedHosts.add(name);
const args = [join(runtime, '@deepseek-ai/dsh/lib/bin.js'), 'web', '--host', host, '--port', port, '--no-open'];
for (const name of trustedHosts) args.push('--trusted-host', name);
rmSync(loginFile, { force: true });
const child = spawn(process.execPath, args, {
  cwd: home, env: { ...env, HOME: home, DSH_HOME: dshHome, NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
let loginCaptured = false;
for (const [stream, output] of [[child.stdout, console.log], [child.stderr, console.error]]) {
  createInterface({ input: stream }).on('line', line => {
    const raw = !loginCaptured ? line.match(/https?:\/\/[^\s\u001b"'<>()]+[?&]token=[^\s\u001b"'<>()]+/)?.[0] : undefined;
    if (raw) {
      try {
        const login = new URL(raw);
        const loginPort = login.port || (login.protocol === 'https:' ? '443' : '80');
        if (loginPort === String(port) && [host, '0.0.0.0', '127.0.0.1', 'localhost'].includes(login.hostname)) {
          if (login.hostname === '0.0.0.0') login.hostname = '127.0.0.1';
          write(loginFile, `${login.href}\n`);
          loginCaptured = true;
          return;
        }
      } catch {
        // Not a valid startup login URL; fall through to redacted logging.
      }
    }
    const clean = line.replace(/([?&]token=)[^\s\u001b"'<>()&]+/gi, '$1[redacted]');
    output(clean);
  });
}
child.on('close', (code, signal) => { process.exitCode = code ?? (signal === 'SIGTERM' ? 143 : signal === 'SIGINT' ? 130 : 1); });
JS
