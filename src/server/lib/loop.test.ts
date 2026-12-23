import { describe, expect, it } from 'bun:test'
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type AssistantMessage, type Message } from '@earendil-works/pi-ai'
import { compactContext, findRecentStart, messageText, type Conversation } from './context'
import { runAgentTurn } from './loop'
import { models } from './model'
import type { ToolContext } from './tools'

let count = 0

const setup = ({ contextWindow = 100_000, text = 'ok' } = {}) => {
  const faux = fauxProvider({ provider: `faux-${count++}`, models: [{ id: 'm', contextWindow, maxTokens: 1000 }] })
  models.setProvider(faux.provider)
  const logs: { type: string; summary: string; detail?: string }[] = []
  const calls: string[] = []
  const tools: ToolContext = {
    game: {
      run: async command => { calls.push(command); return { text } },
      help: async () => '', catalog: async () => '', register: async () => '', takeEvents: () => [],
    },
    profileId: 'p', log: (type, summary, detail) => logs.push({ type, summary, detail }),
    results: new Map(), pageSize: 2000,
  }
  const conversation: Conversation = {
    context: { systemPrompt: 's', messages: [{ role: 'user', content: 'start', timestamp: 0 }], tools: [] },
    summary: '', counted: { tokens: 0, messages: 0 }, brief: summary => `BRIEF ${summary}`,
  }
  const controller = new AbortController()
  const options = { model: faux.getModel(), conversation, tools, signal: controller.signal, retryDelayMs: 1 }
  return { faux, logs, calls, conversation, controller, options, tools }
}

const callGame = (command: string) => fauxToolCall('game', { command })
const act = (...commands: string[]) => fauxAssistantMessage(commands.map(callGame), { stopReason: 'toolUse' })
const fail = (errorMessage: string) => fauxAssistantMessage([], { stopReason: 'error', errorMessage })

const round = (i: number, size: number): Message[] => [
  { ...act('mine'), content: [{ type: 'text', text: `step ${i}` }, { ...callGame('mine'), id: `c${i}` }] } as AssistantMessage,
  { role: 'toolResult', toolCallId: `c${i}`, toolName: 'game', content: [{ type: 'text', text: `${i} ${'x'.repeat(size)}` }], isError: false, timestamp: 0 },
]

/** Providers reject a history where a tool call and its result are separated. */
const expectPaired = (messages: Message[]) => {
  const calls = messages.flatMap(m => (m.role === 'assistant' ? m.content.filter(b => b.type === 'toolCall').map(b => b.id) : []))
  const results = messages.flatMap(m => (m.role === 'toolResult' ? [m.toolCallId] : []))
  expect(results).toEqual(calls)
}

describe('runAgentTurn', () => {
  it('runs tools until the model stops calling them', async () => {
    const { faux, options, calls, conversation } = setup()
    faux.setResponses([act('undock', 'mine'), fauxAssistantMessage([fauxText('done')])])
    expect(await runAgentTurn(options)).toBe('done')
    expect(calls).toEqual(['undock', 'mine'])
    expectPaired(conversation.context.messages)
  })

  it('answers every tool call after an interrupt', async () => {
    const { faux, options, calls, conversation, controller, tools } = setup()
    tools.game.run = async command => { calls.push(command); controller.abort(); return { text: 'ok' } }
    faux.setResponses([act('undock', 'mine', 'dock')])
    expect(await runAgentTurn(options)).toBe('interrupted')
    expect(calls).toEqual(['undock'])
    expectPaired(conversation.context.messages)
  })

  it('does not log an interrupt as an LLM error', async () => {
    const { faux, options, logs, controller } = setup()
    faux.setResponses([() => { controller.abort(); return fauxAssistantMessage([fauxText('x')]) }])
    expect(await runAgentTurn(options)).toBe('interrupted')
    expect(logs.filter(({ type }) => type === 'error')).toEqual([])
  })

  it('retries a temporary error, and gives up at once on a wrong key', async () => {
    const first = setup()
    first.faux.setResponses([fail('503 service unavailable'), fauxAssistantMessage([fauxText('ok')])])
    expect(await runAgentTurn(first.options)).toBe('done')

    const second = setup()
    second.faux.setResponses([fail('401 invalid x-api-key'), fauxAssistantMessage([fauxText('ok')])])
    expect(await runAgentTurn(second.options)).toBe('failed')
    expect(second.faux.state.callCount).toBe(1)
  })

  it('spends no tokens while the game connection is down', async () => {
    const { faux, options } = setup()
    expect(await runAgentTurn({ ...options, waitForGame: async () => false })).toBe('interrupted')
    expect(faux.state.callCount).toBe(0)
  })

  it('logs only new messages with each call', async () => {
    const { faux, options, logs } = setup({ text: 'unique-result' })
    faux.setResponses([act('mine'), act('mine'), fauxAssistantMessage([fauxText('done')])])
    await runAgentTurn(options)
    const details = logs.filter(({ type }) => type === 'llm_call').map(({ detail }) => JSON.parse(detail!).newMessages.length)
    expect(details).toEqual([1, 1, 1])
  })

  it('summarizes and retries when the provider says the prompt is too long', async () => {
    const { faux, options, conversation } = setup()
    conversation.context.messages.push(...Array.from({ length: 10 }, (_, i) => round(i, 6000)).flat())
    faux.setResponses([fail('prompt is too long: 200000 tokens > 100000 maximum'), fauxAssistantMessage([fauxText('SUMMARY')]), fauxAssistantMessage([fauxText('done')])])
    expect(await runAgentTurn(options)).toBe('done')
    expect(messageText(conversation.context.messages[0])).toBe('BRIEF SUMMARY')
    expectPaired(conversation.context.messages)
  })
})

