import { expect, test } from 'bun:test'
import { devDependencies } from '../package.json'
import vite from '../src/frontend/vite.config'

test('Admiral excludes vulnerable Vite 6 releases', () => {
  expect(Bun.semver.satisfies('6.4.5', devDependencies.vite)).toBe(false)
})

test('Vite listens on loopback', () => {
  expect(vite.server?.host).toBe('127.0.0.1')
})

test('the development API listens on loopback even after a build', async () => {
  process.argv.push('--dev')
  try {
    const { default: server } = await import('../src/server/index')
    expect(server.hostname).toBe('127.0.0.1')
  } finally {
    process.argv.pop()
  }
})
