/**
 * Reattaching Sessions after a DSH-side workspace delete.
 *
 * Deleting a remote workspace from DSH's sidebar leaves the Session artifacts
 * in the placeholder project directory and shows them under "Ungrouped".
 * `POST /api/remote-dialog/activate` re-registers the placeholder and attaches
 * those local Sessions again without any SSH round trip.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHandlers } from '../lib/routes.js'
import { RemoteWorkspaceStore } from '../lib/store.js'
import { ensureAllWorkspaceEntities } from '../lib/registry.js'
import { encodeSegment, projectKey } from '../lib/util.js'

const SESSION_ID = 'session-aaaaaaaa-1111-4222-8333-444444444444'

async function makeHarness(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rd-activate-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'remote-dialog')
  const sessionsRoot = path.join(root, 'sessions')
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [] }))
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, config: {} })
  await store.load()
  const workspace = await store.add({
    host: '10.0.0.1', port: 22, username: 'root', authType: 'privateKey',
    remotePath: '/srv/app', keyPath: 'C:/keys/id_ed25519', hostFingerprint: 'SHA256:pin',
  })
  const sessionDir = path.join(sessionsRoot, projectKey(workspace.localPath), encodeSegment(SESSION_ID))
  await fs.mkdir(sessionDir, { recursive: true })
  await fs.writeFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.from('fake-session'))

  const attachments = []
  const created = []
  const entities = new Map()
  const environments = new Map()
  let entitySeq = 0
  const newEntity = (localPath, title, sessionIds = []) => {
    entitySeq += 1
    const entity = {
      id: `ws-${entitySeq}`, title, sessionIds: [...sessionIds],
      defaultEnvironmentId: `env-${entitySeq}`,
      setTitle: async value => { entity.title = value },
      attachSession: async id => { attachments.push(id); if (!entity.sessionIds.includes(id)) entity.sessionIds.push(id) },
    }
    environments.set(entity.defaultEnvironmentId, { resources: [{ kind: 'dir', path: localPath }] })
    return entity
  }
  const registry = {
    entities,
    environments,
    async resolveByPath(localPath) {
      // DSH 0.4 only matches the main directory of an environment.
      for (const entity of entities.values()) {
        const main = environments.get(entity.defaultEnvironmentId)?.resources?.[0]?.path
        if (main === localPath) return entity
      }
      return undefined
    },
    async create(localPath, title) {
      created.push({ localPath, title })
      const entity = newEntity(localPath, title)
      entities.set(localPath, entity)
      return entity
    },
    list: () => [...entities.values()],
    async delete(id) {
      for (const [key, entity] of [...entities.entries()]) {
        if (entity.id === id) entities.delete(key)
      }
      return true
    },
  }
  const routes = new Map()
  const sshCalls = []
  const ssh = new Proxy({}, { get: (_target, property) => (...args) => { sshCalls.push(String(property)); throw new Error(`unexpected ssh call: ${String(property)}`) } })
  const monitor = { abortRunningSessions: () => 0, forget() {}, stateOf: () => ({ status: 'connected' }) }
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessions') return { get: () => undefined, list: () => [] }
      return undefined
    },
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => {} } } },
  }
  const handlers = createHandlers({ ctx, store, ssh, mirror: {}, monitor, logger: { warn() {} } })
  handlers.register()
  return {
    root, dataDir, sessionsRoot, store, workspace, attachments, created, entities, environments, registry, routes, handlers, sshCalls,
    addEntity({ mainDirectory, extraDirectories = [], title = 'multi', sessionIds = [] }) {
      const entity = newEntity(mainDirectory, title, sessionIds)
      environments.get(entity.defaultEnvironmentId).resources.push(
        ...extraDirectories.map(directory => ({ kind: 'dir', path: directory })),
      )
      entities.set(mainDirectory, entity)
      return entity
    },
    async activate(id) {
      const raw = JSON.stringify({ workspaceId: id })
      const response = await handlers.activate({
        url: 'http://127.0.0.1/api/remote-dialog/activate',
        headers: { get: name => (name === 'content-length' ? String(Buffer.byteLength(raw)) : null) },
        text: async () => raw,
      })
      return { status: response.status, body: await response.json() }
    },
  }
}

test('activate re-registers a detached workspace and reattaches its local Sessions without SSH', async t => {
  const h = await makeHarness(t)
  await h.store.update(h.workspace.id, { detached: true })
  const { status, body } = await h.activate(h.workspace.id)
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.value.workspace.detached, false)
  assert.equal(h.store.get(h.workspace.id).detached, false)
  assert.equal(h.entities.has(h.workspace.localPath), true, 'the DSH workspace registration is back')
  assert.equal(h.created.length, 1)
  assert.deepEqual(h.attachments, [SESSION_ID], 'the ungrouped local Session is attached to the restored workspace')
  assert.deepEqual(h.sshCalls, [], 'activation never waits for a disconnected SSH host')
  assert.ok(h.routes.has('/api/remote-dialog/activate'))
})

test('startup entity restoration skips detached workspaces', async t => {
  const h = await makeHarness(t)
  await h.store.update(h.workspace.id, { detached: true })
  const logger = { warn() {} }
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return h.registry
      return undefined
    },
  }
  const entities = await ensureAllWorkspaceEntities(ctx, h.store, logger)
  assert.equal(entities.size, 0)
  assert.equal(h.created.length, 0, 'a workspace the user removed is not resurrected at startup')
  assert.equal(h.entities.size, 0)
})

test('activate also reattaches Sessions for a normal saved workspace whose grouping was lost', async t => {
  const h = await makeHarness(t)
  const { status, body } = await h.activate(h.workspace.id)
  assert.equal(status, 200)
  assert.equal(body.value.workspace.detached, false)
  assert.deepEqual(h.attachments, [SESSION_ID])
  assert.equal(h.created.length, 1)
})

test('activate reuses a multi-folder workspace entity when the placeholder is a secondary folder', async t => {
  const h = await makeHarness(t)
  const mainPath = path.join(h.root, 'local-project')
  await fs.mkdir(mainPath, { recursive: true })
  const existing = h.addEntity({
    mainDirectory: mainPath,
    extraDirectories: [h.workspace.localPath],
    title: h.workspace.title,
  })

  const { status, body } = await h.activate(h.workspace.id)
  assert.equal(status, 200)
  assert.equal(body.value.entityId, existing.id)
  assert.equal(h.created.length, 0, 'the existing multi-folder registration is reused')
  assert.deepEqual(h.attachments, [SESSION_ID], 'Sessions are reattached to the reused entity')
})