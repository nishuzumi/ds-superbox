import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const dir = join(process.cwd(), 'src')
const css = readFileSync(join(dir, 'truebot.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const code = readdirSync(dir).filter(name => name.endsWith('.tsx')).map(name => readFileSync(join(dir, name), 'utf8')).join('\n')

it('styles only classes a component uses', () => {
  const used = (name: string) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(code)
  const classes = new Set([...css.matchAll(/\.(tb-[\w-]+)/g)].map(match => match[1]!))
  expect([...classes].filter(name => !used(name))).toEqual([])
})

it('writes one rule per line, each selector once within its block', () => {
  const blocks: string[][] = [[]]
  for (const line of css.split('\n').map(text => text.trim()).filter(Boolean)) {
    if (line === '}') { blocks.pop(); continue }
    if (/^@(media|container|supports)\b.*\{$/.test(line)) { blocks.push([]); continue }
    expect(line).toMatch(/^[^{}]+\{[^{}]*\}$/)
    const selector = line.slice(0, line.indexOf('{')).trim()
    expect(blocks.at(-1)).not.toContain(selector)
    blocks.at(-1)!.push(selector)
  }
})

it('keeps zero-layout-shift invariants', () => {
  expect(css).toMatch(/\.tb-page \{[^}]*scrollbar-gutter: stable/)
  expect(css).toMatch(/\.tb-tab\[aria-selected='true'\] \{[^}]*font-weight: 500/)
  expect(css).toMatch(/\.tb-tab \{[^}]*border: 0\.5px solid transparent/)
  expect(css).toMatch(/\.dt-modal-root:has\(\.tb-modal\) \{[^}]*align-items: flex-start/)
  expect(css).toMatch(/\.tb-drawer-body \{[^}]*scrollbar-gutter: stable/)
  expect(css).toMatch(/\.tb-check-item:has\(input:disabled\) \{[^}]*opacity: 0\.48/)
})