describe('replies that are not usable', () => {
  it('does not run a call that was cut off or malformed', async () => {
    const { faux, options, calls, conversation } = setup()
    const malformed = { ...callGame('mine'), arguments: {}, argumentsError: 'invalid JSON' }
    faux.setResponses([
      fauxAssistantMessage([callGame('mine')], { stopReason: 'length' }),
      fauxAssistantMessage([malformed], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxText('done')]),
    ])
    expect(await runAgentTurn(options)).toBe('done')
    expect(calls).toEqual([])
    expectPaired(conversation.context.messages)
  })

  it('ends the turn when the model has nothing to say', async () => {
    const { faux, options, conversation } = setup()
    faux.setResponses([fauxAssistantMessage([]), fauxAssistantMessage([]), fauxAssistantMessage([])])
    expect(await runAgentTurn(options)).toBe('done')
    expect(messageText(conversation.context.messages.at(-1)!)).toBe('(no reply)')
  })
})

describe('compactContext', () => {
  it('keeps the messages when a summary fails and there is still room', async () => {
    const { faux, options, conversation } = setup({ contextWindow: 40_000 })
    conversation.context.messages.push(...Array.from({ length: 300 }, (_, i) => round(i, 200)).flat())
    const before = conversation.context.messages
    faux.setResponses([fail('429 rate limit')])
    expect(await compactContext(conversation, options)).toContain('Could not summarize')
    expect(conversation.context.messages).toBe(before)
  })

  it('never starts the kept part with a tool result', () => {
    const messages: Message[] = [{ role: 'user', content: 'start', timestamp: 0 }, ...Array.from({ length: 8 }, (_, i) => round(i, 300)).flat()]
    for (let budget = 0; budget < 1200; budget += 50) expect(messages[findRecentStart(messages, budget)].role).toBe('assistant')
  })

  it('clears old results in one long turn without an LLM call', async () => {
    const { faux, options, conversation } = setup({ contextWindow: 20_000 })
    conversation.context.messages.push(...Array.from({ length: 20 }, (_, i) => round(i, 2000)).flat())
    expect(await compactContext(conversation, options)).toContain('Cleared')
    expect(faux.state.callCount).toBe(0)
    const texts = conversation.context.messages.map(messageText)
    expect(texts[1]).toContain('step 0')
    expect(texts[2]).toContain('removed to save space')
    expect(texts.at(-1)).toHaveLength(2003)
    expectPaired(conversation.context.messages)
  })

  it('summarizes when the agent has said too much for clearing to help', async () => {
    const { faux, options, conversation } = setup({ contextWindow: 20_000 })
    conversation.summary = 'OLD'
    conversation.context.messages.push(...Array.from({ length: 200 }, (_, i) => round(i, 200)).flat())
    let prompt = ''
    faux.setResponses([context => { prompt = messageText(context.messages.at(-1)!); return fauxAssistantMessage([fauxText('NEW')]) }])
    expect(await compactContext(conversation, options)).toContain('Summarized')
    expect(prompt).toContain('OLD')
    expect(conversation.summary).toBe('NEW')
    expectPaired(conversation.context.messages)
  })

  it('keeps the messages when the operator interrupts the summary', async () => {
    const { faux, options, conversation, controller } = setup({ contextWindow: 20_000 })
    conversation.context.messages.push(...Array.from({ length: 200 }, (_, i) => round(i, 200)).flat())
    const before = conversation.context.messages
    faux.setResponses([() => { controller.abort(); return fauxAssistantMessage([fauxText('NEW')]) }])
    expect(await compactContext(conversation, options)).toBeNull()
    expect(conversation.context.messages).toBe(before)
    expect(conversation.summary).toBe('')
  })

  it('trusts the provider token count over the estimate', async () => {
    const { options, conversation } = setup()
    conversation.counted = { tokens: 1000, messages: 1 }
    conversation.context.messages[0] = { role: 'user', content: 'x'.repeat(400_000), timestamp: 0 }
    expect(await compactContext(conversation, options)).toBeNull()
  })
})
