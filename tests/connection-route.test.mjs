/**
 * Route-level tests for the connection notice:
 * GET /api/remote-dialog/connection reports the Supervisor state for a remote
 * Session, and POST /api/remote-dialog/reconnect triggers the manual reconnect.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHandlers } from '../lib/routes.js'
import { RemoteWorkspaceError } from '../lib/util.js'

const REMOTE_CWD = 'C:\\Users\\x\\.dsh\\remote-dialog\\workspaces\\rw_1'
const LOCAL_CWD = 'D:\\Projects\\local'
const workspace = {
  id: 'rw_1', title: 'demo', host: '10.0.0.1', port: 22, username: 'root',
  remotePath: '/root/app', localPath: REMOTE_CWD,
}

function harness({ state, reconnectResult, reconnectError, withMonitor = true } = {}) {
  const routes = new Map()
  const reconnectCalls = []
  const sessions = new Map([
    ['s1', { id: 's1', header: { cwd: REMOTE_CWD } }],
    ['local', { id: 'local', header: { cwd: LOCAL_CWD } }],
  ])
  const ctx = {
    get(name) {
      return name === 'sessions' ? { get: id => sessions.get(id) } : undefined
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => {}
        },
      },
    },
  }
  const store = {
    findByLocalPath: cwd => (cwd === REMOTE_CWD ? workspace : undefined),
    get: id => (id === workspace.id ? workspace : undefined),
  }
  const monitor = {
    stateOf: id => (id === workspace.id ? state : { status: 'connected' }),
    async reconnect(target) {
      reconnectCalls.push(target.id)
      if (reconnectError) throw reconnectError
      return reconnectResult ?? { status: 'connected', restoredAt: 123 }
    },
  }
  const handlers = createHandlers({
    ctx, store, ssh: {}, mirror: {}, logger: { warn() {} },
    ...(withMonitor ? { monitor } : {}),
  })
  handlers.register()
  return { handlers, routes, reconnectCalls }
}

const getRequest = query => ({
  url: `http://127.0.0.1/api/remote-dialog/connection?${query}`,
  headers: { get: () => null },
})

const postRequest = body => {
  const raw = JSON.stringify(body)
  return {
    url: 'http://127.0.0.1/api/remote-dialog/reconnect',
    headers: { get: name => (name === 'content-length' ? String(Buffer.byteLength(raw)) : null) },
    text: async () => raw,
  }
}

test('connection and reconnect routes are registered', () => {
  const { routes } = harness()
  const connection = routes.get('/api/remote-dialog/connection')
  assert.ok(connection)
  assert.deepEqual(connection.methods, ['GET', 'HEAD'])
  const reconnect = routes.get('/api/remote-dialog/reconnect')
  assert.ok(reconnect)
  assert.deepEqual(reconnect.methods, ['POST'])
})

test('GET connection returns the workspace and live connection state for a remote Session', async () => {
  const state = { status: 'reconnecting', since: 1, autoUntil: 10001, attempt: 2, error: { code: 'ssh-unreachable', message: 'unreachable' } }
  const { handlers } = harness({ state })
  const response = await handlers.connection(getRequest('sessionId=s1'))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.value.workspace.id, 'rw_1')
  assert.equal(body.value.workspace.remotePath, '/root/app')
  assert.deepEqual(body.value.connection, state)
})

test('GET connection reports no connection for local and unknown Sessions', async () => {
  const { handlers } = harness({ state: { status: 'disconnected' } })
  for (const query of ['sessionId=local', 'sessionId=missing']) {
    const response = await handlers.connection(getRequest(query))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(body.value, { workspace: null, connection: null })
  }
})

test('GET connection requires sessionId', async () => {
  const { handlers } = harness()
  const response = await handlers.connection(getRequest(''))
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'missing-session')
})

test('POST reconnect resolves the workspace from the Session and returns the supervisor state', async () => {
  const { handlers, reconnectCalls } = harness({
    reconnectResult: { status: 'disconnected', attempt: 3, error: { code: 'ssh-unreachable', message: 'unreachable' } },
  })
  const response = await handlers.reconnect(postRequest({ sessionId: 's1' }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(reconnectCalls, ['rw_1'])
  assert.equal(body.value.connection.status, 'disconnected')
  assert.equal(body.value.workspace.id, 'rw_1')
})

test('POST reconnect can address a workspace directly', async () => {
  const { handlers, reconnectCalls } = harness()
  const response = await handlers.reconnect(postRequest({ workspaceId: 'rw_1' }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(reconnectCalls, ['rw_1'])
  assert.equal(body.value.connection.status, 'connected')
})

test('POST reconnect rejects unknown workspaces', async () => {
  const { handlers, reconnectCalls } = harness()
  const response = await handlers.reconnect(postRequest({ workspaceId: 'rw_missing' }))
  assert.equal(response.status, 404)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'workspace-not-found')
  assert.deepEqual(reconnectCalls, [])
})

test('POST reconnect surfaces a supervisor failure through the error envelope', async () => {
  const { handlers } = harness({ reconnectError: new RemoteWorkspaceError('ssh-unreachable', 'The remote host is unreachable.', { status: 502 }) })
  const response = await handlers.reconnect(postRequest({ sessionId: 's1' }))
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'ssh-unreachable')
})

test('without a supervisor, connection reports connected and reconnect is unavailable', async () => {
  const { handlers } = harness({ withMonitor: false })
  const info = await handlers.connection(getRequest('sessionId=s1'))
  const infoBody = await info.json()
  assert.deepEqual(infoBody.value.connection, { status: 'connected' })

  const reconnect = await handlers.reconnect(postRequest({ sessionId: 's1' }))
  assert.equal(reconnect.status, 503)
  const reconnectBody = await reconnect.json()
  assert.equal(reconnectBody.error.code, 'plugin-unavailable')
})
