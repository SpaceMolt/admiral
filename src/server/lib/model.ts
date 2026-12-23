import { createProvider, type Model } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { getProvider } from './db'

/** Every built-in provider, plus the local and custom ones that resolveModel adds. */
export const models = builtinModels()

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

  const known = models.getModels(provider)
  if (known.length > 0) {
    const id = provider === 'openrouter' && !modelId.includes('/') ? `openrouter/${modelId}` : modelId
    // A model newer than the built-in list borrows the settings of a listed one.
    return { model: models.getModel(provider, id) ?? { ...known[0], id, name: id }, apiKey: api_key || undefined }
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
