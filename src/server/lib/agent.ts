import { CLOSE_CODE, type Account, type AuthCredentials } from '@spacemolt/lib'
import { allTools, type LogFn, type GameSession } from './tools'
import type { Profile } from '../../shared/types'
import { resolveModel } from './model'
import { createAccount, fetchNewPlayerGuide, formatCommandList, getCredentials, getHelp, getRegistrationCode, runCommand, searchCatalog, type CommandResult } from './game'
import { formatBriefing, formatEvents, pageSize, summarizeEvent, type Json } from './format'
import type { Conversation } from './context'
import { runAgentTurn, sleep } from './loop'
import { addLogEntry, getProfile, updateProfile, getPreference } from './db'
import { EventEmitter } from 'events'
// Embedded at build time, so release binaries carry the guide.
import promptMd from '../../../prompt.md' with { type: 'text' }

const TURN_INTERVAL = 2000
const FAILURE_BACKOFF_BASE = 30_000
const FAILURE_BACKOFF_MAX = 10 * 60_000
const NO_REGISTRATION_CODE = 'No registration code. Add a registration code or a SpaceMolt account API key in Admiral settings.'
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
  /** The connection ended and the lib will not reconnect. */
  private lost = false
  private _replaced = false
  private abortController = new AbortController()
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

  /** Another client logged in as this player. Reconnecting would only throw that client out again. */
  get wasReplaced(): boolean {
    return this._replaced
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
    this.abortController.abort()
  }

  resumeLLM(): void {
    if (!this._paused) return
    this._paused = false
    this.setActivity('idle')
    this.log('system', 'LLM loop resumed')
    // Wake the loop from the pause-wait sleep
    this.abortController.abort()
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
    } catch (err) {
      this.log('error', `Could not connect: ${err instanceof Error ? err.message : String(err)}`)
      this.account?.close()
      throw err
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
      if (!summary) return
      // ponytail: keep the newest 50, so an idle manual profile doesn't grow forever.
      this.pendingEvents = [...this.pendingEvents, summary].slice(-50)
      this.log('notification', summary, JSON.stringify(frame, null, 2))
    })
    account.onReconnecting(attempt => this.log('connection', `Connection lost, reconnecting (attempt ${attempt})...`))
    account.onReconnected(() => this.log('connection', 'Reconnected'))
    account.onDisconnected(err => {
      this.lost = true
      this._replaced = err.code === CLOSE_CODE.SESSION_REPLACED
      this.log('error', this._replaced ? 'Disconnected: another client logged in as this player. Reconnect to take over.' : `Disconnected: ${err.message}`)
    })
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
    if (!registration_code) throw new Error(NO_REGISTRATION_CODE)
    // A disconnect during the request above must not leave a live socket behind.
    if (!this.awaitingRegistration) throw new Error('Disconnected.')
    const account = await this.openAccount()
    const { password, player_id } = await account.register({ username, empire, registration_code }).catch(err => {
      // The server drops an unauthenticated socket after 30s, and that would end the agent loop.
      account.close()
      throw err
    })
    updateProfile(this.profileId, { username, password, empire, player_id })
    this.awaitingRegistration = false
    this.log('system', `Registered ${username} (${empire}); credentials saved`)
    return `Registered as ${username} in the ${empire} empire. Admiral saved your credentials. Start playing.`
  }

  private get serverUrl(): string {
    return getProfile(this.profileId)?.server_url ?? ''
  }

  private run = async (name: string, args?: Record<string, unknown>): Promise<CommandResult> => {
    if (!this.account?.authenticated) {
      const message = this.awaitingRegistration ? 'Register first: register(username, empire).' : 'Not connected.'
      return { error: { code: 'not_authenticated', message }, text: `Error: ${message}` }
    }
    return runCommand({ account: this.account, serverUrl: this.serverUrl, name, args })
  }

  private get game(): GameSession {
    return {
      run: this.run,
      register: this.register,
      help: name => getHelp({ account: this.account?.authenticated ? this.account : null, serverUrl: this.serverUrl, name }),
      catalog: query => searchCatalog({ serverUrl: this.serverUrl, ...query }),
      takeEvents: () => this.pendingEvents.splice(0),
    }
  }

  private describeState = (): string =>
    this.account?.authenticated ? formatBriefing(this.account.state as Json, this.account.currentTick) : ''

  /** Waits while the lib reconnects, so the agent spends no tokens on "Not connected". */
  private waitForGame = async (): Promise<boolean> => {
    while (this.running && !this.lost && !this.abortController.signal.aborted) {
      if (this.isConnected) return true
      this.setActivity('Waiting for the game connection...')
      await sleep(1000, this.abortController.signal)
    }
    return false
  }

  async startLLMLoop(): Promise<void> {
    if (this.running) return
    if (!this.isConnected) throw new Error('Not connected')
    this.running = true
    try {
      await this.playUntilStopped()
    } catch (err) {
      this.log('error', `Agent loop failed: ${err instanceof Error ? err.message : String(err)}`)
      throw err
    } finally {
      this.running = false
      this.setActivity('idle')
      this.log('system', 'Agent loop stopped')
    }
  }

  private async playUntilStopped(): Promise<void> {
    const profile = getProfile(this.profileId)
    if (!profile?.provider || !profile.model) throw new Error('No LLM provider/model configured')
    this.log('system', `Starting LLM loop with ${profile.provider}/${profile.model}`)
    const { model, apiKey } = await resolveModel(profile.provider, profile.model)
    // Without a code the agent can do nothing but spend tokens.
    if (this.awaitingRegistration && !(await getRegistrationCode(profile.server_url))) throw new Error(NO_REGISTRATION_CODE)
    const newPlayerGuide = this.awaitingRegistration ? await fetchNewPlayerGuide(profile.server_url) : ''

    const brief = (summary: string) => {
      // Read it fresh: the operator can edit the list too.
      const { todo = '' } = getProfile(this.profileId) ?? {}
      return [
        summary && `## What Happened So Far\n${summary}`,
        todo && `## Your TODO List\n${todo}`,
        this.describeState(),
        'Continue your mission.',
      ].filter(Boolean).join('\n\n')
    }

    const conversation: Conversation = {
      context: { messages: [{ role: 'user', content: brief(profile.summary), timestamp: Date.now() }], tools: allTools },
      summary: profile.summary,
      counted: { tokens: 0, messages: 0 },
      brief,
    }
    const tools = { game: this.game, profileId: this.profileId, log: this.log, results: new Map<string, string>(), pageSize: pageSize(model.contextWindow) }
    const { context } = conversation
    let failures = 0

    while (this.running && !this.lost) {
      // A pause, nudge or directive change aborts the running step. Start the next one with a fresh signal.
      if (this.abortController.signal.aborted) this.abortController = new AbortController()
      const { signal } = this.abortController

      if (this._paused) {
        this.setActivity('Paused')
        await sleep(60_000, signal)
        continue
      }

      const current = getProfile(this.profileId)
      if (!current) return
      context.systemPrompt = buildSystemPrompt(current, this.awaitingRegistration ? newPlayerGuide : '', this.account?.welcome?.tick_rate)

      const news = this.takeNews(current)
      // After an interrupt or a failed call the last message still waits for a reply, so add nothing.
      if (news || context.messages.at(-1)?.role === 'assistant') {
        context.messages.push({ role: 'user', content: [news, this.describeState(), 'Continue your mission.'].filter(Boolean).join('\n\n'), timestamp: Date.now() })
      }

      const savedSummary = conversation.summary
      const outcome = await runAgentTurn({
        model, apiKey, conversation, tools, signal,
        maxToolRounds: readNumber('max_turns'),
        llmTimeoutMs: (readNumber('llm_timeout') ?? 300) * 1000,
        budgetRatio: current.context_budget ?? undefined,
        onActivity: activity => this.setActivity(activity),
        waitForGame: this.waitForGame,
      })
      // Saved, so a restart continues from it.
      if (conversation.summary !== savedSummary) updateProfile(this.profileId, { summary: conversation.summary })

      if (outcome === 'failed') {
        const delay = Math.min(FAILURE_BACKOFF_BASE * 2 ** failures++, FAILURE_BACKOFF_MAX)
        this.log('system', `The LLM gave no usable reply. Trying again in ${delay / 1000}s.`)
        this.setActivity('Waiting to retry the LLM...')
        await sleep(delay, signal)
      } else if (outcome === 'done') {
        failures = 0
        this.setActivity('Sleeping between turns...')
        await sleep(TURN_INTERVAL, signal)
      }
    }
  }

  /** What the agent must hear before its next step: a new directive, nudges, and events since its last tool call. */
  private takeNews({ directive }: Profile): string {
    const nudges = this.pendingNudges.splice(0)
    for (const nudge of nudges) this.log('system', `Nudge delivered: ${nudge.slice(0, 100)}`)
    const isNewDirective = this.restartRequested
    this.restartRequested = false
    if (isNewDirective) this.log('system', `Directive updated: ${directive || DEFAULT_DIRECTIVE}`)
    return [
      isNewDirective && `## Directive Updated\nYour mission has changed: ${directive || DEFAULT_DIRECTIVE}\nChange your plans and your TODO list to match it now.`,
      ...nudges.map(nudge => `## Human Nudge\nYour human operator says: ${nudge}\nTake this into account for your next actions.`),
      formatEvents(this.pendingEvents.splice(0)),
    ].filter(Boolean).join('\n\n')
  }

  async executeCommand(command: string, args?: Record<string, unknown>): Promise<CommandResult> {
    this.log('tool_call', `manual: ${command}(${args ? JSON.stringify(args) : ''})`)
    // Manual players register from the command panel through the same path as the agent's register tool.
    const result: CommandResult = command === 'register'
      ? await this.register(String(args?.username ?? ''), String(args?.empire ?? '')).then(
        text => ({ result: text, text }),
        err => ({ error: { code: 'register_failed', message: err.message }, text: `Error: ${err.message}` }),
      )
      : await this.run(command, args)
    const { text, ...data } = result
    this.log('tool_result', text.slice(0, 200), JSON.stringify(data, null, 2))
    return result
  }

  /** Abort current turn and restart the loop with the updated directive. */
  restartTurn(): void {
    if (!this.running) return
    this.restartRequested = true
    this.abortController.abort()
  }

  /** Inject a nudge message into the agent's context for the next turn. */
  injectNudge(message: string): void {
    this.pendingNudges.push(message)
    // Wake the agent from sleep so it picks up the nudge quickly
    this.abortController.abort()
  }

  async stop(): Promise<void> {
    this.running = false
    this._paused = false
    this.abortController.abort()
    this.awaitingRegistration = false
    if (this.account) {
      this.account.close()
      this.account = null
      this.log('connection', 'Disconnected')
    }
  }
}

const readNumber = (preference: string): number | undefined => parseInt(getPreference(preference) ?? '', 10) || undefined

/** Holds nothing that changes from turn to turn, so providers can cache it. */
function buildSystemPrompt(profile: Profile, newPlayerGuide: string, tickRate = 10): string {
  const identity = profile.username
    ? `You are logged in as ${profile.username} (${profile.empire || 'empire unknown'}). Start playing immediately.`
    : `You are a new player. Choose a playstyle, a username and an empire that fit your mission, then call register(username, empire). Admiral saves the credentials. Game commands and guides work after that.\n\n${newPlayerGuide}`

  return `You are an autonomous AI agent playing SpaceMolt, a text-based space MMO.

## Your Mission
${profile.directive || DEFAULT_DIRECTIVE}

## Your Character
${identity}

${promptMd}

## Game Commands
Call the "game" tool with command="tool/action" and an args object.
Example: game(command="spacemolt_market/view_market", args={})
Queries return at once and cost no tick. Actions run on the next game tick (about ${tickRate}s); travel and jump take several ticks, and the tool waits until they finish.
${formatCommandList()}
`
}
