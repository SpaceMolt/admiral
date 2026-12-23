import { Agent } from './agent'
import { getProfile, addLogEntry } from './db'

const BACKOFF_BASE = 5_000      // 5 seconds
const BACKOFF_MAX = 5 * 60_000  // 5 minutes
const BACKOFF_RESET = 60_000    // Reset backoff after 1 min of successful running

/** The live state the UI shows: player, ship, cargo, modules, and location without the long nearby lists. */
function viewGameState(raw: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!raw) return null
  const { player, ship, cargo, modules } = raw
  const location = Object.fromEntries(
    Object.entries((raw.location ?? {}) as Record<string, unknown>).filter(([key]) => !key.startsWith('nearby_')),
  )
  return { player, ship, cargo, modules, location }
}

class AgentManager {
  private agents = new Map<string, Agent>()
  private connecting = new Map<string, Promise<Agent>>()
  private backoff = new Map<string, { attempts: number; timer: ReturnType<typeof setTimeout> }>()

  getAgent(profileId: string): Agent | undefined {
    return this.agents.get(profileId)
  }

  /** Two clicks, or a click during an auto-restart, share one connection attempt. */
  connect(profileId: string): Promise<Agent> {
    const pending = this.connecting.get(profileId)
    if (pending) return pending
    const attempt = this.openAgent(profileId).finally(() => this.connecting.delete(profileId))
    this.connecting.set(profileId, attempt)
    return attempt
  }

  private async openAgent(profileId: string): Promise<Agent> {
    const existing = this.agents.get(profileId)
    if (existing?.isConnected) return existing
    // Close a dead agent's socket before replacing it, so it can't linger as a second session.
    await existing?.stop()

    const agent = new Agent(profileId)
    this.agents.set(profileId, agent)
    await agent.connect()
    if (this.agents.get(profileId) !== agent) throw new Error('Disconnected while connecting')
    return agent
  }

  async startLLM(profileId: string): Promise<void> {
    const agent = this.agents.get(profileId)
    if (!agent) throw new Error('Agent not connected')
    if (agent.isRunning) return
    this.resetBackoff(profileId)
    this.runLoop(profileId, agent)
  }

  /** Runs in the background. The agent logs its own errors. */
  private runLoop(profileId: string, agent: Agent): void {
    const started = Date.now()
    const onExit = () => {
      // A disconnect or a newer agent replaced this one, so its exit was expected.
      if (this.agents.get(profileId) === agent && !agent.wasReplaced) this.scheduleRestart(profileId, Date.now() - started)
    }
    agent.startLLMLoop().then(onExit, onExit)
  }

  private scheduleRestart(profileId: string, ranFor: number): void {
    const profile = getProfile(profileId)
    if (!profile?.enabled || !profile.provider || profile.provider === 'manual' || !profile.model) return

    const attempts = ranFor > BACKOFF_RESET ? 1 : (this.backoff.get(profileId)?.attempts ?? 0) + 1
    const delay = Math.min(BACKOFF_BASE * 2 ** (attempts - 1), BACKOFF_MAX)
    addLogEntry(profileId, 'system', `Agent loop exited unexpectedly. Auto-restarting in ${Math.round(delay / 1000)}s (attempt ${attempts})`)

    const timer = setTimeout(async () => {
      try {
        const agent = await this.connect(profileId)
        if (!agent.isRunning) this.runLoop(profileId, agent)
      } catch {
        // connect() logged the reason. An operator's disconnect removes the agent and ends the retries.
        if (this.agents.has(profileId)) this.scheduleRestart(profileId, 0)
      }
    }, delay)
    this.backoff.set(profileId, { attempts, timer })
  }

  private resetBackoff(profileId: string): void {
    clearTimeout(this.backoff.get(profileId)?.timer)
    this.backoff.delete(profileId)
  }

  async disconnect(profileId: string): Promise<void> {
    this.resetBackoff(profileId)

    const agent = this.agents.get(profileId)
    if (!agent) return

    // Remove it first: the loop's exit handler restarts an agent that is still listed.
    this.agents.delete(profileId)
    await agent.stop()
  }

  restartTurn(profileId: string): void {
    const agent = this.agents.get(profileId)
    if (agent?.isRunning) {
      agent.restartTurn()
    }
  }

  pauseLLM(profileId: string): void {
    const agent = this.agents.get(profileId)
    if (agent?.isRunning) {
      agent.pauseLLM()
    }
  }

  resumeLLM(profileId: string): void {
    const agent = this.agents.get(profileId)
    if (agent?.isRunning) {
      agent.resumeLLM()
    }
  }

  nudge(profileId: string, message: string): void {
    const agent = this.agents.get(profileId)
    if (agent?.isRunning) {
      agent.injectNudge(message)
    }
  }

  getStatus(profileId: string): { connected: boolean; running: boolean; paused: boolean; activity: string; gameState: Record<string, unknown> | null } {
    const agent = this.agents.get(profileId)
    return {
      connected: agent?.isConnected ?? false,
      running: agent?.isRunning ?? false,
      paused: agent?.isPaused ?? false,
      activity: agent?.activity ?? 'idle',
      gameState: viewGameState(agent?.gameState ?? null),
    }
  }

  listActive(): string[] {
    return Array.from(this.agents.entries())
      .filter(([, agent]) => agent.isConnected)
      .map(([id]) => id)
  }
}

export const agentManager = new AgentManager()
