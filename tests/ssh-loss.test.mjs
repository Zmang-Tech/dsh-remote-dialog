/**
 * Transport-loss regressions:
 * - an ssh2 handshake failure must never become an uncaught error that crashes
 *   the DSH host process (it is a fatal 'protocol' error emitted on socket close);
 * - an in-flight exec must reject immediately when the client goes away;
 * - the pool reports a lost connection exactly once and disposal stays silent.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { SshPool, execOnClient, openClient } from '../lib/ssh.js'
import { RemoteWorkspaceError } from '../lib/util.js'

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

function closeServer(server) {
  return new Promise(resolve => server.close(() => resolve()))
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const credentials = port => ({ host: '127.0.0.1', port, username: 'root', authType: 'password', password: 'secret' })

test('openClient rejects cleanly when the socket is destroyed before the handshake', async () => {
  const server = net.createServer(socket => {
    socket.on('error', () => {})
    socket.destroy()
  })
  const port = await listen(server)
  try {
    await assert.rejects(
      () => openClient(credentials(port), { connectTimeoutMs: 2000 }),
      error => {
        assert.ok(error instanceof RemoteWorkspaceError)
        assert.equal(error.code, 'ssh-disconnected')
        return true
      },
    )
    // Give late socket errors room to fire: an unhandled 'error' event would
    // fail this test process through the test runner.
    await sleep(150)
  } finally {
    await closeServer(server)
  }
})

test('openClient survives a protocol error followed by socket teardown', async () => {
  const server = net.createServer(socket => {
    socket.on('error', () => {})
    socket.write('NOT-AN-SSH-BANNER\r\n')
    setTimeout(() => socket.destroy(), 30)
  })
  const port = await listen(server)
  try {
    await assert.rejects(
      () => openClient(credentials(port), { connectTimeoutMs: 2000 }),
      error => error instanceof RemoteWorkspaceError,
    )
    await sleep(200)
  } finally {
    await closeServer(server)
  }
})

function fakeClient(mode = 'hung') {
  const client = new EventEmitter()
  // The pool keeps a permanent error listener on every client; mirror that so
  // late teardown errors below are handled like in production.
  client.on('error', () => {})
  client.exec = (_command, _options, callback) => {
    const channel = new EventEmitter()
    channel.stderr = new EventEmitter()
    queueMicrotask(() => {
      callback(null, channel)
      if (mode === 'normal') {
        channel.emit('data', Buffer.from('ok\n'))
        channel.emit('exit', 0)
        channel.emit('close', 0, null)
      }
    })
    return channel
  }
  return client
}

test('execOnClient rejects with ssh-disconnected as soon as the client closes', async () => {
  const client = fakeClient('hung')
  const pending = execOnClient(client, 'sleep 100', { timeoutMs: 60000 })
  await sleep(10)
  client.emit('close')
  await assert.rejects(pending, error => {
    assert.equal(error.code, 'ssh-disconnected')
    assert.equal(error.connectionLost, true)
    return true
  })
  // Late teardown errors after settlement must not surface as uncaught errors.
  client.emit('error', new Error('late teardown'))
  client.emit('close')
  await sleep(20)
})

test('execOnClient resolves normal output and exit code', async () => {
  const client = fakeClient('normal')
  const result = await execOnClient(client, 'echo ok', { timeoutMs: 1000 })
  assert.equal(result.code, 0)
  assert.equal(result.stdout, 'ok\n')
  assert.equal(result.stderr, '')
})

test('execOnClient rejects when the client errors before the channel opens', async () => {
  const client = fakeClient('hung')
  client.exec = (_command, _options, _callback) => {
    // Never call back: only the client teardown can settle this operation.
  }
  const pending = execOnClient(client, 'echo hi', { timeoutMs: 60000 })
  await sleep(5)
  client.emit('error', new Error('socket reset'))
  await assert.rejects(pending, error => {
    assert.equal(error.code, 'ssh-disconnected')
    return true
  })
})

test('reportConnectionLoss notifies the lifecycle once and marks the entry dead', () => {
  const events = []
  const pool = new SshPool({ store: { settings: {} }, logger: {} })
  pool.setLifecycle({
    onConnectionLost: (workspace, error) => events.push({ id: workspace.id, code: error.code }),
    onConnected: () => events.push({ connected: true }),
  })
  const workspace = { id: 'rw_1' }
  pool.sessions.set('rw_1', { client: { end() {}, destroy() {} }, status: 'connected', sftp: null })
  assert.equal(pool.reportConnectionLoss(workspace, new RemoteWorkspaceError('ssh-disconnected', 'lost')), true)
  assert.equal(pool.sessions.get('rw_1').client, null)
  assert.equal(pool.sessions.get('rw_1').status, 'closed')
  assert.equal(pool.reportConnectionLoss(workspace, new RemoteWorkspaceError('ssh-disconnected', 'lost')), false)
  assert.deepEqual(events, [{ id: 'rw_1', code: 'ssh-disconnected' }])
})

test('dispose closes pooled connections without reporting a connection loss', () => {
  const events = []
  const calls = []
  const pool = new SshPool({ store: { settings: {} }, logger: {} })
  pool.setLifecycle({ onConnectionLost: () => events.push('lost'), onConnected: () => events.push('connected') })
  pool.sessions.set('rw_1', {
    client: { end: () => calls.push('end'), destroy: () => calls.push('destroy') },
    status: 'connected',
    sftp: null,
  })
  pool.dispose()
  assert.deepEqual(calls, ['end', 'destroy'])
  assert.equal(pool.sessions.size, 0)
  assert.deepEqual(events, [])
})
