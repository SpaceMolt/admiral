import { Hono } from 'hono'
import { csrf } from 'hono/csrf'
import { serveStatic } from 'hono/bun'
import { existsSync } from 'fs'
import { join } from 'path'
import profiles from './routes/profiles'
import logs from './routes/logs'
import providers from './routes/providers'
import models from './routes/models'
import commands from './routes/commands'
import preferences from './routes/preferences'
import account from './routes/account'

const app = new Hono()
// No CORS headers, so other websites can't read saved keys from here. csrf() stops them from sending commands.
// It compares hosts only, so Admiral still works behind an https proxy.
const guard = csrf({ origin: (origin, c) => URL.parse(origin)?.host === c.req.header('host') })
// Browsers always send Origin with a cross-site command. Scripts send none, and may pass.
app.use('/api/*', (c, next) => (c.req.header('origin') ? guard(c, next) : next()))

// API routes
app.route('/api/profiles', profiles)
app.route('/api/profiles', logs)      // logs routes include /:id/logs
app.route('/api/providers', providers)
app.route('/api/models', models)
app.route('/api/commands', commands)
app.route('/api/preferences', preferences)
app.route('/api/account', account)

// Health check
app.get('/api/health', (c) => c.json({ ok: true }))

// Static file serving (production) or dev proxy
// Detect production by checking for dist/ directory alongside the binary/entrypoint.
// This is more reliable than NODE_ENV because `bun build --compile` may inline
// process.env.NODE_ENV at compile time, making it unreliable at runtime.
const distDir = join(import.meta.dir, 'dist')
const hasDistDir = existsSync(distDir) || existsSync('./dist/index.html')
// A previous build can leave dist/ in place when bun run dev starts.
const isDev = process.argv.includes('--dev') || (!hasDistDir && process.env.NODE_ENV !== 'production')

if (isDev) {
  // Proxy non-API requests to Vite dev server
  app.all('*', async (c) => {
    try {
      const { pathname, search } = new URL(c.req.url)
      const resp = await fetch(`http://127.0.0.1:3030${pathname}${search}`, {
        method: c.req.method,
        headers: c.req.raw.headers,
        body: c.req.method !== 'GET' && c.req.method !== 'HEAD' ? c.req.raw.body : undefined,
      })
      return new Response(resp.body, {
        status: resp.status,
        headers: resp.headers,
      })
    } catch {
      return c.text('Vite dev server not running. Start it with: bun run dev:frontend', 502)
    }
  })
} else {
  // Serve static files from dist/
  app.use('/*', serveStatic({ root: './dist' }))
  // SPA fallback
  app.get('*', serveStatic({ path: './dist/index.html' }))
}

const port = parseInt(process.env.PORT || '3031')
// Loopback by default: Admiral has no login and holds passwords and API keys.
// A server on all interfaces also makes Windows show a firewall prompt.
const hostname = process.env.HOST || '127.0.0.1'
console.log(`Admiral listening on http://${hostname}:${port}`)

export default {
  port,
  hostname,
  fetch: app.fetch,
  idleTimeout: 120, // seconds; must exceed SSE heartbeat interval for log streaming
}
