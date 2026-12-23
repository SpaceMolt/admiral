import { Account, ACTIONS, ClerkSource, SpacemoltClient, SpacemoltError, type ActionDef, type AuthCredentials } from '@spacemolt/lib'
import type { Profile } from '../../shared/types'
import { getPreference } from './db'
import { formatMutation, formatState, isRecord, toYaml, type Json } from './format'

/**
 * Commands the agent never sees. Admiral owns login and registration. Pushes
 * replace get_notifications, which has no WebSocket form. The system prompt
 * holds the command list. get_system_agents is deprecated and always empty.
 */
const HIDDEN = new Set(['spacemolt/get_notifications', 'spacemolt/get_commands', 'spacemolt/get_system_agents'])

const commands = Object.values(ACTIONS).filter(def => def.tool !== 'spacemolt_auth' && !HIDDEN.has(`${def.tool}/${def.action}`))

export const wsUrl = (serverUrl: string) => `${serverUrl.replace(/\/$/, '').replace(/^http/, 'ws')}/ws/v2`

export const getApiKey = () => getPreference('spacemolt_api_key') ?? ''

export const createClerkSource = ({ serverUrl = 'https://game.spacemolt.com', apiKey = getApiKey() } = {}) =>
  new ClerkSource({ httpBaseUrl: serverUrl, apiKey })

/**
 * How Admiral logs a profile in: its saved password, or else the SpaceMolt
 * account API key for a character picked from the account. Null = new player.
 */
export const getCredentials = (profile: Profile): AuthCredentials | null => {
  if (profile.username && profile.password) {
    return { kind: 'login', username: profile.username, password: profile.password }
  }
  const apiKey = getApiKey()
  if (profile.player_id && apiKey) {
    return { kind: 'clerk', apiKey, playerId: profile.player_id, httpBaseUrl: profile.server_url }
  }
  return null
}

/** The registration code from the account API key if set, else the one pasted in settings. */
export const getRegistrationCode = async (serverUrl: string): Promise<string | undefined> => {
  if (getApiKey()) return (await createClerkSource({ serverUrl }).fetchRegistration()).registrationCode || undefined
  return getPreference('registration_code') || undefined
}

/** Shared across every agent: a per-IP rate limit pauses them all, so they don't escalate it to an IP block. */
const ipBackoff = { until: 0 }

export const createAccount = ({ profile, credentials }: { profile: Profile; credentials: () => AuthCredentials }) =>
  new Account({ url: wsUrl(profile.server_url), id: profile.id, reconnect: true, credentials, ipBackoff })

/**
 * Accepts "tool/action" or a bare action name. A bare name that exists in
 * several tools resolves to the core `spacemolt` tool, else it is an error that
 * lists the choices.
 */
export const resolveCommand = (name: string): ActionDef | string => {
  const exact = commands.find(def => `${def.tool}/${def.action}` === name)
  if (exact) return exact
  const matches = commands.filter(def => def.action === name)
  if (matches.length === 1) return matches[0]
  const core = matches.find(def => def.tool === 'spacemolt')
  if (core) return core
  if (matches.length === 0) return `Unknown command "${name}". Use "tool/action" from the command list.`
  return `"${name}" exists in several tools: ${matches.map(def => `${def.tool}/${def.action}`).join(', ')}. Use the full "tool/action" name.`
}

/** The commands of each tool, for the system prompt. Parameters come from command_help. */
export const formatCommandList = () =>
  Object.entries(Object.groupBy(commands, def => def.tool))
    .map(([tool, defs = []]) => {
      const names = (kind: ActionDef['kind']) => defs.filter(def => def.kind === kind).map(def => def.action).join(', ')
      return `${tool}:\n  queries: ${names('query') || '-'}\n  actions: ${names('mutation') || '-'}`
    })
    .join('\n')

export const describeCommand = (name: string): string => {
  const def = resolveCommand(name)
  if (typeof def === 'string') return def
  const params = def.params.map(p => `  ${p.name}${p.required ? '' : '?'}: ${p.type}${p.description ? ` -- ${p.description}` : ''}`)
  return [
    `${def.tool}/${def.action} (${def.kind === 'query' ? 'query, no tick cost' : 'action, runs on the next tick'})`,
    def.summary ?? '',
    params.length ? `Params:\n${params.join('\n')}` : 'No params.',
  ].filter(Boolean).join('\n')
}

