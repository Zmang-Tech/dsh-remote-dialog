/**
 * Client-side gateway retry tests.
 *
 * The browser half must wait for the Client workspace service to appear (it is
 * undefined while workspaceController is not ACTIVE) and retry transient
 * gateway failures with a bounded exponential backoff instead of falling
 * through to the shipped one-shot create call and its red folder-error modal.
 *
 * DSH 0.4.0-rc.1 keeps the same IWorkspaces.create({ path }) contract and
 * WorkspaceCreateError message shape ("workspace create failed: <code>: ...")
 * that these retries classify.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const SOURCE = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** Convert a VM-realm value to a plain value so strict deep equality checks structure, not realm prototypes. */
const plain = value => JSON.parse(JSON.stringify(value))

function loadTesting() {
  let definition
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    console: { warn() {}, error() {}, log() {} },
    fetch: async () => { throw new Error('no fetch in unit test') },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'dsh-remote-dialog/client.js' })
  const react = {
    createElement: () => ({}),
    useState: initial => [initial, () => {}],
    useEffect: () => {},
    useRef: initial => ({ current: initial }),
    useCallback: fn => fn,
  }
  const plugin = definition.factory(name => {
    if (name === 'react') return react
    throw new Error(`unexpected require: ${name}`)
  })
  return plugin.__testing__
}

const { isTransientGatewayError, registerWorkspacePath, retryDelay } = loadTesting()

const fast = { retryDelay: () => 2, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) }

test('transient gateway codes are classified and business errors are not', () => {
  for (const message of [
    'workspace create failed: gateway/service-unavailable: workspace/create: active Service "workspaceController" is unavailable',
    'workspace create failed: gateway/peer-disposed: the calling Peer has been disposed',
    'workspace create failed: gateway/invocation-unavailable: no active Remote method exports this endpoint',
    'workspace create failed: gateway/definition-unavailable: strict definition was withdrawn',
    'workspace create failed: gateway/method-unavailable: no active Remote method exports this endpoint',
    'workspace create failed: gateway/context-unavailable: calling context is unavailable',
    'workspace create failed: gateway/lookup-unavailable: lookup is unavailable',
    'Remote method workspace/create is no longer mounted',
    'Failed to fetch',
    'HTTP 502',
  ]) {
    assert.equal(isTransientGatewayError(new Error(message)), true, message)
  }
  for (const message of [
    'workspace create failed: workspace/invalid-path: cannot create a Workspace at "C:/x"',
    'workspace create failed: workspace/not-found: workspace is gone',
    'path is not a directory',
    'ENOENT: no such file or directory',
  ]) {
    assert.equal(isTransientGatewayError(new Error(message)), false, message)
  }
})

test('retryDelay backs off exponentially and caps at four seconds', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map(retryDelay), [250, 500, 1000, 2000, 4000, 4000, 4000])
})

test('registerWorkspacePath waits for the workspace service to appear, then creates with { path }', async () => {
  let polls = 0
  let service
  const calls = []
  const ctx = {
    get(name) {
      assert.equal(name, 'workspaces')
      polls += 1
      return service
    },
  }
  const pending = registerWorkspacePath(ctx, '/tmp/remote-placeholder', { deadlineMs: 1000, ...fast })
  setTimeout(() => {
    service = { async create(input) { calls.push(input); return { workspaceId: 'ws-1' } } }
  }, 20)
  assert.equal(await pending, true)
  assert.equal(calls.length, 1)
  // DSH 0.4 IWorkspaces.create still takes exactly { path }.
  assert.deepEqual(Object.keys(calls[0]), ['path'])
  assert.equal(calls[0].path, '/tmp/remote-placeholder')
  assert.ok(polls >= 2, 'the undefined service state is retried, not skipped')
})

test('registerWorkspacePath retries transient gateway failures until create succeeds', async () => {
  let attempts = 0
  const service = {
    async create() {
      attempts += 1
      if (attempts < 3) {
        throw new Error('workspace create failed: gateway/service-unavailable: active Service "workspaceController" is unavailable')
      }
      return { workspaceId: 'ws-1' }
    },
  }
  assert.equal(await registerWorkspacePath({ get: () => service }, '/tmp/p', { deadlineMs: 1000, ...fast }), true)
  assert.equal(attempts, 3)
})

test('registerWorkspacePath retries the 0.4 WorkspaceCreateError gateway shape', async () => {
  let attempts = 0
  const service = {
    async create(input) {
      attempts += 1
      assert.deepEqual(plain(input), { path: '/tmp/p' })
      if (attempts < 2) {
        const error = new Error('workspace create failed: gateway/service-unavailable: workspace/create: active Service "workspaceController" is unavailable')
        error.name = 'WorkspaceCreateError'
        error.rpcError = { code: 'gateway/service-unavailable', message: 'workspace/create: active Service "workspaceController" is unavailable' }
        throw error
      }
      return { workspaceId: 'ws-1' }
    },
  }
  assert.equal(await registerWorkspacePath({ get: () => service }, '/tmp/p', { deadlineMs: 1000, ...fast }), true)
  assert.equal(attempts, 2)
})

test('registerWorkspacePath throws a non-transient failure immediately', async () => {
  let attempts = 0
  const failure = new Error('workspace create failed: workspace/invalid-path: not a directory')
  const service = { async create() { attempts += 1; throw failure } }
  await assert.rejects(
    () => registerWorkspacePath({ get: () => service }, '/tmp/p', { deadlineMs: 1000, ...fast }),
    error => error === failure,
  )
  assert.equal(attempts, 1)
})

test('registerWorkspacePath times out with a gateway/service-unavailable error when the service never appears', async () => {
  await assert.rejects(
    () => registerWorkspacePath({ get: () => undefined }, '/tmp/p', { deadlineMs: 30, ...fast }),
    error => {
      assert.equal(error.code, 'gateway/service-unavailable')
      assert.match(error.message, /not mounted yet/)
      return true
    },
  )
})
