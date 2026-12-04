/** Typed panel routes, route parser, and sessionStorage location history. */
import { THREAD_FILTERS, TICKET_FILTERS, type ThreadFilter, type TicketFilter } from '../app/api.ts'
import type { SetupPlace } from '../setup.ts'
import { DECISION_FILTERS, type DecisionFilter } from './api.ts'
import type { T } from './text.ts'

export const TABS = ['overview', 'local', 'agents', 'source', 'trigger', 'eval', 'execution', 'vms', 'settings'] as const
export type Tab = typeof TABS[number]
const SOURCE_TABS = ['config', 'runtime'] as const
export type SourceTab = typeof SOURCE_TABS[number]
export const SETTINGS_GROUPS = ['eval', 'execution', 'tunnels', 'deployment'] as const
export type SettingsGroup = typeof SETTINGS_GROUPS[number]
export type Route = { page: 'overview' | 'local' | 'vms'; id?: undefined; query?: undefined }
  | { page: 'source'; id?: string; query?: { tab?: SourceTab } }
  | { page: 'agents'; id?: string; query?: { tab?: string } }
  | { page: 'trigger'; id?: undefined; query?: { filter?: ThreadFilter } }
  | { page: 'trigger'; id: string; query?: { trigger?: string } }
  | { page: 'eval'; id?: undefined; query?: { filter?: DecisionFilter; window?: '24h' } }
  | { page: 'execution'; id?: undefined; query?: { filter?: TicketFilter } }
  | { page: 'execution'; id: string; query?: undefined }
  | { page: 'settings'; id?: undefined; query: { group: SettingsGroup; version?: string; source?: string } }
export const HOME: Route = { page: 'overview' }
export const settingsRoute = (group: SettingsGroup, query: { version?: string; source?: string } = {}): Route =>
  ({ page: 'settings', query: { group, ...query } })
export const sourceRoute = (id?: string, tab?: SourceTab): Route =>
  ({ page: 'source', ...id ? { id } : {}, ...id && tab ? { query: { tab } } : {} })
export const setupPage = (place: SetupPlace): Route =>
  place === 'deployment' ? settingsRoute('deployment') : sourceRoute(place)
export const routeLabel = (t: T, route: Route): string =>
  route.id && route.page !== 'agents' && route.page !== 'source' ? t(route.page === 'trigger' ? 'term.thread' : 'term.ticket') : t(`tab.${route.page}`)

const pick = <V extends string>(values: readonly V[], value: unknown): V | undefined => values.find(item => item === value)
function compact<Q extends object>(query: Q): Q | undefined {
  const set = Object.entries(query).filter(([, value]) => value !== undefined)
  return set.length ? Object.fromEntries(set) as Q : undefined
}
/** Validate and normalize a stored route, dropping unrecognized query filters and tabs. */
export function parseRoute(value: unknown): Route | undefined {
  const { page, id, query } = (value ?? {}) as { page?: unknown; id?: unknown; query?: Record<string, unknown> }
  const text = (name: string) => typeof query?.[name] === 'string' ? query[name] as string : undefined
  const record = typeof id === 'string' && id ? id : undefined
  switch (page) {
    case 'overview': case 'local': case 'vms': return { page }
    case 'source': return sourceRoute(record, pick(SOURCE_TABS, query?.tab))
    case 'agents': return { page, ...record ? { id: record } : {}, ...text('tab') ? { query: { tab: text('tab')! } } : {} }
    case 'trigger': return record ? { page, id: record, query: compact({ trigger: text('trigger') }) }
      : { page, query: compact({ filter: pick(THREAD_FILTERS, query?.filter) }) }
    case 'eval': return { page, query: compact({ filter: pick(DECISION_FILTERS, query?.filter),
      window: query?.window === '24h' ? '24h' as const : undefined }) }
    case 'execution': return record ? { page, id: record } : { page, query: compact({ filter: pick(TICKET_FILTERS, query?.filter) }) }
    // Sources moved out of Settings; stored `settings?group=source&source=<id>` routes open the Source page instead.
    case 'settings': return query?.group === 'source' ? sourceRoute(text('source') || undefined)
      : { page, query: { group: pick(SETTINGS_GROUPS, query?.group) ?? 'eval', ...compact({ version: text('version'), source: text('source') }) } }
    default: return undefined
  }
}

const ROUTE_KEY = 'dsh-superagent/route'
export interface Location { route: Route; stack: Route[]; group?: SettingsGroup | undefined }
export const lastSettingsGroup = ({ route, group }: Location): SettingsGroup => route.page === 'settings' ? route.query.group
  : group ?? 'eval'
export function initialLocation(): Location {
  try {
    const stored = JSON.parse(sessionStorage.getItem(ROUTE_KEY) ?? 'null') as { route?: unknown; stack?: unknown; group?: unknown } | null
    const route = parseRoute(stored?.route)
    const stack = Array.isArray(stored?.stack) ? stored.stack as unknown[] : []
    if (route) return { route, stack: stack.flatMap(item => parseRoute(item) ?? []), group: pick(SETTINGS_GROUPS, stored?.group) }
  } catch (error) {
    // Route memory is a convenience; an unreadable value falls back to HOME.
    void error
  }
  return { route: HOME, stack: [] }
}
export function remember(location: Location): void {
  try { sessionStorage.setItem(ROUTE_KEY, JSON.stringify(location)) } catch (failure) { void failure /* Route memory is a convenience. */ }
}
