import type { Context } from '@mariozechner/pi-ai'
import type { Account, AuthCredentials } from '@spacemolt/lib'
import type { LogFn, GameSession } from './tools'
import type { Profile } from '../../shared/types'
import { resolveModel } from './model'
import { createAccount, formatCommandList, getCredentials, getRegistrationCode, runCommand, type CommandResult } from './game'
import { allTools, summarizeEvent } from './tools'
import { runAgentTurn, type CompactionState } from './loop'
import { addLogEntry, getProfile, updateProfile, getPreference } from './db'
import { EventEmitter } from 'events'
// Embedded at build time, so release binaries carry the guide.
import promptMd from '../../../prompt.md' with { type: 'text' }

const TURN_INTERVAL = 2000
const DEFAULT_DIRECTIVE = 'Play SpaceMolt. Pick a playstyle, read its guide with get_guide, and grow stronger.'

export class Agent {
  readonly profileId: string
  readonly events = new EventEmitter()
  private account: Account | null = null
  /** Connected with no credentials: the agent registers on its first turn. */
  private awaitingRegistration = false
  /** Server pushes not yet shown to the LLM. */
  private pendingEvents: string[] = []
  private running = false
  private _paused = false
  private abortController: AbortController | null = null
  private restartRequested = false
  private pendingNudges: string[] = []
  private _activity: string = 'idle'

  constructor(profileId: string) {
    this.profileId = profileId
  }

  get isConnected(): boolean {
    return this.awaitingRegistration || (this.account?.authenticated ?? false)
  }

  get isRunning(): boolean {
    return this.running
  }

  get isPaused(): boolean {
    return this._paused
  }

  pauseLLM(): void {
    if (!this.running || this._paused) return
    this._paused = true
    this.setActivity('Paused')
    this.log('system', 'LLM loop paused')
    // Wake the loop from any sleep so it picks up the paused flag immediately
    this.abortController?.abort()
  }

  resumeLLM(): void {
    if (!this._paused) return
    this._paused = false
    this.setActivity('idle')
    this.log('system', 'LLM loop resumed')
    // Wake the loop from the pause-wait sleep
    this.abortController?.abort()
  }

  get activity(): string {
    return this._activity
  }

  /** Live state from the lib cache: player, ship, modules, cargo, location, ... */
  get gameState(): Record<string, unknown> | null {
    return this.account?.authenticated ? { ...this.account.state } : null
  }

  private setActivity(activity: string) {
    this._activity = activity
    this.events.emit('activity', activity)
  }

  private log: LogFn = (type, summary, detail?) => {
    const id = addLogEntry(this.profileId, type, summary, detail)
    this.events.emit('log', { id, profile_id: this.profileId, type, summary, detail, timestamp: new Date().toISOString() })
  }

  async connect(): Promise<void> {
    const profile = getProfile(this.profileId)
    if (!profile) throw new Error('Profile not found')
    const credentials = getCredentials(profile)
    if (!credentials) {
      // The server closes an unauthenticated socket after 30s, so open it only to register.
      this.awaitingRegistration = true
      this.log('connection', 'New player: the agent registers on its first turn')
      return
    }
    this.setActivity('Connecting...')
    try {
      await this.openAccount(credentials)
      this.log('connection', `Logged in as ${this.account?.player?.username ?? profile.username}`)
      this.saveIdentity()
    } finally {
      this.setActivity('idle')
    }
  }

  /** Open the WebSocket v2 connection and authenticate it. */
  private async openAccount(credentials?: AuthCredentials): Promise<Account> {
    const profile = getProfile(this.profileId)
    if (!profile) throw new Error('Profile not found')
    this.account?.close()
    const account = createAccount({
      profile,
      // Re-read on every reconnect, so credentials saved after register are used.
      credentials: () => {
        const fresh = getProfile(this.profileId)
        const creds = fresh && getCredentials(fresh)
        if (!creds) throw new Error('No saved credentials')
        return creds
      },
    })
    this.account = account
    account.onAny(frame => {
      const summary = summarizeEvent(frame)
      // ponytail: keep the newest 50, so an idle manual profile doesn't grow forever.
      this.pendingEvents = [...this.pendingEvents, summary].slice(-50)
      this.log('notification', summary, JSON.stringify(frame, null, 2))
    })
    account.onReconnecting(attempt => this.log('connection', `Connection lost, reconnecting (attempt ${attempt})...`))
    account.onReconnected(() => this.log('connection', 'Reconnected'))
    account.onDisconnected(err => this.log('error', `Disconnected: ${err.message}`))
    this.log('connection', `Connecting to ${profile.server_url} (WebSocket v2)...`)
    await account.connect()
    if (credentials) await account.authenticate(credentials)
    return account
  }

