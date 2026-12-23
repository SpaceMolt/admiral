import { afterAll, beforeAll, expect, mock, test } from 'bun:test'

// Keeps the test away from the real database file.
mock.module('./db', () => ({
  getProvider: (id: string) => ({ api_key: ['ollama', 'openai'].includes(id) ? '' : 'key', base_url: id === 'custom' ? base : '' }),
}))

let base = ''
let contextLength = 9000
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ data: [{ id: 'm', context_length: contextLength }] }) })
beforeAll(() => { base = `http://127.0.0.1:${server.port}/v1` })
afterAll(() => { server.stop(true) })

test('a custom provider resolves again after a reconnect, with fresh settings', async () => {
  const { resolveModel } = await import('./model')
  expect((await resolveModel('custom', 'm')).model.contextWindow).toBe(9000)
  contextLength = 5000
  const { model, apiKey } = await resolveModel('custom', 'm')
  expect({ window: model.contextWindow, apiKey }).toEqual({ window: 5000, apiKey: 'key' })
})

test('a built-in provider without a saved key is an error, not a key from the environment', async () => {
  const { resolveModel } = await import('./model')
  expect(resolveModel('openai', 'gpt-4.1')).rejects.toThrow('No API key saved')
})

test('an unlisted model borrows from the most similar listed one', async () => {
  const { resolveModel } = await import('./model')
  const { model } = await resolveModel('anthropic', 'claude-haiku-99')
  expect(model).toMatchObject({ id: 'claude-haiku-99', api: 'anthropic-messages', cost: { input: 0 } })
})
