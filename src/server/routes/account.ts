import { Hono } from 'hono'
import { createClerkSource, getApiKey } from '../lib/game'

const account = new Hono()

// GET /api/account/players?server_url=...: characters owned by the SpaceMolt account API key.
account.get('/players', async (c) => {
  if (!getApiKey()) return c.json({ error: 'No SpaceMolt account API key is set' }, 400)
  const serverUrl = c.req.query('server_url') || 'https://game.spacemolt.com'
  try {
    const { players, registrationCode } = await createClerkSource({ serverUrl }).fetchRegistration()
    return c.json({ players, hasRegistrationCode: !!registrationCode })
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 502)
  }
})

export default account
