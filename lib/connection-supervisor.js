/**
 * Host-side SSH connection lifecycle.
 *
 * The pool reports a lost transport; this supervisor:
 * 1. interrupts every live Session (including subagents) attached to that
 *    remote workspace immediately;
 * 2. retries the connection for up to 10 seconds;
 * 3. keeps a per-workspace state the conversation UI can poll, ending in
 *    `disconnected` with a manual reconnect entry point, or back in `connected`.
 */

import { RemoteWorkspaceError, messageOf, sleep } from './util.js'
import { findRemoteWorkspaceForSession } from './registry.js'

/** How long the plugin keeps retrying automatically after a connection loss. */
export const AUTO_RECONNECT_WINDOW_MS = 10000
/** Upper bound for one connection attempt inside a reconnect window. */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 4000
/** Base delay between reconnect attempts. */
export const RECONNECT_DELAY_MS = 500

function errorInfoOf(error) {
  if (error instanceof RemoteWorkspaceError) return { code: error.code, message: error.message }
  if (error instanceof Error) return { code: 'ssh-failed', message: messageOf(error) }
  return { code: 'ssh-disconnected', message: 'The SSH connection was lost.' }
}

/**
 * Errors that will not improve by retrying: wrong credentials, a changed host
 * key, an unreadable local key, or a broken ssh2 binding. Retrying them for the
 * whole automatic window only delayed the "disconnected" state and hammered the
 * remote with rejected handshakes after the IP/username changed.
 */
const TERMINAL_CODES = new Set([
  'ssh-auth-failed', 'host-key-mismatch', 'key-read-failed', 'missing-private-key',
  'ssh-keygen-failed', 'ssh-module-invalid', 'plugin-reloaded', 'invalid-credentials',
])

/** Whether an automatic reconnect attempt can reasonably succeed on retry. */
export function isRetryableConnectionError(error) {
  const code = error?.code
  return !(typeof code === 'string' && TERMINAL_CODES.has(code))
}

export class ConnectionSupervisor {
  /**
   * @param {{
   *   ctx: any,
   *   store: import('./store.js').RemoteWorkspaceStore,
   *   ssh: import('./ssh.js').SshPool,
   *   logger?: Record<string, Function>,
   *   autoWindowMs?: number,
   *   attemptTimeoutMs?: number,
   *   retryDelayMs?: number,
   * }} options
   */
  constructor(options) {
    this.ctx = options.ctx
    this.store = options.store
    this.ssh = options.ssh
    this.logger = options.logger ?? {}
    this.autoWindowMs = options.autoWindowMs ?? AUTO_RECONNECT_WINDOW_MS
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? CONNECT_ATTEMPT_TIMEOUT_MS
    this.retryDelayMs = options.retryDelayMs ?? RECONNECT_DELAY_MS
    /** @type {Map<string, { status: string, since?: number, autoUntil?: number|null, attempt?: number, error?: { code: string, message: string }, restoredAt?: number }>} */
    this.states = new Map()
    /** @type {Map<string, Promise<any>>} */
    this.runs = new Map()
    /**
     * Monotonic per-workspace generation. `forget()` bumps it so an in-flight
     * reconnect window for the old connection settings stops writing state.
     * @type {Map<string, number>}
     */
    this.epochs = new Map()
    this.disposed = false
  }

  /** Current connection state for one workspace; unknown workspaces are assumed connected. */
  stateOf(workspaceId) {
    const state = this.states.get(String(workspaceId))
    return state === undefined ? { status: 'connected' } : { ...state }
  }