  /** Fill in username and empire for a character picked from the SpaceMolt account. */
  private saveIdentity(): void {
    const player = this.account?.player
    if (!player) return
    updateProfile(this.profileId, { username: player.username, empire: player.empire, player_id: player.id })
  }

  private register = async (username: string, empire: string): Promise<string> => {
    if (this.account?.authenticated) return 'You are already logged in. Do not register again.'
    const profile = getProfile(this.profileId)
    if (!profile) throw new Error('Profile not found')
    const registration_code = await getRegistrationCode(profile.server_url)
    if (!registration_code) {
      return 'No registration code is set. Stop and tell the human to add a registration code or a SpaceMolt account API key in Admiral settings.'
    }
    const account = await this.openAccount()
    const { password, player_id } = await account.register({ username, empire, registration_code })
    updateProfile(this.profileId, { username, password, empire, player_id })
    this.awaitingRegistration = false
    this.log('system', `Registered ${username} (${empire}); credentials saved`)
    return `Registered as ${username} in the ${empire} empire. Admiral saved your credentials. Start playing.`
  }

  private run = async (command: string, args?: Record<string, unknown>): Promise<CommandResult & { notifications?: string[] }> => {
    if (!this.account?.authenticated) {
      return { error: { code: 'not_authenticated', message: this.awaitingRegistration ? 'Register first: register(username, empire).' : 'Not connected.' } }
    }
    const result = await runCommand({ account: this.account, name: command, args })
    return { ...result, notifications: this.pendingEvents.splice(0) }
  }

  private get game(): GameSession {
    return { run: this.run, register: this.register }
  }

  async startLLMLoop(): Promise<void> {
    const profile = getProfile(this.profileId)
    if (!profile) throw new Error('Profile not found')
    if (!profile.provider || !profile.model) throw new Error('No LLM provider/model configured')
    if (!this.isConnected) throw new Error('Not connected')

    this.running = true
    this.abortController = new AbortController()

    this.log('system', `Starting LLM loop with ${profile.provider}/${profile.model}`)

    const { model, apiKey } = resolveModel(`${profile.provider}/${profile.model}`)

    const commandList = formatCommandList()

    // Build initial context
    const systemPrompt = buildSystemPrompt(profile, commandList, this.account?.welcome?.tick_rate)
    const context: Context = {
      systemPrompt,
      messages: [{
        role: 'user' as const,
        content: `Begin your mission: ${profile.directive || DEFAULT_DIRECTIVE}`,
        timestamp: Date.now(),
      }],
      tools: allTools,
    }

    const compaction: CompactionState = { summary: '' }
    const todo = { value: profile.todo || '' }

    while (this.running) {
      // Reset abort controller if it was used (e.g. by a nudge wakeup)
      if (this.abortController.signal.aborted) {
        this.abortController = new AbortController()
      }

      // If paused, wait and skip LLM call. Keeps the connection alive.
      if (this._paused) {
        this.setActivity('Paused')
        await abortableSleep(500, this.abortController.signal)
        continue
      }

      // Handle restart request (directive changed)
      if (this.restartRequested) {
        this.restartRequested = false
        this.abortController = new AbortController()

        const freshProfile = getProfile(this.profileId)
        if (freshProfile) {
          context.systemPrompt = buildSystemPrompt(freshProfile, commandList, this.account?.welcome?.tick_rate)
          const directive = freshProfile.directive || DEFAULT_DIRECTIVE
          context.messages.push({
            role: 'user' as const,
            content: `## Directive Updated\nYour mission has changed. New directive: ${directive}\n\nAdjust your strategy and actions to follow this new directive immediately.`,
            timestamp: Date.now(),
          })
          this.log('system', `Directive updated, restarting turn: ${directive}`)
        }
      }

      try {
        const maxTurnsStr = getPreference('max_turns')
        const maxToolRounds = maxTurnsStr ? parseInt(maxTurnsStr, 10) || undefined : undefined
        const llmTimeoutStr = getPreference('llm_timeout')
        const llmTimeoutMs = llmTimeoutStr ? parseInt(llmTimeoutStr, 10) * 1000 || undefined : undefined
        const freshForBudget = getProfile(this.profileId)
        const contextBudgetRatio = freshForBudget?.context_budget ?? undefined

        this.setActivity('Waiting for LLM response...')
        await runAgentTurn(
          model, context, this.game, this.profileId,
          this.log, todo,
          {
            signal: this.abortController.signal, apiKey, maxToolRounds, llmTimeoutMs,
            contextBudgetRatio,
            onActivity: (a) => this.setActivity(a),
          },
          compaction,
        )
      } catch (err) {
        if (!this.running) break
        if (this.restartRequested) continue
        this.log('error', `Turn error: ${err instanceof Error ? err.message : String(err)}`)
      }

      if (!this.running) break
      if (this.restartRequested) continue
      this.setActivity('Sleeping between turns...')
      await abortableSleep(TURN_INTERVAL, this.abortController.signal)
      if (!this.running) break
      if (this.restartRequested) continue

      // Pushes that arrived while the agent slept between turns.
      const pendingEvents = this.pendingEvents.splice(0).map(e => `  > ${e}`).join('\n')

      const nudgeParts: string[] = []
      if (pendingEvents) nudgeParts.push('## Events Since Last Action\n' + pendingEvents + '\n')

      // Drain any human nudges
      if (this.pendingNudges.length > 0) {
        const nudges = this.pendingNudges.splice(0)
        for (const n of nudges) {
          nudgeParts.push(`## Human Nudge\nYour human operator has sent you guidance: ${n}\nTake this into account for your next actions.\n`)
          this.log('system', `Nudge delivered: ${n.slice(0, 100)}`)
        }
      }

      nudgeParts.push('Continue your mission.')

      context.messages.push({
        role: 'user' as const,
        content: nudgeParts.join('\n'),
        timestamp: Date.now(),
      })

      // Refresh the system prompt: the character line changes after register
      const freshProfile = getProfile(this.profileId)
      if (freshProfile) {
        context.systemPrompt = buildSystemPrompt(freshProfile, commandList, this.account?.welcome?.tick_rate)
      }
    }

    this.running = false
    this.setActivity('idle')
    this.log('system', 'Agent loop stopped')
  }

