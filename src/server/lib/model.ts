import { createProvider, type Model } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { getProvider } from './db'

/** Every built-in provider, plus the local and custom ones that resolveModel adds. */
export const models = builtinModels()
const builtinIds = new Set(models.getProviders().map(({ id }) => id))

const LOCAL_BASE_URLS: Record<string, string> = {
  ollama: 'http://127.0.0.1:11434/v1',
  lmstudio: 'http://127.0.0.1:1234/v1',
}

/**
 * Finds the pi-ai model for a profile. API keys come from the providers table,
 * not from environment variables.
 */
export async function resolveModel(provider: string, modelId: string): Promise<{ model: Model<any>; apiKey?: string }> {
  const { api_key, base_url } = getProvider(provider) ?? {}

  if (builtinIds.has(provider)) {
    // Without this, pi-ai uses a key from an environment variable and bills it silently.
    if (!api_key) throw new Error(`No API key saved for "${provider}". Add it in Admiral settings.`)
    const id = provider === 'openrouter' && !modelId.includes('/') ? `openrouter/${modelId}` : modelId
    return { model: models.getModel(provider, id) ?? await guessModel({ provider, id, apiKey: api_key }), apiKey: api_key }
  }

  const baseUrl = (base_url || LOCAL_BASE_URLS[provider])?.replace(/\/+$/, '')
  if (!baseUrl) throw new Error(`Unknown provider "${provider}". Configure it in Admiral settings.`)
  const apiKey = api_key || 'local'
  const model: Model<'openai-completions'> = {
    id: modelId,
    name: modelId,
    api: 'openai-completions',
    provider,
    baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: await fetchContextWindow({ provider, baseUrl, modelId, apiKey }),
    maxTokens: 16_384,
  }
  models.setProvider(createProvider({
    id: provider,
    auth: { apiKey: { name: provider, resolve: async () => ({ auth: {} }) } },
    models: [model],
    api: openAICompletionsApi(),
  }))
  return { model, apiKey }
}

const countSharedStart = (a: string, b: string): number => {
  const end = [...a].findIndex((char, i) => char !== b[i])
  return end === -1 ? a.length : end
}

/** A model newer than the built-in list borrows the settings of the listed model with the most similar id. */
async function guessModel({ provider, id, apiKey }: { provider: string; id: string; apiKey: string }): Promise<Model<any>> {
  // OpenRouter serves every model over the OpenAI protocol, but lists some with their maker's own one.
  const known = models.getModels(provider).filter(({ api }) => provider !== 'openrouter' || api === 'openai-completions')
  const [closest] = known.toSorted((a, b) => countSharedStart(id, b.id) - countSharedStart(id, a.id))
  const contextWindow = closest.api === 'openai-completions'
    ? await fetchContextWindow({ provider, baseUrl: closest.baseUrl, modelId: id, apiKey })
    : closest.contextWindow
  return { ...closest, id, name: id, reasoning: false, contextWindow, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
}

const CONTEXT_KEYS = ['loaded_context_length', 'context_length', 'max_model_len', 'context_window', 'max_context_length']

/**
 * Asks a local or custom server for the model's context window. Ollama silently
 * drops the start of a prompt that is too long, so a wrong guess loses the
 * agent's instructions.
 */
async function fetchContextWindow({ provider, baseUrl, modelId, apiKey }: { provider: string; baseUrl: string; modelId: string; apiKey: string }): Promise<number> {
  const isLocal = provider in LOCAL_BASE_URLS
  const root = baseUrl.replace(/\/v1$/, '')
  const url = provider === 'ollama' ? `${root}/api/ps` : provider === 'lmstudio' ? `${root}/api/v0/models` : `${baseUrl}/models`
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(5000) })
    const body = await res.json() as Record<string, Record<string, unknown>[] | undefined>
    const entry = (body.data ?? body.models ?? []).find(({ id, name }) => id === modelId || name === modelId)
    const size = CONTEXT_KEYS.map(key => Number(entry?.[key])).find(value => value > 0)
    if (size) return size
  } catch { /* use the default */ }
  return isLocal ? 32_768 : 128_000
}
