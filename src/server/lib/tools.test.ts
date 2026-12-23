import { describe, it, expect } from 'bun:test'
import { executeTool, type LogFn, type ToolContext } from './tools'
import { resolveCommand, describeCommand, formatCommandList } from './game'
import type { GameSession } from './tools'

const mockGame = (text = 'ok', events: string[] = []): GameSession => ({
  run: async () => ({ text }),
  help: async name => `help for ${name}`,
  catalog: async ({ type, search }) => `${type} ${search}`,
  register: async username => `Registered as ${username}`,
  takeEvents: () => events,
})

function captureLog(): { entries: { type: string; summary: string }[]; fn: LogFn } {
  const entries: { type: string; summary: string }[] = []
  const fn: LogFn = (type, summary) => { entries.push({ type, summary }) }
  return { entries, fn }
}

const makeCtx = (log: LogFn, game = mockGame()): ToolContext =>
  ({ game, profileId: 'test-profile', log, results: new Map(), pageSize: 2000 })

describe('tool call log formatting — no trailing ", )"', () => {
  it('game command with no args field', async () => {
    const { entries, fn } = captureLog()
    await executeTool('game', { command: 'travel' }, makeCtx(fn))
    const tc = entries.find(e => e.type === 'tool_call')!
    expect(tc.summary).toBe('game(travel)')
  })

  it('game command with empty args object', async () => {
    const { entries, fn } = captureLog()
    await executeTool('game', { command: 'travel', args: {} }, makeCtx(fn))
    const tc = entries.find(e => e.type === 'tool_call')!
    expect(tc.summary).toBe('game(travel)')
  })

  it('game command with args=undefined', async () => {
    const { entries, fn } = captureLog()
    await executeTool('game', { command: 'mine', args: undefined }, makeCtx(fn))
    const tc = entries.find(e => e.type === 'tool_call')!
    expect(tc.summary).toBe('game(mine)')
  })

  it('game command with args=null', async () => {
    const { entries, fn } = captureLog()
    await executeTool('game', { command: 'mine', args: null }, makeCtx(fn))
    const tc = entries.find(e => e.type === 'tool_call')!
    expect(tc.summary).toBe('game(mine)')
  })

  it('game command with args containing only undefined values', async () => {
    const { entries, fn } = captureLog()
    await executeTool('game', { command: 'mine', args: { target: undefined } }, makeCtx(fn))
    const tc = entries.find(e => e.type === 'tool_call')!
    expect(tc.summary).toBe('game(mine)')
  })

  it('game command with args containing only null values', async () => {
    const { entries, fn } = captureLog()
    await executeTool('game', { command: 'mine', args: { target: null } }, makeCtx(fn))
    const tc = entries.find(e => e.type === 'tool_call')!
    expect(tc.summary).toBe('game(mine)')
  })

  it('game command with valid args', async () => {
    const { entries, fn } = captureLog()
    await executeTool('game', { command: 'travel', args: { target_system: 'Sol' } }, makeCtx(fn))
    const tc = entries.find(e => e.type === 'tool_call')!
    expect(tc.summary).toBe('game(travel, target_system=Sol)')
  })

  it('game command with args=[]', async () => {
    const { entries, fn } = captureLog()
    await executeTool('game', { command: 'mine', args: [] as any }, makeCtx(fn))
    const tc = entries.find(e => e.type === 'tool_call')!
    expect(tc.summary).toBe('game(mine)')
  })

  it('direct tool call with no args', async () => {
    const { entries, fn } = captureLog()
    await executeTool('mine', {}, makeCtx(fn))
    const tc = entries.find(e => e.type === 'tool_call')!
    expect(tc.summary).toBe('game(mine)')
  })

  it('direct tool call with args', async () => {
    const { entries, fn } = captureLog()
    await executeTool('travel', { target_system: 'Sol' }, makeCtx(fn))
    const tc = entries.find(e => e.type === 'tool_call')!
    expect(tc.summary).toBe('game(travel, target_system=Sol)')
  })

  it('never produces ", )" for any edge case input', async () => {
    const cases: [string, Record<string, unknown>][] = [
      ['game', { command: 'mine' }],
      ['game', { command: 'mine', args: {} }],
      ['game', { command: 'mine', args: undefined } as any],
      ['game', { command: 'mine', args: null } as any],
      ['game', { command: 'mine', args: [] } as any],
      ['game', { command: 'mine', args: false } as any],
      ['game', { command: 'mine', args: 0 } as any],
      ['game', { command: 'mine', args: '' } as any],
      ['game', { command: 'travel', args: { target: '' } }],
      ['mine', {}],
      ['get_status', {}],
    ]
    for (const [name, args] of cases) {
      const { entries, fn } = captureLog()
      await executeTool(name, args, makeCtx(fn))
      const tc = entries.find(e => e.type === 'tool_call')
      expect(tc).toBeDefined()
      expect(tc!.summary).not.toContain(', )')
    }
  })
})