  /** Monotonic generation for one workspace (used to invalidate old reconnect loops). */
  #epochOf(id) {
    return this.epochs.get(id) ?? 0
  }

  /**
   * Forget everything known about one workspace. Called when the workspace is
   * removed or its connection details change: an in-flight reconnect window for
   * the old credentials must not keep hammering the old host, and the notice
   * must return to the neutral "connected" state for the new target.
   */
  forget(workspaceId) {
    const id = String(workspaceId)
    this.epochs.set(id, this.#epochOf(id) + 1)
    this.states.delete(id)
    this.runs.delete(id)
  }

  /** Mark one workspace healthy again (called when a connection opens or is restored). */
  noteConnected(workspace) {
    if (this.disposed) return
    const id = String(workspace.id)
    const previous = this.states.get(id)
    if (previous?.status === 'connected') return
    const wasLost = previous !== undefined
    this.states.set(id, {
      status: 'connected',
      ...(wasLost ? { restoredAt: Date.now() } : {}),
    })
    if (wasLost) this.logger.info?.(`[remote-dialog] SSH connection to ${id} is healthy again`)
  }

  /**
   * Report a lost SSH transport for one workspace.
   * Immediately interrupts running Sessions attached to it and starts the
   * bounded automatic reconnect window. Duplicate reports while recovering only
   * interrupt any newly started work.
   */
  connectionLost(workspace, error) {
    if (this.disposed || this.ssh.disposed) return
    const id = String(workspace.id)
    const current = this.states.get(id)
    const aborted = this.abortRunningSessions(workspace)
    if (current !== undefined && current.status !== 'connected') return
    const now = Date.now()
    const info = errorInfoOf(error)
    this.states.set(id, {
      status: 'reconnecting',
      since: now,
      autoUntil: now + this.autoWindowMs,
      attempt: 0,
      error: info,
    })
    this.logger.warn?.(
      `[remote-dialog] SSH connection lost for ${id}; interrupted ${aborted} running session(s); retrying for ${Math.round(this.autoWindowMs / 1000)}s`,
    )
    void this.#runReconnect(workspace)
  }

  /** Manually reconnect one workspace (conversation "Reconnect" button). */
  async reconnect(workspace) {
    if (this.disposed || this.ssh.disposed) return this.stateOf(workspace.id)
    const id = String(workspace.id)
    const current = this.stateOf(id)
    if (current.status === 'connected') return current
    const active = this.runs.get(id)
    if (active !== undefined) return active
    const now = Date.now()
    this.states.set(id, {
      status: 'reconnecting',
      since: now,
      autoUntil: now + this.autoWindowMs,
      attempt: 0,
      ...(current.error === undefined ? {} : { error: current.error }),
    })
    this.logger.info?.(`[remote-dialog] manual reconnect requested for ${id}`)
    return this.#runReconnect(workspace)
  }

  /** Interrupt every live Session (and subagent) whose cwd belongs to this workspace. */
  abortRunningSessions(workspace) {
    const agentsService = this.ctx?.get?.('agents')
    const agents = typeof agentsService?.list === 'function' ? agentsService.list() : []
    let aborted = 0
    for (const agent of agents) {
      const session = agent?.session
      let matches = false
      try {
        matches = findRemoteWorkspaceForSession(this.ctx, this.store, session)?.id === workspace.id
      } catch {
        matches = false
      }
      if (!matches) continue
      const header = session?.header
      try {
        if (agent.status !== 'running') continue
        const cause = (header?.delegationDepth ?? 0) > 0 ? { kind: 'parent' } : { kind: 'user' }
        agent.cancel(cause, { keepInbox: true })
        aborted += 1
      } catch (error) {
        this.logger.warn?.(`[remote-dialog] cannot interrupt session ${agent?.id}: ${messageOf(error)}`)
      }
    }
    return aborted
  }

  /** Run the bounded reconnect window for one workspace (deduplicated per workspace). */
  #runReconnect(workspace) {
    const id = String(workspace.id)
    const existing = this.runs.get(id)
    if (existing !== undefined) return existing
    const epoch = this.#epochOf(id)
    const task = (async () => {
      const deadline = Date.now() + this.autoWindowMs
      let attempt = 0
      let lastError
      const stale = () => this.disposed || this.ssh.disposed || this.#epochOf(id) !== epoch
      while (!stale() && Date.now() < deadline) {
        // Another call may have restored the connection while this window was
        // sleeping or waiting for a handshake. Do not disconnect a healthy
        // connection (nor overwrite its connected state) with another attempt.
        if (this.stateOf(id).status === 'connected') return this.stateOf(id)
        attempt += 1
        const remaining = Math.max(0, deadline - Date.now())
        const timeoutMs = Math.max(1000, Math.min(this.attemptTimeoutMs, remaining))
        const state = this.stateOf(id)
        this.states.set(id, {
          ...state,
          status: 'reconnecting',
          attempt,
          autoUntil: deadline,
        })
        try {
          this.ssh.disconnect(id)
          await this.ssh.ensure(workspace, { connectTimeoutMs: timeoutMs })
          // The workspace may have been removed or its connection details
          // updated while the attempt was in flight: never publish a stale
          // "restored" state for the old host.
          if (stale()) return this.stateOf(id)
          this.noteConnected(workspace)
          this.logger.info?.(`[remote-dialog] SSH connection restored for ${id} after ${attempt} attempt(s)`)
          return this.stateOf(id)
        } catch (error) {
          lastError = error
        }
        if (stale()) return this.stateOf(id)
        if (this.stateOf(id).status === 'connected') return this.stateOf(id)
        if (!isRetryableConnectionError(lastError)) break
        const remainingAfter = Math.max(0, deadline - Date.now())
        const wait = Math.min(this.retryDelayMs * attempt, remainingAfter)
        // Never spin when the capped wait reaches the deadline: always sleep
        // the remaining slice so the loop ends cleanly at the window boundary.
        if (wait > 0) await sleep(wait)
      }
      if (stale()) return this.stateOf(id)
      const info = errorInfoOf(lastError ?? new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection was lost.', { status: 502 }))
      this.states.set(id, { status: 'disconnected', since: Date.now(), attempt, error: info })
      this.logger.warn?.(`[remote-dialog] SSH reconnect failed for ${id} after ${attempt} attempt(s): ${info.message}`)
      return this.stateOf(id)
    })().finally(() => {
      if (this.runs.get(id) === task) this.runs.delete(id)
    })
    this.runs.set(id, task)
    return task
  }

  /** Stop background reconnect work on plugin reload (pool disposal closes connections). */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.runs.clear()
    this.states.clear()
    this.epochs.clear()
  }
}
