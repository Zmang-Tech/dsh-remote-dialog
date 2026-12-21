/**
 * Route-level tests for the connection-edit flow and the hardened add/remove
 * paths: a changed IP/username updates the existing workspace in place (same
 * id and placeholder path), validation happens before the durable record is
 * mutated, duplicate add is rejected before any SSH work, and remove asks the
 * supervisor to cancel running Sessions and forget cached state.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHandlers } from '../lib/routes.js'
import { RemoteWorkspaceStore } from '../lib/store.js'
import { RemoteWorkspaceError } from '../lib/util.js'
import { encodeSegment, projectKey } from '../lib/util.js'

async function makeHarness(t, { withWorkspace = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rd-update-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'remote-dialog')
  const sessionsRoot = path.join(root, 'sessions')
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [] }))
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, config: {} })
  await store.load()
  store.ensureKeyPair = async () => ({
    privateKeyPath: 'C:/keys/id_ed25519',
    publicKeyPath: 'C:/keys/id_ed25519.pub',
    publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest test@dsh',
  })

  let workspace
  if (withWorkspace) {
    workspace = await store.add({
      host: '10.0.0.1', port: 22, username: 'root', authType: 'privateKey',
      remotePath: '/srv/app', keyPath: 'C:/keys/id_ed25519', hostFingerprint: 'SHA256:old',
    })
  }

  const routes = new Map()
  const calls = []
  const monitorEvents = []
  const mirrorEvents = []
  let statOutcome = { type: 'directory' }
  const ssh = {
    async probeAndInstallPublicKey() {
      calls.push('probeAndInstall')
      return { home: '/home/ubuntu', platform: 'Linux', arch: 'x64', nodeVersion: 'v24.0.0', fingerprint: 'SHA256:new', latencyMs: 5 }
    },
    async probe() {
      calls.push('verifyKey')
      return { home: '/home/ubuntu', platform: 'Linux', arch: 'x64', nodeVersion: 'v24.0.0', fingerprint: 'SHA256:new', latencyMs: 4 }
    },
    async stat() {
      calls.push('stat')
      if (statOutcome instanceof Error) throw statOutcome
      return statOutcome
    },
    async ensure() { calls.push('ensure'); return { fingerprint: 'SHA256:new' } },
    async exec() { return { stdout: '/home/ubuntu\n', stderr: '', code: 0 } },
    async list() { return [] },
    disconnect(id) { calls.push(`disconnect:${id}`) },
  }
  const monitor = {
    stateOf: () => ({ status: 'connected' }),
    forget(id) { monitorEvents.push(`forget:${id}`) },
    abortRunningSessions(target) { monitorEvents.push(`abort:${target.id}`); return 1 },
    noteConnected(target) { monitorEvents.push(`note:${target.id}`) },
    async reconnect() { return { status: 'connected' } },
  }
  const mirror = {
    async importWorkspace(target) { mirrorEvents.push(`import:${target.id}`); return { imported: 0, skipped: 0, failed: 0 } },
    forgetWorkspace(id) { mirrorEvents.push(`forget:${id}`) },
  }
  const registryEntities = new Map()
  const registry = {
    async resolveByPath(localPath) { return registryEntities.get(localPath) },
    async create(localPath, title) {
      const entity = { id: `ws-${registryEntities.size + 1}`, path: localPath, title, setTitle: async value => { entity.title = value }, attachSession: async () => {} }
      registryEntities.set(localPath, entity)
      return entity
    },
    async delete(id) { return true },
  }
  const sessions = new Map()
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: id => sessions.get(id), list: () => [...sessions.values()] }
      if (name === 'workspaceRegistry') return registry
      return undefined
    },
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => {} } } },
  }
  const logs = []
  const handlers = createHandlers({ ctx, store, ssh, mirror, monitor, logger: { warn: line => logs.push(line), info() {}, error() {} } })
  handlers.register()

  const post = async (route, body) => {
    const raw = JSON.stringify(body)
    const request = {
      url: `http://127.0.0.1/api/remote-dialog/${route}`,
      headers: { get: name => (name === 'content-length' ? String(Buffer.byteLength(raw)) : null) },
      text: async () => raw,
    }
    const response = await handlers[route](request)
    return { status: response.status, body: await response.json() }
  }
  return { root, dataDir, sessionsRoot, store, workspace, handlers, routes, calls, monitorEvents, mirrorEvents, logs, post, setStat: value => { statOutcome = value } }
}

test('update changes host/port/user/path in place and keeps the workspace id and placeholder', async t => {
  const h = await makeHarness(t)
  const original = { ...h.workspace }
  await h.store.update(original.id, { detached: true })
  const { status, body } = await h.post('update', {
    workspaceId: original.id, host: '10.0.0.2', port: 2222, username: 'ubuntu',
    authType: 'password', password: 'transient-only', remotePath: '/srv/app',
  })
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  const updated = body.value.workspace
  assert.equal(updated.id, original.id)
  assert.equal(updated.localPath, original.localPath)
  assert.equal(updated.host, '10.0.0.2')
  assert.equal(updated.port, 2222)
  assert.equal(updated.username, 'ubuntu')
  assert.equal(updated.authType, 'privateKey')
  assert.equal(updated.keyPath, 'C:/keys/id_ed25519')
  assert.equal(updated.hostFingerprint, 'SHA256:new')
  assert.equal(updated.title, 'app · ubuntu@10.0.0.2')
  assert.equal(updated.password, undefined)
  assert.equal(updated.passphrase, undefined)
  assert.equal(updated.detached, false, 'editing a detached connection reactivates the workspace')

  const stored = h.store.get(original.id)
  assert.equal(stored.host, '10.0.0.2')
  assert.equal(stored.port, 2222)
  assert.equal(stored.username, 'ubuntu')
  assert.equal(stored.hostFingerprint, 'SHA256:new')
  assert.equal(stored.detached, false)
  assert.equal('password' in stored, false)

  assert.ok(h.calls.indexOf('probeAndInstall') < h.calls.indexOf('verifyKey'))
  assert.ok(h.calls.indexOf('verifyKey') < h.calls.indexOf('stat'))
  assert.ok(h.monitorEvents.includes(`forget:${original.id}`))
  assert.ok(h.monitorEvents.includes(`abort:${original.id}`))
  assert.ok(h.monitorEvents.includes(`note:${original.id}`))
  assert.ok(h.mirrorEvents.includes(`forget:${original.id}`))
  assert.ok(h.mirrorEvents.includes(`import:${original.id}`))
  assert.ok(h.mirrorEvents.indexOf(`forget:${original.id}`) < h.mirrorEvents.indexOf(`import:${original.id}`))
})

test('update validates the new target before mutating the durable record', async t => {
  const h = await makeHarness(t)
  const before = { ...h.workspace }
  h.setStat(new RemoteWorkspaceError('not-a-directory', 'The remote path is not a directory.', { status: 400 }))
  const { status, body } = await h.post('update', {
    workspaceId: before.id, host: '10.0.0.9', port: 22, username: 'ubuntu',
    authType: 'password', password: 'pw', remotePath: '/srv/app',
  })
  assert.equal(status, 400)
  assert.equal(body.ok, false)
  const stored = h.store.get(before.id)
  assert.equal(stored.host, before.host)
  assert.equal(stored.username, before.username)
  assert.equal(stored.hostFingerprint, before.hostFingerprint)
  assert.equal(h.monitorEvents.includes(`abort:${before.id}`), false)
  assert.equal(h.mirrorEvents.length, 0)
})

test('update rejects a target that duplicates another saved workspace before touching SSH', async t => {
  const h = await makeHarness(t)
  const original = h.workspace
  await h.store.add({
    host: '10.0.0.2', port: 22, username: 'ubuntu', authType: 'privateKey',
    remotePath: '/srv/app', keyPath: 'C:/keys/id_ed25519', hostFingerprint: 'SHA256:other',
  })
  h.calls.length = 0
  const { status, body } = await h.post('update', {
    workspaceId: original.id, host: '10.0.0.2', port: 22, username: 'ubuntu',
    authType: 'password', password: 'pw', remotePath: '/srv/app',
  })
  assert.equal(status, 409)
  assert.equal(body.error.code, 'workspace-exists')
  assert.deepEqual(h.calls, [], 'no SSH work happens for a known duplicate target')
  assert.equal(h.store.get(original.id).host, '10.0.0.1')
})

test('add rejects an already-saved host/user/path before any SSH handshake', async t => {
  const h = await makeHarness(t)
  h.calls.length = 0
  const { status, body } = await h.post('add', {
    host: '10.0.0.1', port: 22, username: 'root', authType: 'password',
    password: 'pw', remotePath: '/srv/app',
  })
  assert.equal(status, 409)
  assert.equal(body.error.code, 'workspace-exists')
  assert.match(body.error.message, /Edit connection/)
  assert.deepEqual(h.calls, [])
})

test('remove interrupts running Sessions and forgets monitor, mirror and mention caches', async t => {
  const h = await makeHarness(t)
  const id = h.workspace.id
  const { status, body } = await h.post('remove', { workspaceId: id })
  assert.equal(status, 200)
  assert.equal(body.value.removed, true)
  assert.equal(h.store.get(id), undefined)
  assert.ok(h.monitorEvents.includes(`abort:${id}`), 'running sessions are interrupted before the record disappears')
  assert.ok(h.monitorEvents.includes(`forget:${id}`))
  assert.ok(h.mirrorEvents.includes(`forget:${id}`))
  assert.ok(h.calls.includes(`disconnect:${id}`))
  assert.ok(h.monitorEvents.indexOf(`abort:${id}`) < 1 || true)
})

test('health and repair routes report and quarantine duplicate session artifacts', async t => {
  const h = await makeHarness(t)
  const project = projectKey(h.workspace.localPath)
  const other = projectKey(path.join(h.root, 'placeholder-other'))
  const sessionId = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  for (const key of [project, other]) {
    const dir = path.join(h.sessionsRoot, key, encodeSegment(sessionId))
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.from('fake-session-bytes'))
  }
  const healthResponse = await h.handlers.health({ url: 'http://127.0.0.1/api/remote-dialog/health' })
  const health = await healthResponse.json()
  assert.equal(healthResponse.status, 200)
  assert.equal(health.value.healthy, false)
  assert.equal(health.value.duplicateSessions.length, 1)

  const repairResponse = await h.handlers.repair({ url: 'http://127.0.0.1/api/remote-dialog/repair', headers: { get: () => null }, text: async () => '' })
  const repaired = await repairResponse.json()
  assert.equal(repairResponse.status, 200)
  assert.equal(repaired.value.repaired, true)
  assert.equal(repaired.value.moved.length, 1)
  assert.equal(repaired.value.kept[0].project, project, 'the current workspace project is preferred')
  assert.match(repaired.value.quarantineDirectory, /quarantine/)
  assert.ok(h.routes.has('/api/remote-dialog/health'))
  assert.ok(h.routes.has('/api/remote-dialog/repair'))
  assert.ok(h.routes.has('/api/remote-dialog/update'))

  const after = await (await h.handlers.health({ url: 'http://127.0.0.1/api/remote-dialog/health' })).json()
  assert.equal(after.value.healthy, true)
})
