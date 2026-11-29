import { Hono } from 'hono'
import { listCommands } from '../lib/game'

const commands = new Hono()

commands.get('/', (c) => c.json(listCommands()))

export default commands
