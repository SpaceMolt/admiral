import type { Context, Message, Model } from '@earendil-works/pi-ai'
import { models } from './model'

/** Share of the model's context window to fill before old messages are cleared or summarized. The UI shows the same default. */
const DEFAULT_CONTEXT_BUDGET = 0.55
/** After a cleanup, the recent messages kept in full fill at most this share of the budget. */
const RECENT_SHARE = 0.4
/** Clearing old results alone is enough when it gets below this share of the budget. */
const CLEARED_SHARE = 0.6
/** Only used for messages that the provider has not counted yet. IDs and numbers tokenize worse than prose. */
const CHARS_PER_TOKEN = 3
const SUMMARY_MAX_TOKENS = 4096
const DEFAULT_SUMMARY_TIMEOUT_MS = 300_000
/** Until the context is this full, a failed summary keeps the messages and the next round tries again. */
const FULL_SHARE = 0.9
const CLEARED = '[Old result removed to save space. Run the command again if you need it.]'

export interface Conversation {
  context: Context
  /** What happened before the messages in `context`. */
  summary: string
  /** The provider's token count for the first `messages` messages, from its last response. */
  counted: { tokens: number; messages: number }
  /** The first message after a cleanup: summary, TODO list and current state. */
  brief: (summary: string) => string
}

export interface CompactOptions {
  model: Model<any>
  apiKey?: string
  signal?: AbortSignal
  budgetRatio?: number
  llmTimeoutMs?: number
  /** The provider refused the request as too long: summarize now, whatever the count says. */
  force?: boolean
}

export const messageText = (message: Message): string =>
  typeof message.content === 'string'
    ? message.content
    : message.content.map(block => {
      if (block.type === 'text') return block.text
      if (block.type === 'thinking') return block.thinking
      if (block.type === 'toolCall') return `${block.name}(${JSON.stringify(block.arguments)})`
      return ''
    }).join('\n')

const estimateTokens = (messages: Message[]): number =>
  Math.ceil(messages.reduce((total, message) => total + messageText(message).length, 0) / CHARS_PER_TOKEN)

export const countTokens = ({ context, counted }: Conversation): number =>
  counted.tokens > 0
    ? counted.tokens + estimateTokens(context.messages.slice(counted.messages))
    : estimateTokens(context.messages) + Math.ceil(((context.systemPrompt ?? '').length + JSON.stringify(context.tools ?? []).length) / CHARS_PER_TOKEN)

/**
 * Index where the recent part starts. A cut before a tool result would separate
 * it from its call, and providers reject that, so the cut is always before an
 * assistant or user message. The last round always stays.
 */
export const findRecentStart = (messages: Message[], maxTokens: number): number => {
  const starts = messages.map((message, i) => ({ message, i })).filter(({ message, i }) => i > 0 && message.role !== 'toolResult').map(({ i }) => i)
  return starts.find(i => estimateTokens(messages.slice(i)) <= maxTokens) ?? starts.at(-1) ?? 0
}

const withResultText = (message: Message, change: (text: string) => string): Message =>
  message.role === 'toolResult' ? { ...message, content: [{ type: 'text', text: change(messageText(message)) }] } : message

const replaceMessages = (conversation: Conversation, messages: Message[]): void => {
  conversation.context.messages = messages
  conversation.counted = { tokens: 0, messages: 0 }
}

/**
 * Keeps the conversation inside its token budget. First it clears old tool
 * results: game data goes stale fast, and the agent's own words stay. If that
 * is not enough, it summarizes everything before the recent messages.
 * Returns what it did, or null when nothing changed.
 */
export const compactContext = async (conversation: Conversation, options: CompactOptions): Promise<string | null> => {
  const { model, budgetRatio = DEFAULT_CONTEXT_BUDGET, force = false, signal } = options
  const budget = Math.floor(model.contextWindow * budgetRatio)
  const tokens = countTokens(conversation)
  if (!force && tokens < budget) return null

  const { messages } = conversation.context
  // A refused prompt proves the estimate wrong, so then keep a share of what is there instead.
  const recentStart = findRecentStart(messages, Math.min(budget, force ? estimateTokens(messages) : Infinity) * RECENT_SHARE)

  const cleared = messages.map((message, i) => i < recentStart && messageText(message).length > 300 ? withResultText(message, () => CLEARED) : message)
  if (!force && tokens - (estimateTokens(messages) - estimateTokens(cleared)) < budget * CLEARED_SHARE) {
    replaceMessages(conversation, cleared)
    return `Cleared old tool results (was ~${tokens} tokens)`
  }

  if (recentStart <= 1) {
    // One round fills the budget. Only shorter results can help.
    if (!force) return null
    replaceMessages(conversation, messages.map(message => withResultText(message, text => text.length > 1000 ? `${text.slice(0, 1000)}\n[Cut to fit the context window.]` : text)))
    return 'Shortened the results of the last round'
  }

  const summary = await summarize({ ...options, messages: messages.slice(1, recentStart), previous: conversation.summary })
  // An interrupted summary is not a failed one: keep the messages and try again next round.
  if (signal?.aborted) return null
  if (!summary && !force && tokens < model.contextWindow * FULL_SHARE) return 'Could not summarize old messages. Trying again next round.'
  conversation.summary = summary ?? `${conversation.summary}\n\n(The summary of later events failed, so they are missing here.)`.trim()
  replaceMessages(conversation, [
    { role: 'user', content: conversation.brief(conversation.summary), timestamp: Date.now() },
    ...messages.slice(recentStart),
  ])
  return `Summarized ${recentStart - 1} old messages (was ~${tokens} tokens)`
}

const LABELS = { system: 'SYSTEM', user: 'INPUT', assistant: 'AGENT', toolResult: 'RESULT' }

const summarize = async ({ model, apiKey, signal, llmTimeoutMs = DEFAULT_SUMMARY_TIMEOUT_MS, messages, previous }: CompactOptions & { messages: Message[]; previous: string }): Promise<string | null> => {
  const transcript = messages.map(message => {
    const text = messageText(message)
    return `[${LABELS[message.role]}] ${message.role === 'toolResult' && text.length > 500 ? `${text.slice(0, 500)}...` : text}`
  }).join('\n')
  const prompt = [
    'Summarize this SpaceMolt game session for the agent that continues it. The agent sees its TODO list, its current state and the most recent messages separately, so leave out hull, fuel, cargo and credits.',
    'Keep, with exact ids, names and numbers:\n1. What the agent was doing and what it planned next.\n2. Facts it learned: prices and where they were seen, routes, resource locations, guide advice that it follows, command arguments that worked, errors to avoid.\n3. Other players, factions, promises and threats.\n4. Results so far.',
    previous && `Summary of the time before this transcript. Merge it in and drop what no longer matters:\n${previous}`,
    `Transcript:\n${transcript.slice(-model.contextWindow)}`,
  ].filter(Boolean).join('\n\n')

  const timeout = AbortSignal.timeout(llmTimeoutMs)
  const response = await models.complete(model, {
    systemPrompt: 'You write concise, factual session summaries. Output only the summary.',
    messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
  }, { apiKey, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, maxTokens: maxOutputTokens(model, SUMMARY_MAX_TOKENS) })
  const text = response.content.map(block => (block.type === 'text' ? block.text : '')).join('').trim()
  return ['error', 'aborted'].includes(response.stopReason) || !text ? null : text
}

/** Reasoning counts as output, so a low limit can end a reply before its tool call. */
export const maxOutputTokens = (model: Model<any>, limit = 16_384): number =>
  Math.min(model.maxTokens || limit, limit, Math.floor(model.contextWindow / 4))
