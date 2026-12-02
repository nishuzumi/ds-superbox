import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const env = process.env;
const paths = ['dsh-superagent', 'dsh-truebot'].map(name => `packages/${name}/package.json`);
const manifests = paths.map(path => JSON.parse(readFileSync(path, 'utf8')));
const selected = env.GITHUB_REF_TYPE === 'tag' ? env.GITHUB_REF_NAME.replace(/^v/, '') : manifests[0].version;
const version = env.INPUT_VERSION || selected;
const semver = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const match = semver.exec(version);
if (!match || match[0] !== version || match[1]?.split('.').some(id => /^0[0-9]+$/.test(id))) {
  throw new Error('Expected a SemVer without build metadata, such as 1.2.3 or 1.2.3-rc.1');
}

const requested = env.INPUT_DIST_TAG || 'auto';
if (!['auto', 'latest', 'next'].includes(requested)) throw new Error('Invalid npm dist-tag');
const tag = requested === 'auto' ? (match[1] ? 'next' : 'latest') : requested;

for (const [i, path] of paths.entries()) {
  writeFileSync(path, `${JSON.stringify({ ...manifests[i], version }, null, 2)}\n`);
}
appendFileSync(env.GITHUB_ENV, `VERSION=${version}\nDIST_TAG=${tag}\n`);
