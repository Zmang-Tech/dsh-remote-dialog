/**
 * Regression tests for the remote workspace registration bridge.
 *
 * The Host registers remote workspaces through `ctx.workspaceRegistry`; a
 * registration used to fail for good when the local placeholder directory was
 * missing or when the workspace services were momentarily unavailable while the
 * profile recomposed. These tests cover the recovery paths that keep a remote
 * workspace registered.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ensureAllWorkspaceEntities, ensurePlaceholderPath, ensureWorkspaceEntity, findRemoteWorkspaceForSession,
  findWorkspaceEntityByDirectory, isTransientWorkspaceError, workspaceForSession,
} from '../lib/registry.js'
import { samePath } from '../lib/store.js'

/** Build an isolated data directory. */
function makeDataDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-dialog-registry-'))
  return {
    root,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    },
  }
}

/** Stored remote workspace record with a placeholder under `root`. */
function makeRecord(root, id = 'rw-test') {
  return {
    id,
    host: '127.0.0.1',
    port: 22,
    username: 'root',
    remotePath: '/srv/project',
    localPath: path.join(root, 'workspaces', id),
    title: 'project · root@127.0.0.1',
  }
}

/** Minimal workspace entity as the registry hands it out. */
function makeEntity(record, override = {}) {
  return {
    id: `ws-${record.id}`,
    path: record.localPath,
    title: record.title,
    ...override,
    setTitleCalls: [],
    async setTitle(value) {
      this.title = value
      this.setTitleCalls.push(value)
    },
  }
}

/** Registry stub recording calls and failing on demand. */
function makeRegistry(record, plan = {}) {
  const calls = { create: [], resolve: [] }
  const failures = [...(plan.createFailures ?? [])]
  let entity = plan.existing
  return {
    calls,
    async resolveByPath(target) {
      calls.resolve.push(target)
      return entity
    },
    async create(target, title) {
      calls.create.push({ target, title })
      const failure = failures.shift()
      if (failure !== undefined) throw failure
      entity = makeEntity({ ...record, localPath: target, title: title ?? record.title })
      return entity
    },
  }
}

/** Context stub exposing one service. */
function makeCtx(services) {
  return {
    get(name) {
      return services[name]
    },
  }
}

test('isTransientWorkspaceError separates recomposition gaps from rejected paths', () => {
  assert.equal(isTransientWorkspaceError(new Error('workspace registry is not started yet')), true)
  assert.equal(isTransientWorkspaceError(new Error('gateway/service-unavailable: active Service "workspaceController" is unavailable')), true)
  assert.equal(isTransientWorkspaceError(new Error('Remote method workspace/create is no longer mounted')), true)
  assert.equal(isTransientWorkspaceError(new Error('ENOENT: no such file or directory')), false)
  assert.equal(isTransientWorkspaceError(new Error('path is not a directory')), false)
})

test('ensureWorkspaceEntity recreates a missing placeholder and returns the registration', async t => {
  const data = makeDataDir()
  t.after(() => data.cleanup())
  const record = makeRecord(data.root)
  const registry = makeRegistry(record)
  const store = { localPathFor: id => path.join(data.root, 'workspaces', id) }
  const ctx = makeCtx({ workspaceRegistry: registry })

  assert.equal(fs.existsSync(record.localPath), false)
  const entity = await ensureWorkspaceEntity(ctx, store, record)

  assert.ok(entity, 'registration is returned')
  assert.equal(fs.existsSync(record.localPath), true, 'placeholder directory is recreated')
  assert.equal(registry.calls.create.length, 1)
  assert.equal(path.resolve(registry.calls.create[0].target), path.resolve(record.localPath))
  assert.equal(record.localPath, entity.path, 'canonical path is written back to the record')
})

