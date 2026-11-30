import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { outsideLinks, RemoteEnvironments } from '../src/executor/environments.ts'
import { spawnSync } from 'node:child_process'
import { readFile as readFileAsync, writeFile as writeFileAsync, mkdir as mkdirAsync } from 'node:fs/promises'
import { dirname } from 'node:path'
import { vmBlockers } from '../src/app/vm-host.ts'

describe('symbolic links out of a tree (stage 6)', () => {
  it('flags absolute targets and relative ones that climb above the root, and keeps links inside', () => {
    const links = [
      { path: 'AGENTS.md', target: '/etc/secret-token' },
      { path: 'a/up', target: '../../etc/passwd' },
      { path: 'top', target: '..' },
      { path: 'a/b/ok', target: '../c/file' },
      { path: 'same', target: './README.md' },
      { path: 'a/deep', target: '../a/../b' },
      { path: 'empty', target: '' },
    ]
    expect(outsideLinks(links).map(link => link.path)).toEqual(['AGENTS.md', 'a/up', 'top', 'empty'])
  })
})


describe('a refused result leaves no object in the clean repository (Verifier 11-13)', () => {
  const made: string[] = []
  afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }) })
  const git = (args: string[], cwd?: string) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
    return { ok: r.status === 0, out: String(r.stdout).trim(), err: String(r.stderr) }
  }
  /** A clean bare repository, a "machine" root with a clone on branch fix-<n>, and a RemoteEnvironments whose transport runs on this host. */
  const setup = () => {
    const top = mkdtempSync(join(tmpdir(), 'sa-quarantine-')); made.push(top)
    const clean = join(top, 'clean.git'), root = join(top, 'machine'), state = join(top, 'state')
    mkdirSync(root); mkdirSync(state)
    git(['init', '-q', '--bare', clean])
    const seed = join(top, 'seed'); git(['init', '-q', seed]); writeFileSync(join(seed, 'README.md'), 'demo\n')
    git(['add', '.'], seed); git(['commit', '-qm', 'seed'], seed); git(['push', '-q', clean, 'HEAD:refs/heads/main'], seed)
    const base = git(['--git-dir', clean, 'rev-parse', 'main']).out
    const env = { id: 'm', root, repo: { path: clean, branch: 'main' }, transport: { kind: 'fake' }, prepare: '', dsh: { port: 1, tokenFile: '/t' } }
    const transport = {
      kind: 'fake', maxWriteBytes: 1 << 20,
      async exec(argv: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
        const r = spawnSync(argv[0]!, argv.slice(1), { cwd: options.cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', ...options.env } })
        return { stdout: String(r.stdout), stderr: String(r.stderr), exitCode: r.status ?? 1, timedOut: false }
      },
      readFile: (path: string) => readFileAsync(path).catch(() => null),
      async writeFile(path: string, bytes: Buffer) { await mkdirAsync(dirname(path), { recursive: true }); await writeFileAsync(path, bytes); return { version: '1' } },
    }
    const remote = new RemoteEnvironments({ settings: () => ({ executor: { environments: [env] } }), stateDir: state, context: {} } as never)
    ;(remote as unknown as { transports: Map<string, unknown> }).transports.set('m', { key: JSON.stringify(env.transport), transport })
    const ticket = (name: string, change: (dir: string) => void) => {
      const directory = join(root, name)
      git(['clone', '-q', clean, directory]); git(['checkout', '-qb', name], directory)
      change(directory); git(['add', '-A'], directory); git(['commit', '-qm', name], directory)
      return { head: git(['rev-parse', 'HEAD'], directory).out, ticket: { id: name, execution: { environment: 'm', directory, name, base } } as never }
    }
    return { clean, remote, ticket, root }
  }
  it('writes a prepared ticket\'s variables beside its directory for its worker\'s shell (vm-env.ts), and removes them with it (11-17)', async () => {
    const { remote, root } = setup()
    const t = { id: 'env1', execution: { environment: 'm', directory: join(root, 'readme-env1'), name: 'readme-env1' } } as never
    await remote.prepare(t, { DSH_SUPERAGENT_REPOSITORY: 'mini-test', DSH_SUPERAGENT_GITHUB_ACCOUNT: '', OTHER: 'x' }, new AbortController().signal)
    const file = join(root, '.superagent', 'env', 'readme-env1.json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ DSH_SUPERAGENT_REPOSITORY: 'mini-test', DSH_SUPERAGENT_GITHUB_ACCOUNT: '' })
    expect(existsSync(join(root, 'readme-env1', '.git'))).toBe(true)
    await remote.cleanup(t, new AbortController().signal)
    expect(existsSync(file)).toBe(false)
  })
  it('refuses a commit with a link to a host file, and none of its objects stays behind', async () => {
    const { clean, remote, ticket } = setup()
    const { head, ticket: t } = ticket('fix-link', dir => { symlinkSync('/etc/secret-token', join(dir, 'host-link')); writeFileSync(join(dir, 'note.txt'), 'unique note 7f3a\n') })
    await expect(remote.fetchResult(t)).rejects.toThrow(/outside the repository/)
    expect(git(['--git-dir', clean, 'cat-file', '-e', `${head}^{commit}`]).ok).toBe(false)
    const link = spawnSync('git', ['hash-object', '--stdin'], { input: '/etc/secret-token', encoding: 'utf8' }).stdout.trim()
    expect(git(['--git-dir', clean, 'cat-file', '-e', link]).ok).toBe(false)
    expect(git(['--git-dir', clean, 'for-each-ref', '--format=%(refname)']).out).toBe('refs/heads/main')
    expect(git(['--git-dir', clean, 'count-objects', '-v']).out).toMatch(/^count: 3$/m)
  })
  it('takes a result without such links into the ticket branch, with no incoming ref left', async () => {
    const { clean, remote, ticket } = setup()
    const { head, ticket: t } = ticket('fix-file', dir => { writeFileSync(join(dir, 'note.txt'), 'ok\n'); symlinkSync('README.md', join(dir, 'inside')) })
    const result = await remote.fetchResult(t)
    expect(result.commit).toBe(head)
    expect(git(['--git-dir', clean, 'rev-parse', 'refs/heads/superagent/fix-file']).out).toBe(head)
    expect(git(['--git-dir', clean, 'for-each-ref', '--format=%(refname)']).out.split('\n').sort()).toEqual(['refs/heads/main', 'refs/heads/superagent/fix-file'])
  })
})

describe('the hub never checks out a commit on this host (Verifier 11-13)', () => {
  it('runs git here only through hostGit, and only commands that read objects, bundle, fetch or move refs', async () => {
    const source = await readFileAsync(join(import.meta.dirname, '../src/executor/environments.ts'), 'utf8')
    expect(source.match(/execFile\('git'/g)?.length).toBe(1)
    const used = new Set([...source.matchAll(/hostGit\(env, \['([a-z-]+)'/g)].map(match => match[1]))
    const allowed = ['bundle', 'cat-file', 'diff', 'fetch', 'init', 'ls-tree', 'merge-base', 'rev-list', 'rev-parse', 'update-ref']
    expect([...used].filter(command => !allowed.includes(command!))).toEqual([])
    expect(source).not.toMatch(/hostGit\([^)]*'(checkout|switch|worktree|reset|restore|read-tree|checkout-index|stash|archive|clone|pull|merge)'/)
  })
})


describe('what keeps a VM from being deleted (vmBlockers)', () => {
  const ticket = (id: string, env: string, extra: object = {}) => ({ id, execution: { environment: env }, assignments: [], ...extra }) as never
  it('names the tickets on the VM that are not accepted, still run, or ended without being cleaned up; none on other VMs', () => {
    const at = '2026-11-13T00:00:00Z'
    const ended = { at, by: 'person', outcome: 'done' }
    const tickets = [
      ticket('a', 'mini-demo', { ended }),
      ticket('b', 'mini-demo', { ended }),
      ticket('c', 'mini-demo', { ended, deleted: { at, by: 'p', thread: 't', reached: { stage: 'ended' }, cleanup: { state: 'done' } } }),
      ticket('f', 'mini-demo', { ended, deleted: { at, by: 'p', thread: 't', reached: { stage: 'ended' }, cleanup: { state: 'failed', error: 'exited' } } }),
      ticket('p', 'mini-pending', { ended, deleted: { at, by: 'p', thread: 't', reached: { stage: 'ended' }, cleanup: { state: 'pending' } } }),
      ticket('o', 'vm1'),
    ]
    expect(vmBlockers(tickets, 'mini-demo')).toBe('mini-demo 上有 2 张单结束了但还没清理：先验收、停止或「删除并清理」这些单，再删除 VM')
    expect(vmBlockers(tickets, 'vm1')).toMatch(/^vm1 上有 1 张单(待验收|在跑)：/)
    expect(vmBlockers([tickets[2]!, tickets[3]!], 'mini-demo')).toBeUndefined()
    expect(vmBlockers([tickets[4]!], 'mini-pending')).toBe('mini-pending 上有 1 张单结束了但还没清理：先验收、停止或「删除并清理」这些单，再删除 VM')
    expect(vmBlockers(tickets, 'nothing-here')).toBeUndefined()
  })
})
