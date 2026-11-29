import { describe, it, expect } from 'bun:test'
import { executeTool, type LogFn } from './tools'
import { resolveCommand, describeCommand, formatCommandList } from './game'
import type { GameSession } from './tools'

function mockGame(result: unknown = { message: 'ok' }): GameSession {
  return {
    run: async () => ({ result }),
    register: async (username) => `Registered as ${username}`,
  }
}

function captureLog(): { entries: { type: string; summary: string }[]; fn: LogFn } {
  const entries: { type: string; summary: string }[] = []
  const fn: LogFn = (type, summary) => { entries.push({ type, summary }) }
  return { entries, fn }
}

function makeCtx(log: LogFn) {
  return {
    game: mockGame(),
    profileId: 'test-profile',
    log,
    todo: '',
  }
}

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

describe('plain-text result passes through to LLM without YAML wrapping', () => {
  function makeCtxWith(game: GameSession, fn: LogFn) {
    return { game, profileId: 'test-profile', log: fn, todo: '' }
  }

  it('plain string result reaches the LLM verbatim', async () => {
    const text = "Captain's log entry 0 of 20:\n"
    const { fn } = captureLog()
    const out = await executeTool(
      'captains_log_list', {},
      makeCtxWith(mockGame(text), fn),
    )
    expect(out).toBe(text)
    expect(out).not.toContain('text:')
    expect(out).not.toMatch(/\\n/)
  })

  it('multi-line status text preserves real newlines (not \\n escapes)', async () => {
    const status = 'NovaClaw [nebula] | 13,000cr | GSC-0039\nShip: Appraisal | Hull: 85/85'
    const { fn } = captureLog()
    const out = await executeTool(
      'get_status', {},
      makeCtxWith(mockGame(status), fn),
    )
    expect(out).toBe(status)
    expect(out.split('\n').length).toBe(2)
    expect(out).not.toContain('text:')
  })

  it('regression guard: {text: "..."} wrapper would re-introduce YAML escaping', async () => {
    // This is the SHAPE the parser used to produce before the fix. If anyone
    // restores the old wrapping in parseToolResult, this test documents what
    // the LLM would see: a YAML-keyed string with newlines escaped to \n.
    const text = "Captain's log entry 0 of 20:\n"
    const { fn } = captureLog()
    const out = await executeTool(
      'captains_log_list', {},
      makeCtxWith(mockGame({ text }), fn),
    )
    expect(out).toContain('text:')
    expect(out).toMatch(/\\n/)  // newline got escaped, not passed through
    expect(out).not.toBe(text)
  })

  it('structured object (mutation case) still flows through jsonToYaml', async () => {
    // Mining mutations return structuredContent objects with real fields; the
    // fix should NOT change this path. Verify YAML rendering is still applied.
    const mineResult = { quantity: 2, resource_name: 'Copper Ore', remaining: 99992 }
    const { fn } = captureLog()
    const out = await executeTool(
      'mine', {},
      makeCtxWith(mockGame(mineResult), fn),
    )
    expect(out).toContain('quantity: 2')
    expect(out).toContain('resource_name: Copper Ore')
    expect(out).toContain('remaining: 99992')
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

  it('describes params for command_help', () => {
    expect(describeCommand('spacemolt/get_guide')).toContain('id?:')
  })
})

describe('local register tool', () => {
  it('calls the game session register, not the server command path', async () => {
    const { fn } = captureLog()
    const out = await executeTool('register', { username: 'Nova', empire: 'nebula' }, makeCtx(fn))
    expect(out).toBe('Registered as Nova')
  })
})
