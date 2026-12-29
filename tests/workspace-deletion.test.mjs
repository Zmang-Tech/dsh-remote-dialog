/**
 * DSH-side workspace deletion reconciliation tests (DSH 0.4 workspace domain v3).
 *
 * DSH's own sidebar delete removes the Workspace registration without calling
 * this plugin and keeps the Sessions under the ungrouped bucket. In 0.4 a
 * Workspace names a `defaultEnvironmentId` whose `environments` record holds
 * its directories; the registry writes the environment before the workspace on
 * create and removes the workspace before the environment on delete. The saved
 * SSH connection must become `detached` rather than being recreated at the next
 * startup; "Use" (POST /activate) clears the flag and reattaches the Sessions.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkspaceDeletionTracker } from '../lib/workspace-deletion.js'

const localPath = 'C:\\Users\\x\\.dsh\\remote-dialog\\workspaces\\rw_1'
const mainPath = 'D:\\Projects\\shop-web'
const extraPath = 'D:\\Projects\\shop-api'

function environmentRecord(paths) {
  return {
    resources: paths.map(path => ({ kind: 'dir', path })),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function workspaceRecord(defaultEnvironmentId, overrides = {}) {
  return {
    title: 'app',
    defaultEnvironmentId,
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeRegistry(environmentRecords = new Map()) {
  const environments = new Map(environmentRecords)
  return {
    environments: {
      get: id => environments.get(id),
      mainDirectory: id => environments.get(id)?.resources?.[0]?.path,
    },
  }
}

function makeCtx(registry) {
  return { get: name => (name === 'workspaceRegistry' ? registry : undefined) }
}

function harness({ ctx, records } = {}) {
  const record = { id: 'rw_1', title: 'app', localPath, detached: false }
  const events = []
  const updates = []
  const store = {
    list: () => records ?? [record],
    get: id => (id === record.id ? record : undefined),
    async update(id, patch) {
      updates.push({ id, patch })
      Object.assign(record, patch)
      return record
    },
  }
  const monitor = {
    abortRunningSessions(target) { events.push(`abort:${target.id}`) },
    forget(id) { events.push(`forget:${id}`) },
  }
  const ssh = { disconnect(id) { events.push(`disconnect:${id}`) } }
  const mirror = { forgetWorkspace(id) { events.push(`mirror:${id}`) } }
  const logs = []
  const logger = { warn: line => logs.push(line), info() {} }
  const tracker = createWorkspaceDeletionTracker({ ctx, store, monitor, ssh, mirror, logger })
  return { record, updates, events, logs, tracker }
}

test('a workspace table delete marks the matching v3 saved connection detached', async () => {
  const registry = makeRegistry(new Map([['env-1', environmentRecord([localPath])]]))
  const h = harness({ ctx: makeCtx(registry) })
  h.tracker.remember([{ id: 'ws-1', defaultEnvironmentId: 'env-1', title: 'app', sessionIds: [] }])
  assert.equal(h.tracker.entityPaths.get('ws-1'), localPath)
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-1', operation: 'deleted' })
  await h.tracker.whenIdle()

  assert.equal(h.record.detached, true)
  assert.deepEqual(h.updates, [{ id: 'rw_1', patch: { detached: true } }])
  assert.ok(h.events.includes('abort:rw_1'))
  assert.ok(h.events.includes('disconnect:rw_1'))
  assert.ok(h.events.includes('forget:rw_1'))
  assert.ok(h.events.includes('mirror:rw_1'))
  assert.ok(h.logs.some(line => line.includes('removed outside the plugin')))
})

test('environment put before workspace put (0.4 creation order) tracks the mapping for a later delete', async () => {
  const h = harness()
  h.tracker.remember([])
  await h.tracker.sync({
    domain: 'workspace', table: 'environments', key: 'env-2', operation: 'put',
    value: environmentRecord([localPath]),
  })
  await h.tracker.sync({
    domain: 'workspace', table: 'workspaces', key: 'ws-2', operation: 'put',
    value: workspaceRecord('env-2'),
  })
  assert.equal(h.record.detached, false, 'creating a workspace must not detach anything')
  assert.equal(h.tracker.entityPaths.get('ws-2'), localPath)
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-2', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.equal(h.record.detached, true)
  assert.deepEqual(h.updates, [{ id: 'rw_1', patch: { detached: true } }])
})

test('workspace-then-environment deletion order detaches once and ignores the trailing environment delete', async () => {
  const h = harness()
  h.tracker.remember([])
  await h.tracker.sync({
    domain: 'workspace', table: 'environments', key: 'env-3', operation: 'put',
    value: environmentRecord([localPath]),
  })
  await h.tracker.sync({
    domain: 'workspace', table: 'workspaces', key: 'ws-3', operation: 'put',
    value: workspaceRecord('env-3'),
  })
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-3', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.equal(h.record.detached, true)
  // DSH removes the environment record right after the workspace record.
  await h.tracker.sync({ domain: 'workspace', table: 'environments', key: 'env-3', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.deepEqual(h.updates, [{ id: 'rw_1', patch: { detached: true } }])
  assert.equal(h.events.filter(event => event === 'abort:rw_1').length, 1)
  assert.equal(h.events.filter(event => event === 'mirror:rw_1').length, 1)
})

test('a multi-folder environment matches a placeholder that is a secondary folder', async () => {
  const h = harness()
  h.tracker.remember([])
  await h.tracker.sync({
    domain: 'workspace', table: 'environments', key: 'env-multi', operation: 'put',
    value: environmentRecord([mainPath, localPath, extraPath]),
  })
  await h.tracker.sync({
    domain: 'workspace', table: 'workspaces', key: 'ws-multi', operation: 'put',
    value: workspaceRecord('env-multi'),
  })
  assert.equal(h.tracker.entityPaths.get('ws-multi'), mainPath, 'the first resource stays the main directory')
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-multi', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.equal(h.record.detached, true)
  assert.deepEqual(h.updates, [{ id: 'rw_1', patch: { detached: true } }])
})

test('remember resolves every resource of a multi-folder v3 environment through ctx', async () => {
  const registry = makeRegistry(new Map([['env-multi', environmentRecord([mainPath, localPath, extraPath])]]))
  const h = harness({ ctx: makeCtx(registry) })
  h.tracker.remember([{ id: 'ws-multi', defaultEnvironmentId: 'env-multi', title: 'app', sessionIds: [] }])
  assert.equal(h.tracker.entityPaths.get('ws-multi'), mainPath)
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-multi', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.equal(h.record.detached, true)
})

test('remember falls back to entity.path and to environments.mainDirectory', async () => {
  // Legacy entity carrying its directory directly, with no ctx at all.
  const legacy = harness()
  legacy.tracker.remember([{ id: 'ws-legacy', path: localPath }])
  assert.equal(legacy.tracker.entityPaths.get('ws-legacy'), localPath)
  await legacy.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-legacy', operation: 'deleted' })
  await legacy.tracker.whenIdle()
  assert.equal(legacy.record.detached, true)

  // Registry exposing only mainDirectory (no resource list).
  const mainDirectoryOnly = {
    environments: {
      get: () => undefined,
      mainDirectory: id => (id === 'env-main' ? localPath : undefined),
    },
  }
  const main = harness({ ctx: makeCtx(mainDirectoryOnly) })
  main.tracker.remember([{ id: 'ws-main', defaultEnvironmentId: 'env-main' }])
  assert.equal(main.tracker.entityPaths.get('ws-main'), localPath)
  await main.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-main', operation: 'deleted' })
  await main.tracker.whenIdle()
  assert.equal(main.record.detached, true)
})

test('legacy v2 workspace payloads with record.path still detach', async () => {
  // v2 `domain/changed` put payload: no environments table, path on the workspace.
  const h = harness()
  h.tracker.remember([])
  await h.tracker.sync({
    domain: 'workspace', table: 'workspaces', key: 'ws-v2', operation: 'put',
    value: { path: localPath, title: 'app', sessionIds: [], createdAt: 'x', updatedAt: 'x' },
  })
  assert.equal(h.tracker.entityPaths.get('ws-v2'), localPath)
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-v2', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.equal(h.record.detached, true)
})

test('unrelated workspace changes and unknown deletes are ignored', async () => {
  const registry = makeRegistry(new Map([['env-other', environmentRecord(['D:\\Projects\\other'])]]))
  const h = harness({ ctx: makeCtx(registry) })
  h.tracker.remember([{ id: 'ws-local', defaultEnvironmentId: 'env-other' }])
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-local', operation: 'deleted' })
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-unknown', operation: 'deleted' })
  await h.tracker.sync({ domain: 'workspace', table: 'environments', key: 'env-unknown', operation: 'deleted' })
  await h.tracker.sync({ domain: 'session', table: 'sessions', key: 'ws-1', operation: 'deleted' })
  await h.tracker.sync({ domain: 'other', table: 'workspaces', key: 'ws-1', operation: 'deleted' })
  await h.tracker.sync({ domain: 'workspace', table: 'global', key: '', operation: 'put', value: {} })
  await h.tracker.sync({ domain: 'workspace', table: 'environments', key: 'env-bad', operation: 'put', value: null })
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-bad', operation: 'put', value: [] })
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-bad', operation: 'put', value: null })
  await h.tracker.sync({ domain: 'workspace', operation: 'put' })
  await h.tracker.sync(null)
  await h.tracker.whenIdle()
  assert.equal(h.record.detached, false)
  assert.deepEqual(h.updates, [])
  assert.deepEqual(h.events, [])
})

test('an already detached or removed record is not touched again', async () => {
  const registry = makeRegistry(new Map([['env-1', environmentRecord([localPath])]]))
  const h = harness({ ctx: makeCtx(registry) })
  h.record.detached = true
  h.tracker.remember([{ id: 'ws-1', defaultEnvironmentId: 'env-1' }])
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-1', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.deepEqual(h.updates, [])
  assert.deepEqual(h.events, [])

  const gone = harness({ ctx: makeCtx(registry), records: [] })
  gone.tracker.remember([{ id: 'ws-gone', defaultEnvironmentId: 'env-1' }])
  await gone.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-gone', operation: 'deleted' })
  await gone.tracker.whenIdle()
  assert.deepEqual(gone.updates, [])
  assert.deepEqual(gone.events, [])
})

test('a multi-folder workspace detaches every saved connection whose placeholder it contained', async () => {
  const secondPath = 'C:\\Users\\x\\.dsh\\remote-dialog\\workspaces\\rw_2'
  const records = [
    { id: 'rw_1', title: 'app', localPath, detached: false },
    { id: 'rw_2', title: 'api', localPath: secondPath, detached: false },
  ]
  const updates = []
  const store = {
    list: () => records,
    get: id => records.find(item => item.id === id),
    async update(id, patch) {
      updates.push({ id, patch })
      Object.assign(records.find(item => item.id === id), patch)
      return store.get(id)
    },
  }
  const tracker = createWorkspaceDeletionTracker({ store })
  tracker.remember([])
  await tracker.sync({
    domain: 'workspace', table: 'environments', key: 'env-two', operation: 'put',
    value: environmentRecord([mainPath, localPath, secondPath]),
  })
  await tracker.sync({
    domain: 'workspace', table: 'workspaces', key: 'ws-two', operation: 'put',
    value: workspaceRecord('env-two'),
  })
  await tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-two', operation: 'deleted' })
  await tracker.whenIdle()
  assert.deepEqual(records.map(item => item.detached), [true, true])
  assert.deepEqual(updates.map(item => item.id), ['rw_1', 'rw_2'])
})

test('a delete event merges live ctx resources with the tracked environment when creation events were missed', async () => {
  let registry
  const ctx = { get: name => (name === 'workspaceRegistry' ? registry : undefined) }
  const h = harness({ ctx })
  // Startup remember runs before the registry is available and only knows the
  // legacy entity.path main folder; the saved placeholder is the secondary one.
  h.tracker.remember([{ id: 'ws-late', defaultEnvironmentId: 'env-late', path: mainPath }])
  assert.equal(h.tracker.entityPaths.get('ws-late'), mainPath)
  // By the time DSH deletes the workspace the registry is available and its
  // environment record is still present (the workspace record is removed first).
  registry = makeRegistry(new Map([['env-late', environmentRecord([mainPath, localPath])]]))
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-late', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.equal(h.record.detached, true)
})

test('remember keeps every resource path even if the registry is unavailable when the delete arrives', async () => {
  const registry = makeRegistry(new Map([['env-multi', environmentRecord([mainPath, localPath, extraPath])]]))
  const h = harness({ ctx: makeCtx(registry) })
  h.tracker.remember([{ id: 'ws-multi', defaultEnvironmentId: 'env-multi' }])
  assert.equal(h.tracker.entityPaths.get('ws-multi'), mainPath)
  // The registry service is no longer readable when the delete event arrives;
  // only what remember captured can match the secondary-folder placeholder.
  registry.environments = undefined
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-multi', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.equal(h.record.detached, true)
})