describe('results the model sees', () => {
  const long = `# Guide\n${'intro line\n'.repeat(150)}## Fuel\n${'fuel line\n'.repeat(150)}## Selling\nsell iron here\n`

  it('passes the server text through unchanged', async () => {
    const text = 'NovaClaw [nebula] | 13,000cr\nShip: Appraisal'
    expect(await executeTool('get_status', {}, makeCtx(captureLog().fn, mockGame(text)))).toEqual({ text, isError: false })
  })

  it('puts events after the result, so they cannot push it off the page', async () => {
    const events = Array.from({ length: 50 }, (_, i) => `event ${i} ${'x'.repeat(250)}`)
    const { text } = await executeTool('mine', {}, makeCtx(captureLog().fn, mockGame('mined 3 iron', events)))
    expect(text.startsWith('mined 3 iron')).toBe(true)
    expect(text).toContain('30 older events not shown')
    expect(text).toContain('event 49')
  })

  it('reads every character of a long result through read_more', async () => {
    const ctx = makeCtx(captureLog().fn, mockGame(long))
    let { text } = await executeTool('get_guide', {}, ctx)
    expect(text).toContain('Later sections: Selling')
    let body = ''
    for (let next: string | undefined = '0'; next;) {
      ({ text } = await executeTool('read_more', { id: 'r1', offset: Number(next) }, ctx))
      body += text.split('\n\n[')[0] + '\n'
      next = text.match(/offset=(\d+)/)?.[1]
    }
    expect(body).toBe(long)
  })

  it('finds lines in a stored result', async () => {
    const ctx = makeCtx(captureLog().fn, mockGame(long))
    await executeTool('get_guide', {}, ctx)
    const { text } = await executeTool('read_more', { id: 'r1', search: 'IRON' }, ctx)
    expect(text).toContain('sell iron here')
    expect((await executeTool('read_more', { id: 'r9' }, ctx)).isError).toBe(true)
  })

  it('keeps only the newest 10 long results', async () => {
    const ctx = makeCtx(captureLog().fn, mockGame(long))
    for (let i = 0; i < 12; i++) await executeTool('get_guide', {}, ctx)
    expect([...ctx.results.keys()]).toEqual(Array.from({ length: 10 }, (_, i) => `r${i + 3}`))
  })

  it('answers the server catalog command from the local copy', async () => {
    const { text } = await executeTool('game', { command: 'spacemolt_catalog', args: { type: 'items', search: 'iron' } }, makeCtx(captureLog().fn))
    expect(text).toBe('items iron')
  })

  it('accepts args sent as a JSON string', async () => {
    const { entries, fn } = captureLog()
    await executeTool('game', { command: 'travel', args: '{"id":"main_belt"}' }, makeCtx(fn))
    expect(entries[0].summary).toBe('game(travel, id=main_belt)')
  })

  it('does not erase the TODO list when content is missing', async () => {
    expect((await executeTool('update_todo', {}, makeCtx(captureLog().fn))).isError).toBe(true)
  })

  it('reports a failed registration as an error', async () => {
    const game = { ...mockGame(), register: async () => { throw new Error('name taken') } }
    expect(await executeTool('register', {}, makeCtx(captureLog().fn, game))).toEqual({ text: 'Error: name taken', isError: true })
  })
})

describe('command resolution against the @spacemolt/lib command list', () => {
  it('resolves tool/action names', () => {
    expect(resolveCommand('spacemolt_market/view_market')).toMatchObject({ tool: 'spacemolt_market', action: 'view_market' })
  })

  it('resolves a bare action that only one tool has', () => {
    expect(resolveCommand('view_market')).toMatchObject({ tool: 'spacemolt_market' })
  })

  it('prefers the core spacemolt tool for a shared action name', () => {
    expect(resolveCommand('sell')).toMatchObject({ tool: 'spacemolt', action: 'sell' })
  })

  it('lists the choices for an ambiguous name outside the core tool', () => {
    const res = resolveCommand('create_sell_order')
    expect(typeof res).toBe('string')
    expect(res).toContain('spacemolt_market/create_sell_order')
  })

  it('hides the auth tool, because Admiral handles login', () => {
    expect(typeof resolveCommand('spacemolt_auth/login')).toBe('string')
    expect(formatCommandList()).not.toContain('spacemolt_auth')
  })

  it('hides commands that do not work over WebSocket', () => {
    expect(typeof resolveCommand('spacemolt/get_notifications')).toBe('string')
  })

  it('describes params for command_help', () => {
    expect(describeCommand('spacemolt/get_guide')).toContain('id?:')
  })
})

describe('local register tool', () => {
  it('calls the game session register, not the server command path', async () => {
    const { fn } = captureLog()
    const out = await executeTool('register', { username: 'Nova', empire: 'nebula' }, makeCtx(fn))
    expect(out).toEqual({ text: 'Registered as Nova', isError: false })
  })
})
