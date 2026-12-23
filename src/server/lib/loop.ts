import { isContextOverflow, isRetryableAssistantError, type AssistantMessage, type Model, type ToolCall } from '@earendil-works/pi-ai'
import { compactContext, countTokens, maxOutputTokens, messageText, type Conversation } from './context'
import { models } from './model'
import { executeTool, type ToolContext } from './tools'
import { truncate } from './format'

const DEFAULT_MAX_TOOL_ROUNDS = 30
const MAX_ATTEMPTS = 3
const RETRY_BASE_DELAY = 5000
const DEFAULT_LLM_TIMEOUT_MS = 300_000

export interface TurnOptions {
  model: Model<any>
  apiKey?: string
  conversation: Conversation
  tools: ToolContext
  signal: AbortSignal
  maxToolRounds?: number
  llmTimeoutMs?: number
  budgetRatio?: number
  retryDelayMs?: number
  onActivity?: (activity: string) => void
  /** Waits for the game connection before each round. False ends the turn. */
  waitForGame?: () => Promise<boolean>
}

/** `failed`: the model gave no usable reply. `interrupted`: the operator or a lost connection ended the turn. */
export type TurnOutcome = 'done' | 'failed' | 'interrupted'

export async function runAgentTurn(options: TurnOptions): Promise<TurnOutcome> {
  const { conversation, tools, signal, maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS, onActivity, waitForGame } = options
  const { context } = conversation
  const { log } = tools

  for (let round = 0; round < maxToolRounds; round++) {
    if (waitForGame && !(await waitForGame())) return 'interrupted'
    if (signal.aborted) return 'interrupted'

    const cleanup = await compactContext(conversation, options)
    if (cleanup) log('system', cleanup)

    onActivity?.('Waiting for LLM response...')
    const response = await completeWithRetry(options)
    if (signal.aborted) return 'interrupted'
    if (!response) return 'failed'

    logCall(response, conversation, log)
    context.messages.push(response)
    const { input, output, cacheRead, cacheWrite } = response.usage
    conversation.counted = { tokens: input + output + cacheRead + cacheWrite, messages: context.messages.length }

    const reasoning = describeReasoning(response)
    if (reasoning) log('llm_thought', reasoning)

    const toolCalls = response.content.filter((block): block is ToolCall => block.type === 'toolCall')
    if (toolCalls.length === 0) return 'done'

    for (const call of toolCalls) {
      // Small local models sometimes send a call with no name. Providers reject the history if it stays empty.
      call.name = call.name?.trim() || 'unknown'
      // Every call needs a result, also after an interrupt, or the provider rejects the history.
      onActivity?.(`Executing tool: ${call.name}`)
      // A cut-off call can look complete, and an empty update_todo would erase the list.
      const problem = signal.aborted ? 'the operator interrupted this turn.'
        : response.stopReason === 'length' ? 'your reply hit the output limit, so this call can be incomplete. Send it again, shorter.'
        : call.argumentsError
      const { text, isError } = problem
        ? { text: `Error: not run: ${problem}`, isError: true }
        : await executeTool(call.name, call.arguments ?? {}, tools)
      context.messages.push({
        role: 'toolResult', toolCallId: call.id, toolName: call.name,
        content: [{ type: 'text', text }], isError, timestamp: Date.now(),
      })
    }
  }

  log('system', `Reached max tool rounds (${maxToolRounds}), ending turn`)
  return 'done'
}

/** The model's text, or the end of its thinking when it wrote none. */
const describeReasoning = ({ content }: AssistantMessage): string => {
  const text = content.map(block => (block.type === 'text' ? block.text.trim() : '')).filter(Boolean).join(' ')
  if (text) return text
  return content
    .map(block => (block.type === 'thinking' ? block.thinking : ''))
    .join('\n').split(/[.!?\n]/).map(sentence => sentence.trim()).filter(sentence => sentence.length > 10)
    .slice(-3).join('. ')
}

const formatCount = (count: number) => (count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count))

/** Logs what is new since the last call. The whole context in every entry made the log database grow by gigabytes. */
const logCall = (response: AssistantMessage, { context, counted }: Conversation, log: ToolContext['log']): void => {
  const { model, provider, stopReason, usage } = response
  const { input, output, cacheRead, cacheWrite, cost } = usage
  const inputTotal = input + cacheRead + cacheWrite
  const cached = cacheRead > 0 ? ` (${Math.round((cacheRead / inputTotal) * 100)}% cached)` : ''
  const price = cost.total < 0.001 ? '<$0.001' : `$${cost.total.toFixed(3)}`
  log('llm_call', `${model} | ${formatCount(inputTotal)}${cached}/${formatCount(output)} tokens | ${price} | ${stopReason}`, JSON.stringify({
    model, provider, stopReason, usage,
    messageCount: context.messages.length,
    newMessages: context.messages.slice(counted.messages).map(message => ({ role: message.role, text: messageText(message) })),
    response: messageText(response),
  }, null, 2))
}

/** One model reply, with retries for temporary errors. Null when it gave up. */
async function completeWithRetry(options: TurnOptions): Promise<AssistantMessage | null> {
  const { model, apiKey, conversation, signal, llmTimeoutMs = DEFAULT_LLM_TIMEOUT_MS, retryDelayMs = RETRY_BASE_DELAY } = options
  const { log, profileId } = options.tools

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const timeout = AbortSignal.timeout(llmTimeoutMs)
    const response = await models.complete(model, conversation.context, {
      apiKey, signal: AbortSignal.any([signal, timeout]), maxTokens: maxOutputTokens(model), sessionId: profileId,
    })
    if (signal.aborted) return null
    const failed = response.stopReason === 'error' || response.stopReason === 'aborted' || response.content.length === 0
    if (!failed) return response

    const reason = timeout.aborted ? `no reply within ${llmTimeoutMs / 1000}s` : response.errorMessage || 'empty response'
    log('error', `LLM error (attempt ${attempt}/${MAX_ATTEMPTS}): ${truncate(reason, 300)}`, JSON.stringify({
      model: model.id, contextWindow: model.contextWindow, messageCount: conversation.context.messages.length,
      tokens: countTokens(conversation), error: reason,
    }, null, 2))

    if (isContextOverflow(response, model.contextWindow)) {
      const cleanup = await compactContext(conversation, { ...options, force: true })
      if (cleanup) log('system', cleanup)
      continue
    }
    // A wrong key or an empty balance does not get better in 5 seconds.
    if (response.stopReason === 'error' && !isRetryableAssistantError(response)) return null
    // The model has nothing to say. End the turn, or the same request repeats forever.
    if (attempt === MAX_ATTEMPTS && response.stopReason === 'stop') return { ...response, content: [{ type: 'text', text: '(no reply)' }] }
    if (attempt < MAX_ATTEMPTS) await sleep(retryDelayMs * 2 ** (attempt - 1), signal)
  }
  return null
}

/** Resolves after `ms`, or at once when the signal aborts. */
export const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    if (signal.aborted) return resolve()
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish)
  })
