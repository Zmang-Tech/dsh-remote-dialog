/**
 * DSH-side workspace deletion reconciliation tests.
 *
 * DSH's own sidebar delete removes the Workspace registration without calling
 * this plugin and keeps the Sessions under the ungrouped bucket. The saved SSH
 * connection must become `detached` rather than being recreated at the next
 * startup; "Use" (POST /activate) clears the flag and reattaches the Sessions.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkspaceDeletionTracker } from '../lib/workspace-deletion.js'

const localPath = 'C:\\Users\\x\\.dsh\\remote-dialog\\workspaces\\rw_1'

function harness() {
  const record = { id: 'rw_1', title: 'app', localPath, detached: false }
  const events = []
  const updates = []
  const store = {
    list: () => [record],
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
  const tracker = createWorkspaceDeletionTracker({ store, monitor, ssh, mirror, logger })
  return { record, updates, events, logs, tracker }
}

test('a workspace table delete marks the matching saved connection detached', async () => {
  const h = harness()
  h.tracker.remember([{ id: 'ws-1', path: localPath }])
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

test('a put event supplies the entity id -> path mapping for a later delete', async () => {
  const h = harness()
  h.tracker.remember([])
  await h.tracker.sync({
    domain: 'workspace', table: 'workspaces', key: 'ws-2', operation: 'put',
    value: { path: localPath, title: 'app', sessionIds: [] },
  })
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-2', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.equal(h.record.detached, true)
})

test('unrelated workspace changes and unknown deletes are ignored', async () => {
  const h = harness()
  h.tracker.remember([{ id: 'ws-local', path: 'D:\\Projects\\other' }])
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-local', operation: 'deleted' })
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-unknown', operation: 'deleted' })
  await h.tracker.sync({ domain: 'session', table: 'sessions', key: 'ws-1', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.equal(h.record.detached, false)
  assert.deepEqual(h.updates, [])
  assert.deepEqual(h.events, [])
})

test('an already detached or removed record is not touched again', async () => {
  const h = harness()
  h.record.detached = true
  h.tracker.remember([{ id: 'ws-1', path: localPath }])
  await h.tracker.sync({ domain: 'workspace', table: 'workspaces', key: 'ws-1', operation: 'deleted' })
  await h.tracker.whenIdle()
  assert.deepEqual(h.updates, [])
  assert.deepEqual(h.events, [])
})