test('ensureWorkspaceEntity retries a transient registry failure', async t => {
  const data = makeDataDir()
  t.after(() => data.cleanup())
  const record = makeRecord(data.root)
  const registry = makeRegistry(record, {
    createFailures: [
      new Error('workspace registry is not started yet'),
      new Error('gateway/service-unavailable: active Service "workspaceController" is unavailable'),
    ],
  })
  const store = { localPathFor: id => path.join(data.root, 'workspaces', id) }
  const ctx = makeCtx({ workspaceRegistry: registry })

  const entity = await ensureWorkspaceEntity(ctx, store, record)
  assert.ok(entity)
  assert.equal(registry.calls.create.length, 3)
})

test('ensureWorkspaceEntity keeps a non-transient failure', async t => {
  const data = makeDataDir()
  t.after(() => data.cleanup())
  const record = makeRecord(data.root)
  const registry = makeRegistry(record, {
    createFailures: [new Error('ENOENT: no such file or directory')],
  })
  const store = { localPathFor: id => path.join(data.root, 'workspaces', id) }
  const ctx = makeCtx({ workspaceRegistry: registry })

  await assert.rejects(() => ensureWorkspaceEntity(ctx, store, record), /ENOENT/)
  assert.equal(registry.calls.create.length, 1, 'a rejected path is not retried')
})

test('ensureWorkspaceEntity reuses an existing registration and refreshes its title', async t => {
  const data = makeDataDir()
  t.after(() => data.cleanup())
  const record = makeRecord(data.root)
  const existing = makeEntity(record, { title: 'old title' })
  const registry = makeRegistry(record, { existing })
  const store = { localPathFor: id => path.join(data.root, 'workspaces', id) }
  const ctx = makeCtx({ workspaceRegistry: registry })

  const entity = await ensureWorkspaceEntity(ctx, store, record)
  assert.equal(entity, existing)
  assert.equal(registry.calls.create.length, 0)
  assert.deepEqual(existing.setTitleCalls, [record.title])
})

