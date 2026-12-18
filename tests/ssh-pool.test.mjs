/**
 * SshPool lifecycle and caching tests driven through an injected connect
 * opener. They pin the generation guard (a disconnect during the handshake
 * must discard the late client), the supervisor boundary for ephemeral probe
 * connections, the shared SFTP subsystem open, and the directory cache that
 * removes repeated mkdir round trips from session writes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { SshPool } from '../lib/ssh.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function tick() {
  return new Promise(resolve => setImmediate(resolve))
}

function fakeClient() {
  const client = new EventEmitter()
  client.ended = 0
  client.destroyed = 0
  client.end = () => { client.ended += 1 }
  client.destroy = () => { client.destroyed += 1 }
  return client
}

function makeStore(updates = []) {
  return {
    settings: { connectTimeoutMs: 20000, commandTimeoutMs: 120000, maxReadBytes: 1024 * 1024 },
    async update(id, patch) { updates.push({ id, patch }) },
  }
}

const workspace = {
  id: 'rw_1', host: '127.0.0.1', port: 22, username: 'root', authType: 'password', password: 'secret',
  remotePath: '/srv/app', localPath: '/placeholder/rw_1', hostFingerprint: 'SHA256:pin', title: 'app',
}

test('disconnect during an in-flight handshake discards and closes the late client', async () => {
  const pending = deferred()
  const updates = []
  const pool = new SshPool({ store: makeStore(updates), openClient: () => pending.promise })
  let connected = 0
  pool.setLifecycle({ onConnected: () => { connected += 1 }, onConnectionLost: () => {} })

  const connecting = pool.ensure(workspace)
  await tick()
  pool.disconnect(workspace.id)
  const client = fakeClient()
  pending.resolve({ client, fingerprint: 'SHA256:late' })
  await assert.rejects(connecting, error => error.code === 'ssh-disconnected')
  assert.equal(client.ended, 1, 'late client is closed')
  assert.equal(client.destroyed, 1)
  assert.equal(pool.sessions.has(workspace.id), false)
  assert.equal(connected, 0, 'a superseded client never marks the workspace connected')
})

test('a late superseded handshake cannot replace the newer connection', async () => {
  const first = deferred()
  const second = deferred()
  const queue = [first, second]
  const pool = new SshPool({ store: makeStore(), openClient: () => queue.shift().promise })
  let connected = 0
  pool.setLifecycle({ onConnected: () => { connected += 1 }, onConnectionLost: () => {} })

  const stale = pool.ensure(workspace)
  await tick()
  pool.disconnect(workspace.id)
  const fresh = pool.ensure(workspace)
  await tick()
  const goodClient = fakeClient()
  second.resolve({ client: goodClient, fingerprint: 'SHA256:good' })
  await fresh
  const lateClient = fakeClient()
  first.resolve({ client: lateClient, fingerprint: 'SHA256:late' })
  await assert.rejects(stale, error => error.code === 'ssh-disconnected')

  assert.equal(pool.sessions.get(workspace.id).client, goodClient)
  assert.equal(goodClient.ended, 0, 'the healthy connection survives its superseded attempt')
  assert.equal(lateClient.ended, 1)
  assert.equal(connected, 1)
})

test('reportConnectionLoss ignores a stale entry once the pool owns a newer connection', () => {
  const pool = new SshPool({ store: makeStore() })
  const events = []
  pool.setLifecycle({ onConnectionLost: () => events.push('lost') })
  const oldEntry = { client: null, sftp: null, status: 'closed' }
  const newEntry = { client: fakeClient(), sftp: null, status: 'connected' }
  pool.sessions.set(workspace.id, newEntry)
  const reported = pool.reportConnectionLoss(workspace, new Error('late failure'), oldEntry)
  assert.equal(reported, false)
  assert.deepEqual(events, [])
  assert.equal(pool.sessions.get(workspace.id), newEntry)
})

test('ephemeral probe workspaces never reach the connection supervisor', async () => {
  const client = fakeClient()
  const pool = new SshPool({ store: makeStore(), openClient: async () => ({ client, fingerprint: 'SHA256:probe' }) })
  const events = []
  pool.setLifecycle({ onConnected: () => events.push('connected'), onConnectionLost: () => events.push('lost') })
  const probe = { id: 'probe_1', ephemeral: true, host: 'h', port: 22, username: 'u', authType: 'password', password: 'p', hostFingerprint: 'SHA256:probe' }

  const entry = await pool.ensure(probe)
  assert.deepEqual(events, [], 'onConnected is skipped for an ephemeral connection')
  assert.equal(pool.reportConnectionLoss(probe, new Error('closed'), entry), false)
  assert.deepEqual(events, [])
  assert.equal(entry.client, null)
})

test('mkdirp uses a stat-first fast path and caches every ancestor directory', async () => {
  const pool = new SshPool({ store: makeStore() })
  let statCalls = 0
  let withSftpCalls = 0
  pool.stat = async () => { statCalls += 1; return { type: 'directory' } }
  pool.withSftp = async (_ws, fn) => { withSftpCalls += 1; return fn({ mkdir: (_p, _o, cb) => cb(null) }) }

  await pool.mkdirp(workspace, '/srv/app/.dsh/sessions')
  assert.equal(statCalls, 1, 'one stat establishes the existing directory tree')
  assert.equal(withSftpCalls, 0, 'no mkdir is attempted for an existing tree')
  await pool.mkdirp(workspace, '/srv/app/.dsh/sessions')
  assert.equal(statCalls, 1, 'the second call is served entirely from the directory cache')
  assert.equal(withSftpCalls, 0)

  pool.disconnect(workspace.id)
  await pool.mkdirp(workspace, '/srv/app/.dsh/sessions')
  assert.equal(statCalls, 2, 'a disconnect clears the directory cache')
})

test('mkdirp creates only missing ancestors once and then serves from cache', async () => {
  const pool = new SshPool({ store: makeStore() })
  let statCalls = 0
  const mkdirCalls = []
  pool.stat = async () => {
    statCalls += 1
    const error = new Error('not found')
    error.code = 'not-found'
    throw error
  }
  pool.withSftp = async (_ws, fn) => fn({
    mkdir: (target, _options, callback) => { mkdirCalls.push(target); callback(null) },
  })

  await pool.mkdirp(workspace, '/srv/app/.dsh/sessions')
  assert.deepEqual(mkdirCalls, ['/srv', '/srv/app', '/srv/app/.dsh', '/srv/app/.dsh/sessions'])
  assert.equal(statCalls, 1)
  await pool.mkdirp(workspace, '/srv/app/.dsh/sessions')
  assert.equal(statCalls, 1, 'cache hit avoids another stat')
  assert.equal(mkdirCalls.length, 4, 'cache hit avoids another mkdir walk')
})

test('concurrent sftpFor calls share one SFTP subsystem open', async () => {
  const pool = new SshPool({ store: makeStore() })
  const sftp = new EventEmitter()
  let opens = 0
  const client = {
    sftp(callback) {
      opens += 1
      setTimeout(() => callback(null, sftp), 10)
    },
  }
  pool.sessions.set(workspace.id, { client, sftp: null, status: 'connected', connectPromise: null, fingerprint: 'x' })
  const [first, second] = await Promise.all([pool.sftpFor(workspace), pool.sftpFor(workspace)])
  assert.equal(opens, 1)
  assert.equal(first.sftp, sftp)
  assert.equal(second.sftp, sftp)
})

test('withSftp reports a failed ensure only once', async () => {
  const unreachable = Object.assign(new Error('unreachable'), { code: 'EHOSTUNREACH' })
  const pool = new SshPool({ store: makeStore(), openClient: async () => { throw unreachable } })
  const losses = []
  pool.setLifecycle({ onConnectionLost: () => losses.push('lost'), onConnected: () => {} })
  await assert.rejects(() => pool.withSftp(workspace, async () => true), error => error.code === 'ssh-unreachable')
  assert.equal(losses.length, 1, 'the failed ensure already reported the loss')
})

test('a successful saved-workspace connection refreshes lastConnectedAt', async () => {
  const updates = []
  const pool = new SshPool({ store: makeStore(updates), openClient: async () => ({ client: fakeClient(), fingerprint: 'SHA256:pin' }) })
  await pool.ensure(workspace)
  const latest = updates.filter(item => item.id === workspace.id).at(-1)
  assert.ok(latest !== undefined)
  assert.equal(typeof latest.patch.lastConnectedAt, 'string')
  assert.equal(Number.isNaN(Date.parse(latest.patch.lastConnectedAt)), false)
  assert.equal('hostFingerprint' in latest.patch, false, 'an existing pin is not rewritten')
})
