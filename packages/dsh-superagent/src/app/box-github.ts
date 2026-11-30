/**
 * Parses `gh pr list` output returned by a VM's ACP daemon for one branch in its GitHub repository.
 * The `gh` request leaves the VM through the gateway, which injects the token and records it in its audit. Read only.
 */
import { z } from 'zod'

export interface BoxPull { number: number; url: string; state: 'open' | 'merged' | 'closed'; headRefName: string; mergedAt: string | null }

/** The PRs whose head is `head` in `repository`, newest first, as the VM's `gh` reads them. */
export async function boxPulls(query: { repository: string; head: string }, run: (args: string[]) => Promise<string>): Promise<BoxPull[]> {
  const out = await run(['pr', 'list', '--repo', query.repository, '--head', query.head, '--state', 'all', '--limit', '5', '--json', 'number,url,state,headRefName,mergedAt'])
  const rows = z.array(z.object({ number: z.number().int(), url: z.string(), state: z.string(), headRefName: z.string(), mergedAt: z.string().nullish() })).parse(JSON.parse(out || '[]'))
  return rows.map(row => ({ number: row.number, url: row.url, headRefName: row.headRefName, mergedAt: row.mergedAt ?? null,
    state: row.state.toUpperCase() === 'MERGED' ? 'merged' : row.state.toUpperCase() === 'CLOSED' ? 'closed' : 'open' }))
}