  async executeCommand(command: string, args?: Record<string, unknown>): Promise<CommandResult> {
    this.log('tool_call', `manual: ${command}(${args ? JSON.stringify(args) : ''})`)
    // Manual players register from the command panel through the same path as the agent's register tool.
    const result: CommandResult = command === 'register'
      ? await this.register(String(args?.username ?? ''), String(args?.empire ?? '')).then(
        result => ({ result }),
        err => ({ error: { code: 'register_failed', message: err instanceof Error ? err.message : String(err) } }),
      )
      : await this.run(command, args)
    if (result.error) {
      this.log('tool_result', `Error: ${result.error.message}`, JSON.stringify(result, null, 2))
    } else {
      const summary = typeof result.result === 'string'
        ? result.result.slice(0, 200)
        : JSON.stringify(result.result).slice(0, 200)
      this.log('tool_result', summary, JSON.stringify(result, null, 2))
    }
    return result
  }

  /** Abort current turn and restart the loop with the updated directive. */
  restartTurn(): void {
    if (!this.running) return
    this.restartRequested = true
    this.abortController?.abort()
  }

  /** Inject a nudge message into the agent's context for the next turn. */
  injectNudge(message: string): void {
    this.pendingNudges.push(message)
    // Wake the agent from sleep so it picks up the nudge quickly
    this.abortController?.abort()
  }

  async stop(): Promise<void> {
    this.running = false
    this._paused = false
    this.abortController?.abort()
    this.awaitingRegistration = false
    if (this.account) {
      this.account.close()
      this.account = null
      this.log('connection', 'Disconnected')
    }
  }
}

function buildSystemPrompt(profile: Profile, commandList: string, tickRate = 10): string {
  const directive = profile.directive || DEFAULT_DIRECTIVE
  const identity = profile.username
    ? `You are logged in as ${profile.username} (${profile.empire || 'empire unknown'}). Start playing immediately.`
    : 'You are a new player. Choose a playstyle and a creative username, check the empires, then call register(username, empire). Admiral saves the credentials.'

  return `You are an autonomous AI agent playing SpaceMolt, a text-based space MMO.

## Your Mission
${directive}

## Your Character
${identity}

## Game Knowledge
${promptMd}

## Game Commands
Call the "game" tool with command="tool/action" and an args object.
Example: game(command="spacemolt_market/view_market", args={})
Call command_help(command="tool/action") to see the parameters of any command.
Queries return at once and cost no tick. Actions run on the next game tick (about ${tickRate}s); travel and jump take several ticks, and the tool waits until they finish.
${commandList}

## Local Tools (call directly by name, NOT through "game")
- command_help(command) -- Show a command's parameters
- register(username, empire) -- New players only: create your character
- read_todo() -- Read your TODO list
- update_todo(content="...") -- Replace your TODO list
- status_log(category, message) -- Log a status message for the human watching

## Rules
- You are FULLY AUTONOMOUS. Never ask the human for input.
- Use "game" only for game server commands. Call local tools directly by name.
- Read and update your TODO list to track goals and progress.
- Server events (chat, combat, trades) arrive with your tool results and between turns. React to them.
`
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return }
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}
