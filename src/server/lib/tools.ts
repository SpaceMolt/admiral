import { StringEnum, type Tool } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { CATALOG_TYPES } from './game'
import { formatEvents, page, searchText, truncate } from './format'
import { updateProfile } from './db'

// --- Tool Definitions ---

export const allTools: Tool[] = [
  {
    name: 'game',
    description: 'Run a SpaceMolt game command. See the system prompt for the command list.',
    parameters: Type.Object({
      command: Type.String({ description: 'The command as "tool/action" (e.g. spacemolt/mine, spacemolt_market/view_market). A bare action works when only one tool has it.' }),
      args: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: 'Command arguments as key-value pairs' })),
    }),
  },
  {
    name: 'command_help',
    description: "Show the game's help for one command (parameters, rules, limits), or for every command of a tool.",
    parameters: Type.Object({
      command: Type.String({ description: 'The command as "tool/action", or a tool name such as spacemolt_battle' }),
    }),
  },
  {
    name: 'catalog',
    description: 'Look up game reference data in a local copy: costs no tick and no server call. A search matches every field, so recipes with search="iron_ore" finds each recipe that uses or makes it.',
    parameters: Type.Object({
      type: StringEnum([...CATALOG_TYPES]),
      id: Type.Optional(Type.String({ description: 'Exact id: shows the full entry' })),
      search: Type.Optional(Type.String({ description: 'Text to find: lists the matching entries' })),
    }),
  },
  {
    name: 'read_more',
    description: 'Read another part of a long result, or find lines in it. Costs no game call. Only the last 10 long results are kept.',
    parameters: Type.Object({
      id: Type.String({ description: 'The result id from the note at the end of a long result' }),
      offset: Type.Optional(Type.Number({ description: 'Character offset to read from' })),
      search: Type.Optional(Type.String({ description: 'Show only the lines that contain this text' })),
    }),
  },
  {
    name: 'register',
    description: 'Register a new SpaceMolt player. Admiral saves the credentials for you.',
    parameters: Type.Object({
      username: Type.String({ description: 'Unique username, 3-24 characters' }),
      empire: StringEnum(['solarian', 'voidborn', 'crimson', 'nebula', 'outerrim'], { description: 'Starting empire' }),
    }),
  },
  {
    name: 'update_todo',
    description: 'Replace your TODO list. It survives restarts and context cleanup, so keep goals, plans and key facts in it.',
    parameters: Type.Object({
      content: Type.String({ description: 'Full TODO list content (replaces existing)' }),
    }),
  },
  {
    name: 'status_log',
    description: 'Log a status message visible to the human watching.',
    parameters: Type.Object({
      category: StringEnum(['mining', 'travel', 'combat', 'trade', 'chat', 'info', 'craft', 'faction', 'mission', 'setup'], {
        description: 'Message category',
      }),
      message: Type.String({ description: 'Status message' }),
    }),
  },
]

const LOCAL_TOOLS = new Set(allTools.map(({ name }) => name).filter(name => name !== 'game'))

const MAX_STORED_RESULTS = 10

export type LogFn = (type: string, summary: string, detail?: string) => void

/** What the tools need from the agent's game session. */
export interface GameSession {
  run: (command: string, args?: Record<string, unknown>) => Promise<{ text: string; error?: unknown }>
  help: (command: string) => Promise<string>
  catalog: (query: { type: string; id?: string; search?: string }) => Promise<string>
  register: (username: string, empire: string) => Promise<string>
  /** Takes the server pushes that the model has not seen yet. */
  takeEvents: () => string[]
}

export interface ToolContext {
  game: GameSession
  profileId: string
  log: LogFn
  /** Long results by id, for read_more. */
  results: Map<string, string>
  /** Characters of one result that the model sees at a time. */
  pageSize: number
}

export type ToolResult = { text: string; isError: boolean }

const ok = (text: string): ToolResult => ({ text, isError: text.startsWith('Error') })

const describeError = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** Shows the first page of a result and keeps the whole text for read_more when it is longer. */
const paginate = (text: string, { results, pageSize }: ToolContext): string => {
  if (text.length <= pageSize) return text
  const id = `r${Math.max(0, ...[...results.keys()].map(key => Number(key.slice(1)))) + 1}`
  results.set(id, text)
  const [oldest] = results.keys()
  if (results.size > MAX_STORED_RESULTS) results.delete(oldest)
  return page({ id, text, size: pageSize })
}

export async function executeTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (LOCAL_TOOLS.has(name)) {
    ctx.log('tool_call', `${name}(${formatArgs(args)})`)
    const result = await executeLocalTool(name, args, ctx).then(ok, err => ({ text: `Error: ${describeError(err)}`, isError: true }))
    if (result.isError) ctx.log('error', truncate(result.text, 200), result.text)
    return result
  }

  // Models sometimes call a game command as if it were a tool.
  const { command, args: commandArgs } = name === 'game' ? args : { command: name, args }
  if (typeof command !== 'string' || !command) return ok("Error: missing 'command' argument")
  const params = parseArgs(commandArgs)
  // The game's own help text says spacemolt_catalog. Answer it from the local copy.
  if (/^(spacemolt_)?catalog(\/|$)/.test(command)) return executeTool('catalog', params, ctx)

  const fmtArgs = formatArgs(params)
  ctx.log('tool_call', `game(${command}${fmtArgs ? `, ${fmtArgs}` : ''})`)

  const { text, error } = await ctx.game.run(command, params)
    .catch(err => ({ text: `Error executing ${command}: ${describeError(err)}`, error: err }))
  ctx.log('tool_result', truncate(text, 200), text)
  // Events go last, so they never push the result itself off the page.
  return { text: [paginate(text, ctx), formatEvents(ctx.game.takeEvents())].filter(Boolean).join('\n\n'), isError: !!error }
}

/** Some models send args as a JSON string, null or a list. */
const parseArgs = (args: unknown): Record<string, unknown> => {
  if (typeof args === 'string') {
    try { return parseArgs(JSON.parse(args)) } catch { return {} }
  }
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

async function executeLocalTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  const text = (key: string) => (args[key] === undefined || args[key] === null ? '' : String(args[key]))
  switch (name) {
    case 'command_help':
      return paginate(await ctx.game.help(text('command')), ctx)
    case 'catalog':
      return paginate(await ctx.game.catalog({ type: text('type'), id: text('id'), search: text('search') }), ctx)
    case 'read_more': {
      const [id, search] = [text('id'), text('search')]
      const stored = ctx.results.get(id)
      if (stored === undefined) return `Error: no stored result "${id}". Run the command again.`
      return search
        ? searchText({ id, text: stored, search, size: ctx.pageSize })
        : page({ id, text: stored, offset: Math.max(0, Math.floor(Number(args.offset) || 0)), size: ctx.pageSize })
    }
    case 'register':
      return ctx.game.register(text('username'), text('empire'))
    case 'update_todo':
      if (typeof args.content !== 'string') return "Error: missing 'content'. The TODO list did not change."
      updateProfile(ctx.profileId, { todo: args.content })
      return 'TODO list updated.'
    case 'status_log':
      ctx.log('system', `[${args.category}] ${args.message}`)
      return 'Logged.'
    default:
      return `Error: unknown tool ${name}`
  }
}

const REDACTED_KEYS = new Set(['password', 'token', 'secret', 'api_key'])

const formatArgs = (args: Record<string, unknown>): string =>
  Object.entries(args)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${REDACTED_KEYS.has(key) ? 'XXX' : truncate(typeof value === 'string' ? value : JSON.stringify(value), 60)}`)
    .join(' ')
