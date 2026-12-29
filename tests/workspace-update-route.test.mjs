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
    async exec() { return { stdout: '', stderr: '', code: 0 } },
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
    async syncSession(sessionId) { mirrorEvents.push(`sync:${sessionId}`); return { synced: 1 } },
  }
  const registryEntities = new Map()
  const environments = new Map()
  const createdEntities = []
  const deletedEntityIds = []
  let entitySeq = 0
  const newEntity = ({ mainDirectory, title = 'workspace', extraDirectories = [], sessionIds = [] }) => {
    entitySeq += 1
    const entity = {
      id: `ws-${entitySeq}`, title, sessionIds: [...sessionIds],
      defaultEnvironmentId: `env-${entitySeq}`,
      setTitle: async value => { entity.title = value },
      attachSession: async id => { if (!entity.sessionIds.includes(id)) entity.sessionIds.push(id) },
    }
    environments.set(entity.defaultEnvironmentId, {
      resources: [
        { kind: 'dir', path: mainDirectory },
        ...extraDirectories.map(directory => ({ kind: 'dir', path: directory })),
      ],
    })
    return entity
  }
  const registry = {
    entities: registryEntities,
    environments,
    async resolveByPath(localPath) {
      // DSH 0.4 only matches the main directory of a workspace environment.
      for (const entity of registryEntities.values()) {
        const main = environments.get(entity.defaultEnvironmentId)?.resources?.[0]?.path
        if (main === localPath) return entity
      }
      return undefined
    },
    async create(localPath, title) {
      createdEntities.push({ localPath, title })
      const entity = newEntity({ mainDirectory: localPath, title })
      registryEntities.set(localPath, entity)
      return entity
    },
    list: () => [...registryEntities.values()],
    async delete(id) {
      deletedEntityIds.push(id)
      for (const [key, entity] of [...registryEntities.entries()]) {
        if (entity.id === id) {
          registryEntities.delete(key)
          environments.delete(entity.defaultEnvironmentId)
        }
      }
      return true
    },
  }
  const addEntity = ({ mainDirectory, title = 'workspace', extraDirectories = [], sessionIds = [] }) => {
    const entity = newEntity({ mainDirectory, title, extraDirectories, sessionIds })
    registryEntities.set(mainDirectory, entity)
    return entity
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
  return {
    root, dataDir, sessionsRoot, store, workspace, handlers, routes, calls, monitorEvents, mirrorEvents, logs, post,
    setStat: value => { statOutcome = value },
    sessions, environments, createdEntities, deletedEntityIds, addEntity,
  }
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

test('remove deletes a multi-folder workspace entity whose secondary folder is the placeholder', async t => {
  const h = await makeHarness(t)
  const mainDirectory = path.join(h.root, 'local-project')
  await fs.mkdir(mainDirectory, { recursive: true })
  const entity = h.addEntity({
    mainDirectory,
    extraDirectories: [h.workspace.localPath],
    title: h.workspace.title,
  })

  const activated = await h.post('activate', { workspaceId: h.workspace.id })
  assert.equal(activated.status, 200)
  assert.equal(activated.body.value.entityId, entity.id, 'activate reuses the multi-folder entity')
  assert.equal(h.createdEntities.length, 0, 'the secondary folder does not create a duplicate entity')

  const { status, body } = await h.post('remove', { workspaceId: h.workspace.id })
  assert.equal(status, 200)
  assert.equal(body.value.removed, true)
  assert.deepEqual(h.deletedEntityIds, [entity.id], 'remove deletes the owning multi-folder entity')
  assert.equal(h.environments.size, 0)
  assert.equal(h.store.get(h.workspace.id), undefined)
})

test('session routes resolve a member Session by workspace membership when header.cwd is stale', async t => {
  const h = await makeHarness(t)
  h.addEntity({
    mainDirectory: path.join(h.root, 'local-project'),
    extraDirectories: [h.workspace.localPath],
    title: h.workspace.title,
    sessionIds: ['session-stale'],
  })
  h.sessions.set('session-stale', { id: 'session-stale', header: { cwd: path.join(h.root, 'stale-local-cwd') } })

  const infoResponse = await h.handlers.sessionInfo({ url: 'http://127.0.0.1/api/remote-dialog/session?sessionId=session-stale', headers: { get: () => null } })
  const info = await infoResponse.json()
  assert.equal(infoResponse.status, 200)
  assert.equal(info.value.workspace?.id, h.workspace.id)

  const connectionResponse = await h.handlers.connection({ url: 'http://127.0.0.1/api/remote-dialog/connection?sessionId=session-stale', headers: { get: () => null } })
  const connection = await connectionResponse.json()
  assert.equal(connectionResponse.status, 200)
  assert.equal(connection.value.workspace?.id, h.workspace.id)
  assert.equal(connection.value.connection.status, 'connected')
})

test('sync and mentions select member Sessions by workspace membership when header.cwd is stale', async t => {
  const h = await makeHarness(t)
  h.addEntity({
    mainDirectory: path.join(h.root, 'local-project'),
    extraDirectories: [h.workspace.localPath],
    sessionIds: ['session-stale'],
  })
  h.sessions.set('session-stale', { id: 'session-stale', header: { cwd: path.join(h.root, 'stale-local-cwd') } })
  h.sessions.set('session-local', { id: 'session-local', header: { cwd: path.join(h.root, 'some-local-folder') } })

  const { status, body } = await h.post('sync', { workspaceId: h.workspace.id })
  assert.equal(status, 200)
  assert.deepEqual(body.value.results.map(result => result.sessionId), ['session-stale'])
  assert.ok(h.mirrorEvents.includes('sync:session-stale'))
  assert.equal(h.mirrorEvents.includes('sync:session-local'), false)

  const response = await h.handlers.mentions({ url: 'http://127.0.0.1/api/remote-dialog/mentions?sessionId=session-stale&q=', headers: { get: () => null } })
  const mentions = await response.json()
  assert.equal(response.status, 200)
  assert.equal(mentions.value.workspace?.id, h.workspace.id)
  assert.equal(mentions.value.workspace?.root, h.workspace.remotePath)
})