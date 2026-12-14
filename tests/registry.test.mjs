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
  ensureAllWorkspaceEntities, ensurePlaceholderPath, ensureWorkspaceEntity, isTransientWorkspaceError,
} from '../lib/registry.js'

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
