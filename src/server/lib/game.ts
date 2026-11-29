import { Account, ACTIONS, ClerkSource, SpacemoltError, type ActionDef, type AuthCredentials } from '@spacemolt/lib'
import type { Profile } from '../../shared/types'
import { getPreference } from './db'

/** Admiral owns login and registration, so the agent never sees these actions. */
const HIDDEN_TOOLS = new Set(['spacemolt_auth'])

const commands = Object.values(ACTIONS).filter(def => !HIDDEN_TOOLS.has(def.tool))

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

/** One line per tool, for the system prompt. Parameters come from command_help. */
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

export type CommandResult = { result?: unknown; structuredContent?: unknown; error?: { code: string; message: string } }

/** Runs a command and converts lib results and errors to one shape. */
export const runCommand = async ({ account, name, args }: { account: Account; name: string; args?: Record<string, unknown> }): Promise<CommandResult> => {
  const def = resolveCommand(name)
  if (typeof def === 'string') return { error: { code: 'unknown_command', message: def } }
  try {
    const res = await account.send(def.tool, def.action, args)
    return 'delta' in res
      // Message and details first: a long delta is truncated for the LLM from the end.
      ? { result: { tick: res.tick, message: res.delta.message, details: res.delta.details, ...res.delta } }
      : { result: res.result, structuredContent: res.structuredContent }
  } catch (err) {
    return err instanceof SpacemoltError
      ? { error: { code: err.code, message: err.message } }
      : { error: { code: 'error', message: err instanceof Error ? err.message : String(err) } }
  }
}
