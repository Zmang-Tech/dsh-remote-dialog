/**
 * Connection supervisor tests: a lost SSH transport must interrupt running
 * Sessions immediately, retry for a bounded window and expose a clear state
 * (reconnecting → disconnected with manual reconnect, or connected again).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ConnectionSupervisor, isRetryableConnectionError } from '../lib/connection-supervisor.js'
import { RemoteWorkspaceError } from '../lib/util.js'

const workspace = { id: 'rw_1', localPath: 'C:\\remote\\rw1', title: 'rw1' }
const other = { id: 'rw_2', localPath: 'C:\\remote\\rw2', title: 'rw2' }

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error('timed out waiting for condition')
}

function harness({ ensureImpl, autoWindowMs = 150, attemptTimeoutMs = 40, retryDelayMs = 10, services = {} } = {}) {
  const calls = { ensures: [], disconnects: [] }
  const ssh = {
    disposed: false,
    disconnect(id) {
      calls.disconnects.push(id)
    },
    async ensure(target, options) {
      calls.ensures.push({ id: target.id, options })
      if (ensureImpl) return ensureImpl(target, options, calls)
      return { client: {}, status: 'connected' }
    },
  }
  const store = {
    findByLocalPath(cwd) {
      return [workspace, other].find(item => item.localPath === cwd)
    },
  }
  const cancelCalls = []
  const agents = []
  function addAgent({ id, cwd, status = 'running', depth = 0, cancelError = null }) {
    const agent = {
      id,
      status,
      session: { id, header: { cwd, delegationDepth: depth } },
      cancel(cause, options) {
        if (cancelError) throw cancelError
        cancelCalls.push({ id, cause, options })
        agent.status = 'idle'
      },
    }
    agents.push(agent)
    return agent
  }
  const ctx = { get: name => (Object.hasOwn(services, name) ? services[name] : (name === 'agents' ? { list: () => agents } : undefined)) }
  const logs = []
  const logger = {
    info: line => logs.push(line),
    warn: line => logs.push(line),
    error: line => logs.push(line),
    debug: line => logs.push(line),
  }
  const supervisor = new ConnectionSupervisor({ ctx, store, ssh, logger, autoWindowMs, attemptTimeoutMs, retryDelayMs })
  return { supervisor, ssh, store, agents, addAgent, cancelCalls, calls, logs }
}

const loss = () => new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection was lost.', { status: 502 })

test('an unknown workspace is reported connected', () => {
  const { supervisor } = harness()
  assert.deepEqual(supervisor.stateOf('rw_missing'), { status: 'connected' })
})

test('a lost connection interrupts running root and subagent Sessions, then restores automatically', async () => {
  const { supervisor, addAgent, cancelCalls, calls, logs } = harness()
  addAgent({ id: 'root', cwd: workspace.localPath, depth: 0 })
  addAgent({ id: 'child', cwd: workspace.localPath, depth: 1 })
  addAgent({ id: 'idle', cwd: workspace.localPath, status: 'idle', depth: 0 })
  addAgent({ id: 'other-root', cwd: other.localPath, depth: 0 })

  supervisor.connectionLost(workspace, loss())

  assert.equal(supervisor.stateOf(workspace.id).status, 'reconnecting')
  assert.deepEqual(cancelCalls, [
    { id: 'root', cause: { kind: 'user' }, options: { keepInbox: true } },
    { id: 'child', cause: { kind: 'parent' }, options: { keepInbox: true } },
  ])

  await waitFor(() => supervisor.stateOf(workspace.id).status === 'connected')
  const state = supervisor.stateOf(workspace.id)
  assert.equal(typeof state.restoredAt, 'number')
  assert.equal(calls.disconnects[0], 'rw_1')
  assert.equal(calls.ensures.length, 1)
  assert.equal(typeof calls.ensures[0].options.connectTimeoutMs, 'number')
  assert.ok(calls.ensures[0].options.connectTimeoutMs >= 1000, 'attempt timeout is bounded')
  assert.ok(logs.some(line => line.includes('interrupted 2 running session')))
  assert.ok(logs.some(line => line.includes('restored') || line.includes('healthy again')))
})

test('the automatic window ends disconnected with the last connection error', async () => {
  const harnessed = harness({
    autoWindowMs: 120,
    attemptTimeoutMs: 30,
    retryDelayMs: 10,
    ensureImpl: async () => {
      throw new RemoteWorkspaceError('ssh-connection-refused', 'The SSH server refused the connection.', { status: 502 })
    },
  })
  harnessed.addAgent({ id: 'root', cwd: workspace.localPath, depth: 0 })
  harnessed.supervisor.connectionLost(workspace, loss())
  assert.equal(harnessed.supervisor.stateOf(workspace.id).status, 'reconnecting')

  await waitFor(() => harnessed.supervisor.stateOf(workspace.id).status === 'disconnected')
  const state = harnessed.supervisor.stateOf(workspace.id)
  assert.equal(state.status, 'disconnected')
  assert.equal(state.error.code, 'ssh-connection-refused')
  assert.ok(state.attempt >= 1)
  assert.ok(state.attempt <= 12, `reconnect loop must not spin (attempts: ${state.attempt})`)
  assert.equal(state.autoUntil, undefined)
  assert.equal(harnessed.cancelCalls.length, 1)
  assert.ok(harnessed.logs.some(line => line.includes('reconnect failed')))
})

test('manual reconnect after the automatic window restores the connection', async () => {
  let healthy = false
  const harnessed = harness({
    autoWindowMs: 60,
    attemptTimeoutMs: 30,
    retryDelayMs: 5,
    ensureImpl: async () => {
      if (!healthy) throw new RemoteWorkspaceError('ssh-unreachable', 'The remote host is unreachable.', { status: 502 })
      return { client: {}, status: 'connected' }
    },
  })
  harnessed.supervisor.connectionLost(workspace, loss())
  await waitFor(() => harnessed.supervisor.stateOf(workspace.id).status === 'disconnected')

  healthy = true
  const before = harnessed.calls.ensures.length
  const state = await harnessed.supervisor.reconnect(workspace)
  assert.equal(state.status, 'connected')
  assert.equal(typeof state.restoredAt, 'number')
  assert.ok(harnessed.calls.ensures.length > before)
  assert.ok(harnessed.logs.some(line => line.includes('manual reconnect requested')))
})

test('manual reconnect reports failure as disconnected state without throwing', async () => {
  const harnessed = harness({
    autoWindowMs: 50,
    attemptTimeoutMs: 30,
    retryDelayMs: 5,
    ensureImpl: async () => {
      throw new RemoteWorkspaceError('ssh-unreachable', 'The remote host is unreachable.', { status: 502 })
    },
  })
  harnessed.supervisor.connectionLost(workspace, loss())
  await waitFor(() => harnessed.supervisor.stateOf(workspace.id).status === 'disconnected')

  const state = await harnessed.supervisor.reconnect(workspace)
  assert.equal(state.status, 'disconnected')
  assert.equal(state.error.code, 'ssh-unreachable')
})

test('duplicate loss reports do not start parallel reconnect loops but still interrupt new work', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const harnessed = harness({
    autoWindowMs: 300,
    attemptTimeoutMs: 100,
    retryDelayMs: 5,
    ensureImpl: () => gate,
  })
  harnessed.addAgent({ id: 'root', cwd: workspace.localPath, depth: 0 })
  harnessed.supervisor.connectionLost(workspace, loss())
  await waitFor(() => harnessed.calls.ensures.length === 1)

  harnessed.addAgent({ id: 'late', cwd: workspace.localPath, depth: 0 })
  harnessed.supervisor.connectionLost(workspace, loss())
  assert.deepEqual(harnessed.cancelCalls.map(call => call.id), ['root', 'late'])
  assert.equal(harnessed.calls.ensures.length, 1)

  release({ client: {}, status: 'connected' })
  await waitFor(() => harnessed.supervisor.stateOf(workspace.id).status === 'connected')
  assert.equal(harnessed.calls.ensures.length, 1)
})

test('reconnect on a connected workspace is a no-op', async () => {
  const harnessed = harness()
  const state = await harnessed.supervisor.reconnect(workspace)
  assert.deepEqual(state, { status: 'connected' })
  assert.equal(harnessed.calls.ensures.length, 0)
  assert.equal(harnessed.calls.disconnects.length, 0)
})

test('dispose stops background reconnect and clears recovery state', async () => {
  const harnessed = harness({
    autoWindowMs: 500,
    attemptTimeoutMs: 50,
    retryDelayMs: 10,
    ensureImpl: async () => {
      throw new RemoteWorkspaceError('ssh-connection-refused', 'The SSH server refused the connection.', { status: 502 })
    },
  })
  harnessed.supervisor.connectionLost(workspace, loss())
  await waitFor(() => harnessed.calls.ensures.length >= 1)
  harnessed.supervisor.dispose()
  const settled = harnessed.calls.ensures.length
  await sleep(100)
  assert.equal(harnessed.calls.ensures.length, settled)
  assert.deepEqual(harnessed.supervisor.stateOf(workspace.id), { status: 'connected' })
})

test('a failing cancel is logged and does not stop the other interrupts', () => {
  const harnessed = harness()
  harnessed.addAgent({ id: 'broken', cwd: workspace.localPath, depth: 0, cancelError: new Error('cancel refused') })
  harnessed.addAgent({ id: 'root', cwd: workspace.localPath, depth: 0 })
  harnessed.supervisor.connectionLost(workspace, loss())
  assert.deepEqual(harnessed.cancelCalls.map(call => call.id), ['root'])
  assert.ok(harnessed.logs.some(line => line.includes('cannot interrupt session broken')))
})

test('noteConnected clears a disconnected state and keeps its restore timestamp stable', async () => {
  const harnessed = harness({
    autoWindowMs: 50,
    attemptTimeoutMs: 30,
    retryDelayMs: 5,
    ensureImpl: async () => {
      throw new RemoteWorkspaceError('ssh-unreachable', 'The remote host is unreachable.', { status: 502 })
    },
  })
  harnessed.supervisor.connectionLost(workspace, loss())
  await waitFor(() => harnessed.supervisor.stateOf(workspace.id).status === 'disconnected')

  harnessed.supervisor.noteConnected(workspace)
  const once = harnessed.supervisor.stateOf(workspace.id)
  assert.equal(once.status, 'connected')
  assert.equal(typeof once.restoredAt, 'number')
  harnessed.supervisor.noteConnected(workspace)
  assert.deepEqual(harnessed.supervisor.stateOf(workspace.id), once)
})

test('terminal connection errors are not retried', () => {
  assert.equal(isRetryableConnectionError(new RemoteWorkspaceError('ssh-auth-failed', 'denied')), false)
  assert.equal(isRetryableConnectionError(new RemoteWorkspaceError('host-key-mismatch', 'changed')), false)
  assert.equal(isRetryableConnectionError(new RemoteWorkspaceError('ssh-unreachable', 'down')), true)
  assert.equal(isRetryableConnectionError(new RemoteWorkspaceError('ssh-timeout', 'slow')), true)
})

test('an auth failure ends the reconnect window after one attempt', async () => {
  const harnessed = harness({
    autoWindowMs: 5000,
    attemptTimeoutMs: 100,
    retryDelayMs: 10,
    ensureImpl: async () => {
      throw new RemoteWorkspaceError('ssh-auth-failed', 'SSH authentication failed', { status: 401 })
    },
  })
  harnessed.supervisor.connectionLost(workspace, loss())
  await waitFor(() => harnessed.supervisor.stateOf(workspace.id).status === 'disconnected', 1000)
  assert.equal(harnessed.calls.ensures.length, 1, 'no repeated handshake against rejected credentials')
  assert.equal(harnessed.supervisor.stateOf(workspace.id).error.code, 'ssh-auth-failed')
})

test('forget cancels a reconnect window, clears state and starts a fresh epoch on the next loss', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const harnessed = harness({
    autoWindowMs: 5000,
    attemptTimeoutMs: 100,
    retryDelayMs: 10,
    ensureImpl: () => gate,
  })
  harnessed.supervisor.connectionLost(workspace, loss())
  await waitFor(() => harnessed.calls.ensures.length === 1)
  harnessed.supervisor.forget(workspace.id)
  assert.deepEqual(harnessed.supervisor.stateOf(workspace.id), { status: 'connected' })
  release({ client: {}, status: 'connected' })
  await sleep(80)
  assert.equal(harnessed.calls.ensures.length, 1, 'the forgotten window stops at its next boundary')
  assert.deepEqual(harnessed.supervisor.stateOf(workspace.id), { status: 'connected' })

  harnessed.supervisor.connectionLost(workspace, loss())
  await waitFor(() => harnessed.calls.ensures.length === 2)
  await waitFor(() => harnessed.supervisor.stateOf(workspace.id).status === 'connected')
})

test('a connection restored by another call is not torn down by the reconnect loop', async () => {
  let first = true
  const harnessed = harness({
    autoWindowMs: 2000,
    attemptTimeoutMs: 20,
    retryDelayMs: 80,
    ensureImpl: async () => {
      if (first) {
        first = false
        throw new RemoteWorkspaceError('ssh-unreachable', 'The remote host is unreachable.', { status: 502 })
      }
      return { client: {}, status: 'connected' }
    },
  })
  harnessed.supervisor.connectionLost(workspace, loss())
  await waitFor(() => harnessed.calls.ensures.length === 1)
  harnessed.supervisor.noteConnected(workspace)
  await sleep(200)
  assert.equal(harnessed.calls.ensures.length, 1, 'the loop must not disconnect or retry a healthy connection')
  assert.equal(harnessed.supervisor.stateOf(workspace.id).status, 'connected')
})

test('a lost connection interrupts a Session resolved through workspace membership when cwd is stale', async () => {
  const registry = {
    list: () => [{ id: 'ws-1', defaultEnvironmentId: 'env-1', sessionIds: ['member'] }],
    environments: {
      get: id => (id === 'env-1' ? { resources: [{ kind: 'dir', path: workspace.localPath }] } : undefined),
    },
  }
  const harnessed = harness({ services: { workspaceRegistry: registry } })
  harnessed.addAgent({ id: 'member', cwd: 'C:\\stale\\placeholder', depth: 0 })
  harnessed.addAgent({ id: 'outsider', cwd: 'C:\\stale\\placeholder', depth: 0 })
  harnessed.supervisor.connectionLost(workspace, loss())
  assert.deepEqual(harnessed.cancelCalls.map(entry => entry.id), ['member'])
  await waitFor(() => harnessed.supervisor.stateOf(workspace.id).status === 'connected')
})
