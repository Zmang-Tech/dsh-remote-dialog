/**
 * Route-level regression tests for GET /api/remote-dialog/mentions.
 *
 * They pin the browser-facing contract the @ menu depends on: the workspace
 * root is advertised for absolute chip references, listed entries keep relative
 * paths, a drilled query lists the next directory, a slashless query searches,
 * and exclusions match the shipped local file search.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHandlers } from '../lib/routes.js'

const ROOT = '/root/RobotChatSystem'
const LOCAL_CWD = '/local/placeholder/rw_1'

/** Build a handler set whose ONLY remote surface is /leaf, with a fake SSH layer. */
function harness({ root = ROOT, entries = {}, search = { directories: '', files: '' } } = {}) {
  const routes = new Map()
  const ctx = {
    get(name) {
      if (name === 'sessions') {
        return { get: id => (id === 's1' ? { id: 's1', header: { cwd: LOCAL_CWD } } : undefined) }
      }
      return undefined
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
    findByLocalPath: cwd => (cwd === LOCAL_CWD ? { id: 'rw_1', remotePath: root } : undefined),
  }
  const ssh = {
    async list(_workspace, remotePath) {
      return entries[remotePath] ?? []
    },
    async exec(_workspace, command) {
      return { stdout: command.includes('-type d') ? search.directories : search.files, stderr: '' }
    },
  }
  const handlers = createHandlers({ ctx, store, ssh, mirror: {}, logger: { warn() {} } })
  handlers.register()
  assert.ok(routes.has('/api/remote-dialog/mentions'), 'mentions route is registered')
  return {
    async query(q, sessionId = 's1') {
      const url = `http://127.0.0.1/api/remote-dialog/mentions?sessionId=${encodeURIComponent(sessionId)}&q=${encodeURIComponent(q)}`
      const response = await handlers.mentions({ url })
      return { status: response.status, body: await response.json() }
    },
  }
}

const dir = (name, path) => ({ name, path, type: 'directory', size: 4096, mtime: 0 })
const file = (name, path, size = 10) => ({ name, path, type: 'file', size, mtime: 0 })

test('an empty query lists the workspace root with relative paths', async () => {
  const { query } = harness({
    entries: {
      [ROOT]: [
        dir('.musa_shim', `${ROOT}/.musa_shim`),
        dir('configs', `${ROOT}/configs`),
        dir('node_modules', `${ROOT}/node_modules`),
        dir('source_codes', `${ROOT}/source_codes`),
        file('output_tts.wav', `${ROOT}/output_tts.wav`, 238000),
        file('run_tts.sh', `${ROOT}/run_tts.sh`, 120),
      ],
    },
  })
  const { body } = await query('')
  assert.equal(body.ok, true)
  assert.equal(body.value.workspace.root, ROOT)
  assert.deepEqual(body.value.items.map(item => item.path), ['configs', 'source_codes', 'output_tts.wav', 'run_tts.sh'])
  assert.deepEqual(body.value.items.map(item => item.kind), ['directory', 'directory', 'file', 'file'])
})

test('a drilled query lists the next directory, so descent keeps working', async () => {
  const { query } = harness({
    entries: {
      [`${ROOT}/source_codes`]: [
        dir('utils', `${ROOT}/source_codes/utils`),
        file('main.py', `${ROOT}/source_codes/main.py`, 2048),
      ],
    },
  })
  const { body } = await query('source_codes/')
  assert.equal(body.ok, true)
  assert.deepEqual(body.value.items.map(item => item.path), ['source_codes/utils', 'source_codes/main.py'])
  assert.deepEqual(body.value.items.map(item => item.kind), ['directory', 'file'])
})

test('a typed fragment filters within the drilled directory', async () => {
  const { query } = harness({
    entries: {
      [`${ROOT}/src`]: [
        dir('utils', `${ROOT}/src/utils`),
        file('main.ts', `${ROOT}/src/main.ts`),
        file('markdown.css', `${ROOT}/src/markdown.css`),
      ],
    },
  })
  const { body } = await query('src/ma')
  assert.deepEqual(body.value.items.map(item => item.path), ['src/main.ts', 'src/markdown.css'])
})

test('absolute spellings inside the workspace return relative rows', async () => {
  const { query } = harness({
    entries: {
      [`${ROOT}/source_codes`]: [file('main.py', `${ROOT}/source_codes/main.py`, 2048)],
    },
  })
  const { body } = await query(`${ROOT}/source_codes/`)
  assert.deepEqual(body.value.items, [{ path: 'source_codes/main.py', kind: 'file' }])
})

test('absolute spellings outside the workspace yield nothing', async () => {
  const { query } = harness()
  const { body } = await query('/etc/')
  assert.equal(body.ok, true)
  assert.deepEqual(body.value.items, [])
})

test('parent traversal and excluded directories yield nothing', async () => {
  const { query } = harness()
  for (const q of ['../etc/', 'node_modules/', 'src/node_modules/', 'dist/', '.git/']) {
    const { body } = await query(q)
    assert.deepEqual(body.value.items, [], q)
  }
})

test('a slashless query searches the workspace tree and ranks directory rows first', async () => {
  const { query } = harness({
    search: {
      directories: './source_codes\n./src\n',
      files: './source_codes/main.py\n./README.md\n./src/domain.ts\n',
    },
  })
  const { body } = await query('main')
  assert.equal(body.ok, true)
  assert.deepEqual(body.value.items.map(item => item.path), ['source_codes/main.py', 'src/domain.ts'])
})

test('workspace search hides dot paths unless the query opts into them', async () => {
  const { query } = harness({
    search: {
      directories: './.config\n./src\n',
      files: './.config/app.json\n./src/config.ts\n',
    },
  })
  const hidden = await query('config')
  assert.deepEqual(hidden.body.value.items.map(item => item.path), ['src/config.ts'])
  const optedIn = await query('.config')
  assert.deepEqual(optedIn.body.value.items.map(item => item.path), ['.config', '.config/app.json'])
})

test('a session without a remote workspace gets no candidates', async () => {
  const { query } = harness()
  const { body } = await query('', 'unknown-session')
  assert.equal(body.ok, true)
  assert.deepEqual(body.value.items, [])
  assert.equal(body.value.workspace, null)
})

test('a missing sessionId is rejected', async () => {
  const { query } = harness()
  const { status, body } = await query('', '')
  assert.equal(status, 400)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'missing-session')
})