test('ensureAllWorkspaceEntities keeps registering after one workspace fails', async t => {
  const data = makeDataDir()
  t.after(() => data.cleanup())
  const good = makeRecord(data.root, 'rw-good')
  const bad = makeRecord(data.root, 'rw-bad')
  const registry = {
    async resolveByPath() {
      return undefined
    },
    async create(target, title) {
      if (target.includes('rw-bad')) throw new Error('path is not a directory')
      const record = target.includes('rw-good') ? good : bad
      return makeEntity({ ...record, localPath: target, title: title ?? record.title })
    },
  }
  const store = {
    localPathFor: id => path.join(data.root, 'workspaces', id),
    list: () => [bad, good],
  }
  const warnings = []
  const ctx = makeCtx({ workspaceRegistry: registry })

  const entities = await ensureAllWorkspaceEntities(ctx, store, { warn: message => warnings.push(message) })
  assert.deepEqual([...entities.keys()], ['rw-good'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /cannot register workspace rw-bad/)
})

test('ensurePlaceholderPath leaves a normal directory untouched', async t => {
  const data = makeDataDir()
  t.after(() => data.cleanup())
  const record = makeRecord(data.root)
  fs.mkdirSync(record.localPath, { recursive: true })
  const store = { localPathFor: id => path.join(data.root, 'workspaces', id) }

  const resolved = await ensurePlaceholderPath(store, record)
  assert.equal(fs.realpathSync(record.localPath), resolved)
})

/** Modern DSH 0.4 workspace entity owning one environment. */
function makeModernEntity({ id = 'ws-multi', title = 'multi', environmentId = 'env-multi', sessionIds = [] } = {}) {
  return {
    id,
    title,
    defaultEnvironmentId: environmentId,
    sessionIds: [...sessionIds],
    setTitleCalls: [],
    async setTitle(value) {
      this.title = value
      this.setTitleCalls.push(value)
    },
  }
}

/** Registry stub exposing DSH 0.4 environments; resolveByPath matches main directories only. */
function makeModernRegistry(entities = [], resourcesByEnvironment = {}) {
  const environments = new Map(Object.entries(resourcesByEnvironment))
  const calls = { resolve: [], list: 0 }
  return {
    calls,
    environments: {
      get: id => environments.get(id),
      mainDirectory: id => environments.get(id)?.resources?.[0]?.path,
    },
    async resolveByPath(target) {
      calls.resolve.push(target)
      for (const entity of entities) {
        const main = environments.get(entity.defaultEnvironmentId)?.resources?.[0]?.path
        if (main !== undefined && samePath(main, target)) return entity
      }
      return undefined
    },
    list() {
      calls.list += 1
      return entities
    },
  }
}

test('findWorkspaceEntityByDirectory finds a multi-folder workspace through its environment', async () => {
  const main = path.join(os.tmpdir(), 'dsh-rd-main-folder')
  const secondary = path.join(os.tmpdir(), 'dsh-rd-secondary-folder')
  const entity = makeModernEntity()
  const registry = makeModernRegistry([entity], {
    'env-multi': { resources: [{ kind: 'dir', path: main }, { kind: 'dir', path: secondary }] },
  })

  assert.equal(await findWorkspaceEntityByDirectory(registry, secondary), entity)
  assert.equal(await findWorkspaceEntityByDirectory(registry, main), entity, 'the main folder still resolves')
  assert.equal(await findWorkspaceEntityByDirectory(registry, path.join(os.tmpdir(), 'dsh-rd-unknown-folder')), undefined)
  assert.equal(registry.calls.list, 2, 'resolveByPath hits skip the scan; misses scan the entity list')
})

test('findWorkspaceEntityByDirectory falls back to legacy entity.path and tolerates environment failures', async () => {
  const record = makeRecord(path.join(os.tmpdir(), 'dsh-rd-legacy-root'))
  const legacy = makeEntity(record)
  const legacyRegistry = { async resolveByPath() { return undefined }, list: () => [legacy] }
  assert.equal(await findWorkspaceEntityByDirectory(legacyRegistry, record.localPath), legacy)

  const broken = { ...makeModernEntity({ environmentId: 'env-broken' }), path: record.localPath }
  const brokenRegistry = {
    async resolveByPath() { return undefined },
    list: () => [broken],
    environments: {
      get() { throw new Error('environment table is unavailable') },
      mainDirectory() { throw new Error('environment table is unavailable') },
    },
  }
  assert.equal(await findWorkspaceEntityByDirectory(brokenRegistry, record.localPath), broken)

  const bare = makeModernEntity({ environmentId: 'env-broken' })
  const bareRegistry = { ...brokenRegistry, list: () => [bare] }
  assert.equal(await findWorkspaceEntityByDirectory(bareRegistry, record.localPath), undefined)
})

test('ensureWorkspaceEntity reuses a multi-folder entity when the placeholder is a secondary folder', async t => {
  const data = makeDataDir()
  t.after(() => data.cleanup())
  const record = makeRecord(data.root)
  const main = path.join(data.root, 'local-project')
  fs.mkdirSync(main, { recursive: true })
  const existing = makeModernEntity({ title: 'old title' })
  const registry = makeModernRegistry([existing], {
    'env-multi': { resources: [{ kind: 'dir', path: main }, { kind: 'dir', path: record.localPath }] },
  })
  const creates = []
  registry.create = async (target, title) => { creates.push({ target, title }); return existing }
  const store = { localPathFor: id => path.join(data.root, 'workspaces', id) }
  const ctx = makeCtx({ workspaceRegistry: registry })

  const entity = await ensureWorkspaceEntity(ctx, store, record)
  assert.equal(entity, existing, 'the existing multi-folder registration is reused')
  assert.equal(creates.length, 0, 'no duplicate workspace is created for the secondary folder')
  assert.deepEqual(existing.setTitleCalls, [record.title])
})

test('findRemoteWorkspaceForSession resolves by workspace membership when header.cwd differs or is stale', () => {
  const remote = { id: 'rw-remote', localPath: '/placeholders/rw-remote' }
  const other = { id: 'rw-other', localPath: '/placeholders/rw-other' }
  const entity = makeModernEntity({ sessionIds: ['session-member', 'session-on-secondary'] })
  const registry = makeModernRegistry([entity], {
    'env-multi': {
      resources: [
        { kind: 'dir', path: remote.localPath },
        { kind: 'dir', path: '/local/secondary-folder' },
      ],
    },
  })
  const sessions = new Map([
    ['session-member', { id: 'session-member', header: { cwd: other.localPath } }],
    ['session-on-secondary', { id: 'session-on-secondary', header: { cwd: '/stale/or/missing' } }],
    ['session-other', { id: 'session-other', header: { cwd: other.localPath } }],
  ])
  const ctx = makeCtx({ sessions: { get: id => sessions.get(id) }, workspaceRegistry: registry })
  const store = {
    findByLocalPath: cwd => (cwd === remote.localPath ? remote : cwd === other.localPath ? other : undefined),
  }

  assert.equal(findRemoteWorkspaceForSession(ctx, store, 'session-member'), remote, 'membership wins over another mapped cwd')
  assert.equal(findRemoteWorkspaceForSession(ctx, store, sessions.get('session-on-secondary')), remote, 'a stale cwd falls back to membership folders')
  assert.equal(findRemoteWorkspaceForSession(ctx, store, 'session-other'), other, 'non-members still resolve through their cwd')
  assert.equal(workspaceForSession(ctx, store, 'session-member'), remote, 'workspaceForSession keeps its signature and uses membership')
})

test('findRemoteWorkspaceForSession falls back to cwd when the workspace registry is absent', () => {
  const remote = { id: 'rw-remote', localPath: '/placeholders/rw-remote' }
  const session = { id: 'session-1', header: { cwd: remote.localPath } }
  const ctx = makeCtx({ sessions: { get: id => (id === session.id ? session : undefined) } })
  const store = { findByLocalPath: cwd => (cwd === remote.localPath ? remote : undefined) }

  assert.equal(findRemoteWorkspaceForSession(ctx, store, session.id), remote)
  assert.equal(findRemoteWorkspaceForSession(ctx, store, session), remote)
  assert.equal(workspaceForSession(ctx, store, session.id), remote)
})

test('findRemoteWorkspaceForSession survives a throwing registry and a missing session', () => {
  const remote = { id: 'rw-remote', localPath: '/placeholders/rw-remote' }
  const session = { id: 'session-1', header: { cwd: remote.localPath } }
  const store = { findByLocalPath: cwd => (cwd === remote.localPath ? remote : undefined) }
  const throwing = makeCtx({
    sessions: { get: () => session },
    workspaceRegistry: { list() { throw new Error('workspace registry is not started yet') } },
  })
  assert.equal(findRemoteWorkspaceForSession(throwing, store, 'session-1'), remote, 'cwd mapping still answers when list() throws')

  const noSession = makeCtx({ sessions: { get: () => undefined } })
  assert.equal(findRemoteWorkspaceForSession(noSession, store, 'session-missing'), undefined)

  const memberRemote = { id: 'rw-member', localPath: '/placeholders/rw-member' }
  const memberStore = { findByLocalPath: cwd => (cwd === memberRemote.localPath ? memberRemote : undefined) }
  const sessionsDown = {
    get(name) {
      if (name === 'sessions') throw new Error('session service unavailable')
      if (name === 'workspaceRegistry') {
        return makeModernRegistry([makeModernEntity({ sessionIds: ['session-x'] })], {
          'env-multi': { resources: [{ kind: 'dir', path: memberRemote.localPath }] },
        })
      }
      return undefined
    },
  }
  assert.equal(
    findRemoteWorkspaceForSession(sessionsDown, memberStore, 'session-x'),
    memberRemote,
    'membership still resolves by id when the session service throws',
  )

  const missingSession = makeCtx({
    sessions: { get: () => undefined },
    workspaceRegistry: makeModernRegistry([makeModernEntity({ sessionIds: ['session-y'] })], {
      'env-multi': { resources: [{ kind: 'dir', path: memberRemote.localPath }] },
    }),
  })
  assert.equal(
    findRemoteWorkspaceForSession(missingSession, memberStore, 'session-y'),
    memberRemote,
    'membership resolves a Session id the live session service no longer lists',
  )
})