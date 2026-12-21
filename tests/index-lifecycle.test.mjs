/**
 * Host entry smoke tests: apply() still activates with the new lifecycle, and
 * the `session/flush` hook is now fire-and-forget. DSH awaits every flush
 * listener at its durability checkpoints, so returning the SSH mirror promise
 * could stall a Session for the full connect timeout after a dropped link.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

function makeCtx() {
  const disposers = []
  const listeners = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get(name) {
      if (name === 'agents') return { list: () => [] }
      return undefined
    },
    effect(fn) {
      const result = fn()
      if (typeof result === 'function') disposers.push(result)
      return result
    },
    inject(names, callback) {
      const child = {
        ...ctx,
        tools: { register: () => () => {}, guard: () => () => {} },
        systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
      }
      callback(child)
      return () => {}
    },
    on(name, listener) {
      listeners.set(name, listener)
      return () => {}
    },
    connection: { fetch: { register: () => () => {} } },
  }
  return {
    ctx, listeners,
    dispose() {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* ignore */ }
      }
    },
  }
}

test('apply wires routes and the flush listener without awaiting a remote mirror', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rd-index-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  })

  const workspaceId = 'rw_flush'
  const localPath = path.join(home, 'remote-dialog', 'workspaces', workspaceId)
  await fs.mkdir(localPath, { recursive: true })
  await fs.mkdir(path.join(home, 'remote-dialog'), { recursive: true })
  await fs.writeFile(path.join(home, 'remote-dialog', 'workspaces.json'), JSON.stringify({
    version: 1,
    settings: {},
    workspaces: [{
      id: workspaceId, host: '127.0.0.1', port: 1, username: 'root', authType: 'privateKey',
      remotePath: '/srv/app', localPath, keyPath: 'C:/keys/id_ed25519', hostFingerprint: '',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }],
  }))

  const harness = makeCtx()
  await apply(harness.ctx)
  try {
    assert.equal(typeof harness.listeners.get('session/event'), 'function')
    assert.equal(typeof harness.listeners.get('session/flush'), 'function')
    assert.equal(typeof harness.listeners.get('domain/changed'), 'function', 'DSH workspace deletions are observed')

    const session = { id: 'session-flush', header: { cwd: localPath } }
    const started = Date.now()
    const result = harness.listeners.get('session/flush')(session)
    assert.equal(result, undefined, 'the durability barrier is released synchronously')
    assert.ok(Date.now() - started < 100, 'no SSH wait happens inline')
    assert.doesNotThrow(() => harness.listeners.get('session/event')(session, { type: 'turn/end' }))
  } finally {
    harness.dispose()
  }
})