/** A command list for the UI command panel. */
export const listCommands = () =>
  commands.map(({ tool, action, kind, summary, params }) => ({
    name: `${tool}/${action}`,
    description: summary ?? '',
    isMutation: kind === 'mutation',
    params: params.map(({ name, type, required, description }) => ({ name, type, required, description: description ?? '' })),
  }))

// --- Shared game data ---

const HOUR = 3_600_000

const shared = new Map<string, { at: number; value: Promise<unknown> }>()

/** One request per key and hour for all agents. Agents that ask at the same time wait for the same request. */
const share = <T>(key: string, load: () => Promise<T>, maxAgeMs = HOUR): Promise<T> => {
  const hit = shared.get(key)
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.value as Promise<T>
  const value = load()
  shared.set(key, { at: Date.now(), value })
  value.catch(() => shared.delete(key))
  return value
}

const clients = new Map<string, SpacemoltClient>()

/** The lib client for bulk data. `share` decides the age, so the client revalidates (usually a 304) on every call. */
const getClient = (serverUrl: string): SpacemoltClient => {
  const client = clients.get(serverUrl) ?? new SpacemoltClient({ url: wsUrl(serverUrl), catalogMaxAgeMs: 0 })
  clients.set(serverUrl, client)
  return client
}

export const CATALOG_TYPES = ['ships', 'items', 'recipes', 'skills', 'facilities', 'achievements', 'systems'] as const

type CatalogEntry = { id: string; name?: string }

/** Searches the lib's local copy of the game catalog and star map. It costs the server nothing. */
export const searchCatalog = async ({ serverUrl, type, id = '', search = '' }: { serverUrl: string; type: string; id?: string; search?: string }): Promise<string> => {
  if (!CATALOG_TYPES.some(known => known === type)) return `Error: unknown type "${type}". Use one of: ${CATALOG_TYPES.join(', ')}.`
  const client = getClient(serverUrl)
  const entries = (type === 'systems'
    ? (await share(`${serverUrl} map`, () => client.map(true))).systems
    : (await share(`${serverUrl} catalog`, () => client.catalog()))[type as 'items']) as unknown as readonly CatalogEntry[]

  if (id) {
    const entry = entries.find(item => item.id === id)
    if (entry) {
      // The 100-row XP table is noise in a skill lookup.
      const { xp_per_level: _, ...fields } = entry as unknown as Json
      return toYaml(fields)
    }
  }
  const text = (id || search).toLowerCase()
  const isNamed = (entry: CatalogEntry) => `${entry.id} ${entry.name}`.toLowerCase().includes(text)
  // Match every field, so a search for an item also finds the recipes and ships that use it. Name matches come first.
  const hits = entries.filter(entry => JSON.stringify(entry).toLowerCase().includes(text))
  if (hits.length === 0) return `No ${type} match "${id || search}".`
  return [
    `${hits.length} of ${entries.length} ${type}. Use id to see one in full.`,
    ...[...hits.filter(isNamed), ...hits.filter(entry => !isNamed(entry))].map(summarizeEntry),
  ].join('\n')
}

const LIST_FIELDS = ['category', 'class', 'faction', 'tier', 'size', 'rarity', 'level', 'police_level', 'empire']

const formatItems = (items: unknown) =>
  Array.isArray(items) ? items.map(({ item_id, quantity }) => `${quantity} ${item_id}`).join(' + ') : ''

const summarizeEntry = (entry: CatalogEntry): string => {
  const fields = entry as unknown as Json
  return [
    `${entry.id}: ${entry.name}`,
    ...LIST_FIELDS.filter(key => fields[key] !== undefined && fields[key] !== '').map(key => `${key} ${fields[key]}`),
    ...(fields.inputs ? [`${formatItems(fields.inputs)} -> ${formatItems(fields.outputs)}`] : []),
  ].join(' | ')
}

