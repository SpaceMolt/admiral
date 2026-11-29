import { Type, StringEnum } from '@mariozechner/pi-ai'
import type { Tool } from '@mariozechner/pi-ai'
import { describeCommand, type CommandResult } from './game'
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
    description: 'Show the parameters of a game command.',
    parameters: Type.Object({
      command: Type.String({ description: 'The command as "tool/action"' }),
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
    description: 'Update your local TODO list to track goals and progress.',
    parameters: Type.Object({
      content: Type.String({ description: 'Full TODO list content (replaces existing)' }),
    }),
  },
  {
    name: 'read_todo',
    description: 'Read your current TODO list.',
    parameters: Type.Object({}),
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

const LOCAL_TOOLS = new Set(['command_help', 'register', 'update_todo', 'read_todo', 'status_log'])

const MAX_RESULT_CHARS = 4000

export type LogFn = (type: string, summary: string, detail?: string) => void

/** What the tools need from the agent's game session. */
export interface GameSession {
  run: (command: string, args?: Record<string, unknown>) => Promise<CommandResult & { notifications?: unknown[] }>
  register: (username: string, empire: string) => Promise<string>
}

interface ToolContext {
  game: GameSession
  profileId: string
  log: LogFn
  todo: string
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  reason?: string,
): Promise<string> {
  // Defense in depth: callers should already have validated the name, but
  // guard here too so a malformed LLM tool call never reaches dispatch.
  if (typeof name !== 'string' || !name.trim()) {
    const errMsg = 'Error: LLM produced malformed tool call with empty name - skipping'
    ctx.log('error', errMsg)
    return errMsg
  }
  // Normalize args to an object so downstream code can rely on Object.keys/entries.
  if (!args || typeof args !== 'object') {
    args = {}
  }
  if (LOCAL_TOOLS.has(name)) {
    ctx.log('tool_call', `${name}(${formatArgs(args)})`)
    return executeLocalTool(name, args, ctx)
  }

  let command: string
  let commandArgs: Record<string, unknown> | undefined
  if (name === 'game') {
    command = String(args.command || '')
    commandArgs = args.args as Record<string, unknown> | undefined
    if (!command) return "Error: missing 'command' argument"
  } else {
    command = name
    commandArgs = Object.keys(args).length > 0 ? args : undefined
  }

  const fmtArgs = commandArgs ? formatArgs(commandArgs) : ''
  ctx.log('tool_call', `game(${command}${fmtArgs ? ', ' + fmtArgs : ''})`)

  try {
    const resp = await ctx.game.run(command, commandArgs && Object.keys(commandArgs).length > 0 ? commandArgs : undefined)

    if (resp.error) {
      const errMsg = `Error: [${resp.error.code}] ${resp.error.message}`
      ctx.log('tool_result', errMsg)
      return errMsg
    }

    const result = formatToolResult(command, resp.result, resp.notifications)
    ctx.log('tool_result', truncate(result, 200), result)
    return truncateResult(result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const errMsg = `Error executing ${command}: ${msg}`
    ctx.log('error', errMsg)
    return errMsg
  }
}

async function executeLocalTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  switch (name) {
    case 'command_help':
      return describeCommand(String(args.command ?? ''))
    case 'register': {
      try {
        return await ctx.game.register(String(args.username ?? ''), String(args.empire ?? ''))
      } catch (err) {
        const msg = `Registration failed: ${err instanceof Error ? err.message : String(err)}`
        ctx.log('error', msg)
        return msg
      }
    }
    case 'update_todo': {
      ctx.todo = String(args.content)
      updateProfile(ctx.profileId, { todo: ctx.todo })
      ctx.log('system', 'TODO list updated')
      return 'TODO list updated.'
    }
    case 'read_todo': {
      return ctx.todo || '(empty TODO list)'
    }
    case 'status_log': {
      ctx.log('system', `[${args.category}] ${args.message}`)
      return 'Logged.'
    }
    default:
      return `Unknown local tool: ${name}`
  }
}

function truncateResult(text: string): string {
  if (text.length <= MAX_RESULT_CHARS) return text
  return text.slice(0, MAX_RESULT_CHARS) + '\n\n... (truncated)'
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return text.slice(0, max - 3) + '...'
}

const REDACTED_KEYS = new Set(['password', 'token', 'secret', 'api_key'])

function formatArgs(args: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue
    if (REDACTED_KEYS.has(key)) { parts.push(`${key}=XXX`); continue }
    const str = typeof value === 'string' ? value : JSON.stringify(value)
    const t = str.length > 60 ? str.slice(0, 57) + '...' : str
    parts.push(`${key}=${t}`)
  }
  return parts.join(' ')
}

function formatToolResult(name: string, result: unknown, notifications?: unknown[]): string {
  const events = (notifications ?? []).map(n => `  > ${String(n)}`)
  const body = typeof result === 'string' ? result : jsonToYaml(result)
  return events.length ? ['Notifications:', ...events, '', body].join('\n') : body
}

/** One line for a server push frame ({ type: msg_type, payload }). */
export function summarizeEvent({ type = 'event', payload }: { type?: string; payload?: unknown }): string {
  const data = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  if (type === 'chat_message') {
    const { channel = '?', sender = 'Unknown', content = '' } = data as Record<string, string>
    if (sender === '[ADMIN]') return `[BROADCAST] ${content}`
    if (channel === 'private') return `[DM from ${sender}] ${content}`
    return `[CHAT ${channel.toUpperCase()}] ${sender}: ${content}`
  }
  const text = typeof payload === 'string' ? payload : (data.message as string) || (data.content as string) || JSON.stringify(payload ?? {})
  return `[${type.toUpperCase()}] ${truncate(text, 300)}`
}

function jsonToYaml(value: unknown, indent: number = 0): string {
  const pad = '  '.repeat(indent)

  if (value === null || value === undefined) return `${pad}~`
  if (typeof value === 'boolean') return `${pad}${value}`
  if (typeof value === 'number') return `${pad}${value}`
  if (typeof value === 'string') {
    if (
      value === '' || value === 'true' || value === 'false' ||
      value === 'null' || value === '~' ||
      value.includes('\n') || value.includes(': ') ||
      value.startsWith('{') || value.startsWith('[') ||
      value.startsWith("'") || value.startsWith('"') ||
      value.startsWith('#') || /^[\d.e+-]+$/i.test(value)
    ) {
      return `${pad}"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`
    }
    return `${pad}${value}`
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]`
    if (value.every(v => v === null || typeof v !== 'object')) {
      const items = value.map(v => {
        if (typeof v === 'string') return `"${v.replace(/"/g, '\\"')}"`
        return String(v ?? '~')
      })
      const oneLine = `${pad}[${items.join(', ')}]`
      if (oneLine.length < 120) return oneLine
    }
    const lines: string[] = []
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        lines.push(`${pad}- ${jsonToYaml(item, indent + 1).trimStart()}`)
      } else {
        lines.push(`${pad}- ${jsonToYaml(item, 0).trimStart()}`)
      }
    }
    return lines.join('\n')
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length === 0) return `${pad}{}`
    const lines: string[] = []
    for (const [key, val] of entries) {
      if (val !== null && typeof val === 'object') {
        lines.push(`${pad}${key}:`)
        lines.push(jsonToYaml(val, indent + 1))
      } else {
        lines.push(`${pad}${key}: ${jsonToYaml(val, 0).trimStart()}`)
      }
    }
    return lines.join('\n')
  }

  return `${pad}${String(value)}`
}
