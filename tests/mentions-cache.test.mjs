/**
 * Mentions route cache and disconnected-state tests.
 *
 * The @ menu fires on every keystroke: raw directory listings are cached by
 * directory, slashless tree scans by workspace, and concurrent identical loads
 * share one request. A disconnected workspace answers immediately instead of
 * holding the next keystroke behind a 20 s SSH connect timeout.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHandlers } from '../lib/routes.js'

const ROOT = '/root/app'
const LOCAL_CWD = '/placeholder/rw_1'

function makeHarness({ entries = {}, search = { directories: '', files: '' }, monitorState = 'connected' } = {}) {
  const calls = { list: 0, exec: 0, commands: [] }
  const ctx = {
    get(name) {
      if (name === 'sessions') {
        return { get: id => (id === 's1' ? { id: 's1', header: { cwd: LOCAL_CWD } } : undefined) }
      }
      return undefined
    },
    connection: { fetch: { register() { return () => {} } } },
  }
  const store = { findByLocalPath: cwd => (cwd === LOCAL_CWD ? { id: 'rw_1', remotePath: ROOT } : undefined) }
  let listGate
  const ssh = {
    async list(_workspace, remotePath) {
      calls.list += 1
      if (listGate !== undefined) await listGate.promise
      return entries[remotePath] ?? []
    },
    async exec(_workspace, command) {
      calls.exec += 1
      calls.commands.push(command)
      return { stdout: command.includes('-type d') ? search.directories : search.files, stderr: '' }
    },
  }
  const monitor = { stateOf: () => ({ status: monitorState }) }
  const handlers = createHandlers({ ctx, store, ssh, mirror: {}, monitor, logger: { warn() {} } })
  handlers.register()
  return {
    calls,
    handlers,
    async query(q) {
      const url = `http://127.0.0.1/api/remote-dialog/mentions?sessionId=s1&q=${encodeURIComponent(q)}`
      const response = await handlers.mentions({ url })
      return { status: response.status, body: await response.json() }
    },
    gateList() {
      let resolve
      const promise = new Promise(done => { resolve = done })
      listGate = { promise }
      return () => { listGate = undefined; resolve() }
    },
  }
}

const dir = (name, path) => ({ name, path, type: 'directory', size: 4096, mtime: 0 })

test('drill fragments in one directory share one raw listing', async () => {
  const h = makeHarness({
    entries: {
      [`${ROOT}/src`]: [
        dir('main.ts', `${ROOT}/src/main.ts`),
        dir('utils', `${ROOT}/src/utils`),
        dir('markdown.css', `${ROOT}/src/markdown.css`),
      ].map(entry => ({ ...entry, type: 'file' })),
    },
  })
  await h.query('src/')
  assert.equal(h.calls.list, 1)
  const second = await h.query('src/ma')
  assert.equal(h.calls.list, 1, 'typing the fragment filters the cached entries, no new SFTP readdir')
  assert.deepEqual(second.body.value.items.map(item => item.path), ['src/main.ts', 'src/markdown.css'])
})

test('slashless type-ahead reuses one workspace tree scan', async () => {
  const h = makeHarness({
    search: {
      directories: './src\n',
      files: './src/main.ts\n./README.md\n',
    },
  })
  await h.query('ma')
  assert.equal(h.calls.exec, 2, 'one scan runs the two find commands once')
  const second = await h.query('mai')
  assert.equal(h.calls.exec, 2, 'the next keystroke filters the cached tree locally')
  assert.deepEqual(second.body.value.items.map(item => item.path), ['src/main.ts'])
})

test('concurrent mention loads for the same directory share one request', async () => {
  const h = makeHarness({
    entries: { [`${ROOT}/src`]: [{ name: 'main.ts', path: `${ROOT}/src/main.ts`, type: 'file', size: 10, mtime: 0 }] },
  })
  const release = h.gateList()
  const first = h.query('src/')
  const second = h.query('src/m')
  await new Promise(resolve => setTimeout(resolve, 5))
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.body.ok, true)
  assert.equal(b.body.ok, true)
  assert.equal(h.calls.list, 1, 'the in-flight listing is shared')
})

test('a disconnected workspace answers immediately without touching SSH', async () => {
  const h = makeHarness({
    monitorState: 'disconnected',
    entries: { [`${ROOT}/src`]: [dir('main.ts', `${ROOT}/src/main.ts`)] },
  })
  const listResult = await h.query('src/')
  assert.deepEqual(listResult.body.value.items, [])
  const searchResult = await h.query('main')
  assert.deepEqual(searchResult.body.value.items, [])
  assert.equal(h.calls.list, 0)
  assert.equal(h.calls.exec, 0)
})
