import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const { TAG: tag, NOTES_FILE: notesFile, GITHUB_REPOSITORY: repo } = process.env;
const version = tag.replace(/^v/, '');
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const heading = new RegExp(`^##\\s+(?:\\[v?${escaped}\\]|v?${escaped}(?=\\s|$))`);

function extractSection(changelog) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex(line => heading.test(line));
  if (start === -1) return '';

  let end = start + 1;
  while (end < lines.length && !/^##\s+|^\[[^\]]+\]:\s*https?:\/\//.test(lines[end])) end++;
  return lines.slice(start + 1, end).join('\n').trim();
}

let section = existsSync('CHANGELOG.md') ? extractSection(readFileSync('CHANGELOG.md', 'utf8')) : '';
if (!section) {
  try {
    const changelog = execFileSync('git', ['show', `${tag}:CHANGELOG.md`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    section = extractSection(changelog);
  } catch {
    // The tag may predate CHANGELOG.md.
  }
}

if (section) {
  const owner = (repo || 'nishuzumi/ds-superbox').split('/')[0].toLowerCase();
  const artifacts = [
    '### Artifacts',
    '',
    `- npm: [\`ds-superbox@${version}\`](https://www.npmjs.com/package/ds-superbox/v/${version}), [\`truebot@${version}\`](https://www.npmjs.com/package/truebot/v/${version})`,
    `- GHCR (\`linux/amd64\`, \`linux/arm64\`): \`ghcr.io/${owner}/ds-superbox-hub:${tag}\`, \`ghcr.io/${owner}/ds-superbox-sandbox:${tag}\``,
  ].join('\n');
  writeFileSync(notesFile, `${section}\n\n${artifacts}\n`);
} else {
  writeFileSync(notesFile, '');
}