/** The server's own help page for a tool. It covers every action, with notes that the lib's command list lacks. */
const fetchHelp = ({ account, serverUrl, tool }: { account: Account; serverUrl: string; tool: string }): Promise<string> =>
  share(`${serverUrl} ${account.welcome?.version} help ${tool}`, async () => String((await account.query(tool, 'help')).result))

/** Help for one command, or for a whole tool. Uses the server's help page when the agent is logged in. */
export const getHelp = async ({ account, serverUrl, name }: { account: Account | null; serverUrl: string; name: string }): Promise<string> => {
  const tool = commands.find(def => def.tool === name.replace(/\/help$/, ''))?.tool
  if (tool && account) return fetchHelp({ account, serverUrl, tool })
  const def = resolveCommand(name)
  if (typeof def === 'string') return def
  const local = describeCommand(name)
  if (!account) return local
  const help = await fetchHelp({ account, serverUrl, tool: def.tool }).catch(() => '')
  const section = help.split(/^## /m).find(part => part.split('\n')[0].trim() === def.action)
  return section ? `${local.split('\n')[0]}\n${section.split('\n').slice(1).join('\n').trimEnd()}` : local
}

/** How to pick a playstyle, name and empire, from the server's maintained skill guide. A new player can't call get_guide yet. */
export const fetchNewPlayerGuide = async (serverUrl: string): Promise<string> => {
  const text = await share(`${serverUrl} skill.md`, async () => {
    const res = await fetch(`${serverUrl.replace(/\/$/, '')}/skill.md`, { signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`GET skill.md -> ${res.status}`)
    return res.text()
  }).catch(() => '')
  return text.match(/^### Then Do Everything Else Yourself\n(?:\s*Based on their answer.*\n)?([\s\S]*?)(?=^\d+\. \*\*Register|^#{2,3} )/m)?.[1].trim() ?? ''
}

// --- Commands ---

export type CommandResult = { result?: unknown; structuredContent?: unknown; error?: { code: string; message: string }; text: string }

/** Guides change only with a release, so all agents share them. The full map is 240 KB on the wire, so one agent rereads it at most every 10 minutes. */
const sendShared = ({ account, def, args = {}, serverUrl }: { account: Account; def: ActionDef; args?: Json; serverUrl: string }) => {
  const send = () => account.send(def.tool, def.action, args)
  const name = `${def.tool}/${def.action}`
  const isBare = Object.keys(args).length === 0
  if (name === 'spacemolt/get_guide') return share(`${serverUrl} ${account.welcome?.version} ${name} ${JSON.stringify(args)}`, send)
  if (name === 'spacemolt/get_map' && isBare) return share(`${serverUrl} ${account.player?.id} ${name}`, send, HOUR / 6)
  return send()
}

/** Runs a command. `text` is what the model reads; the rest is the raw data for the UI. */
export const runCommand = async ({ account, serverUrl, name, args }: { account: Account; serverUrl: string; name: string; args?: Json }): Promise<CommandResult> => {
  const fail = (code: string, message: string, note = '') =>
    ({ error: { code, message }, text: [`Error: [${code}] ${message}`, note].filter(Boolean).join('\n') })
  if (name.endsWith('/help')) {
    const text = await getHelp({ account, serverUrl, name })
    return { result: text, text }
  }
  const def = resolveCommand(name)
  if (typeof def === 'string') return fail('unknown_command', def)
  const before = { ...account.state } as Json
  try {
    const res = await sendShared({ account, def, args, serverUrl })
    if ('delta' in res) {
      const delta = res.delta as unknown as Json
      return { result: { tick: res.tick, ...delta }, text: formatMutation({ delta, before, tick: res.tick }) }
    }
    const { result, structuredContent } = res
    return { result, structuredContent, text: isRecord(result) || Array.isArray(result) ? toYaml(result) : String(result) }
  } catch (err) {
    // A refused action or repeated read still tells the model where it stands.
    const state = formatState(account.state as Json, account.currentTick)
    return err instanceof SpacemoltError
      ? fail(err.code, err.message, state)
      : fail('error', err instanceof Error ? err.message : String(err), state)
  }
}
