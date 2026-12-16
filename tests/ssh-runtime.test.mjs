/**
 * ssh2 loading, error classification and pool lifecycle tests.
 *
 * A host-process plugin hot reload once left `import ssh2` returning a wrapped
 * namespace, so `new Client()` threw `TypeError: Client is not a constructor`
 * and every remote action surfaced as a generic SSH failure. These tests pin
 * the resolver fallback, the actionable startup self-check and the clear error
 * report for stale or locally failing operations.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SshPool, mapSftpError, mapSshError, requireSshClient, resolveSshClient, sshRuntimeStatus, waitForSshRuntime,
} from '../lib/ssh.js'
import { RemoteWorkspaceError } from '../lib/util.js'

class FakeClient {}

test('resolveSshClient accepts the plain CJS namespace', () => {
  assert.equal(resolveSshClient({ Client: FakeClient }, () => { throw new Error('not used') }), FakeClient)
})

test('resolveSshClient unwraps wrapped default namespaces', () => {
  assert.equal(resolveSshClient({ default: { Client: FakeClient } }, () => ({})), FakeClient)
  assert.equal(resolveSshClient({ default: { default: { Client: FakeClient } } }, () => ({})), FakeClient)
  assert.equal(resolveSshClient({ default: FakeClient }, () => ({})), FakeClient)
})

test('resolveSshClient falls back to the CommonJS loader', () => {
  assert.equal(resolveSshClient({ default: {} }, () => ({ Client: FakeClient })), FakeClient)
  assert.equal(resolveSshClient(null, () => ({ Client: FakeClient })), FakeClient)
  assert.equal(resolveSshClient({}, () => ({ default: { Client: FakeClient } })), FakeClient)
  assert.equal(resolveSshClient({}, () => ({ default: FakeClient })), FakeClient)
  assert.equal(resolveSshClient({}, () => FakeClient), FakeClient)
})

test('resolveSshClient returns undefined when no shape yields a constructor', () => {
  assert.equal(resolveSshClient({ Client: 'nope' }, () => ({})), undefined)
  assert.equal(resolveSshClient(null, () => { throw new Error('missing') }), undefined)
  let deep = { Client: FakeClient }
  for (let index = 0; index < 6; index += 1) deep = { default: deep }
  assert.equal(resolveSshClient(deep, () => ({})), undefined)
})

test('resolveSshClient reloads ssh2 after a partially cached module', () => {
  let calls = 0
  const Client = resolveSshClient({ Client: {} }, () => {
    calls += 1
    return calls === 1 ? { Client: {} } : { Client: FakeClient }
  })
  assert.equal(Client, FakeClient)
  assert.equal(calls, 2)
})

test('resolveSshClient reports both attempts when the reloaded module has no constructor', () => {
  let calls = 0
  const notes = []
  const result = resolveSshClient({}, () => {
    calls += 1
    return { Client: {} }
  }, notes)
  assert.equal(result, undefined)
  assert.equal(calls, 2)
  assert.ok(notes.some(line => line.startsWith('require=')))
  assert.ok(notes.some(line => line.startsWith('require after cache purge=')))
})

test('requireSshClient throws an actionable ssh-module-invalid error', () => {
  assert.throws(() => requireSshClient({}, () => ({})), (error) => {
    assert.ok(error instanceof RemoteWorkspaceError)
    assert.equal(error.code, 'ssh-module-invalid')
    assert.equal(error.status, 503)
    assert.match(error.message, /ssh2 module did not initialize correctly/)
    assert.match(error.message, /Restart DSH/)
    assert.match(error.message, /import=object\[/)
    assert.ok(Array.isArray(error.details.diagnostics))
    assert.ok(error.details.diagnostics.some(line => line.startsWith('import=')))
    return true
  })
})

test('resolveSshClient records the CommonJS loader error as a diagnostic', () => {
  const notes = []
  assert.equal(resolveSshClient({}, () => { throw new Error('missing ssh2') }, notes), undefined)
  assert.ok(notes.some(line => line.startsWith('import=')))
  assert.ok(notes.some(line => line.includes('require error: missing ssh2')))
})

test('requireSshClient resolves the installed ssh2 package', () => {
  const Client = requireSshClient()
  assert.equal(typeof Client, 'function')
  const probe = new Client()
  assert.equal(typeof probe.connect, 'function')
  probe.on('error', () => {})
  probe.destroy()
})

test('sshRuntimeStatus constructs a real client in this process', () => {
  assert.deepEqual(sshRuntimeStatus(), { ok: true })
})

test('waitForSshRuntime retries a transient startup failure', async () => {
  let calls = 0
  const status = await waitForSshRuntime({
    attempts: 4,
    delayMs: 1,
    probe: () => {
      calls += 1
      return calls < 3 ? { ok: false, code: 'ssh-module-invalid' } : { ok: true }
    },
  })
  assert.deepEqual(status, { ok: true })
  assert.equal(calls, 3)
})

test('waitForSshRuntime returns the last failure after all attempts', async () => {
  let calls = 0
  const failure = { ok: false, code: 'ssh-module-invalid', message: 'broken' }
  const status = await waitForSshRuntime({
    attempts: 3,
    delayMs: 1,
    probe: () => {
      calls += 1
      return failure
    },
  })
  assert.equal(calls, 3)
  assert.equal(status, failure)
})

test('waitForSshRuntime succeeds without retry when ssh2 is healthy', async () => {
  let calls = 0
  const status = await waitForSshRuntime({
    attempts: 3,
    delayMs: 1,
    probe: () => {
      calls += 1
      return { ok: true }
    },
  })
  assert.deepEqual(status, { ok: true })
  assert.equal(calls, 1)
})

test('mapSshError reports a programming TypeError as plugin-internal-error', () => {
  const cause = new TypeError('Client is not a constructor')
  const mapped = mapSshError(cause)
  assert.ok(mapped instanceof RemoteWorkspaceError)
  assert.equal(mapped.code, 'plugin-internal-error')
  assert.equal(mapped.status, 500)
  assert.match(mapped.message, /failed during an SSH operation/)
  assert.match(mapped.message, /TypeError: Client is not a constructor/)
  assert.match(mapped.message, /Restart DSH/)
  assert.equal(mapped.cause, cause)
  assert.equal(mapped.details.errorName, 'TypeError')
})

test('mapSshError keeps real SSH conditions mapped as before', () => {
  const auth = Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' })
  assert.equal(mapSshError(auth).code, 'ssh-auth-failed')
  const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
  assert.equal(mapSshError(refused).code, 'ssh-connection-refused')
  const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
  assert.equal(mapSshError(reset).code, 'ssh-disconnected')
  assert.equal(mapSshError(new Error('Host key verification failed')).code, 'host-key-mismatch')
  assert.equal(mapSshError(new Error('Timed out while waiting for handshake')).code, 'ssh-timeout')
  const unknown = mapSshError(new Error('weird'))
  assert.equal(unknown.code, 'ssh-failed')
  assert.match(unknown.message, /SSH operation failed: weird/)
  assert.equal(mapSshError(new Error('weird'), 'sftp').code, 'sftp-failed')
  const passthrough = new RemoteWorkspaceError('x', 'y')
  assert.equal(mapSshError(passthrough), passthrough)
})

test('mapSftpError classifies programming errors and SFTP statuses', () => {
  const mapped = mapSftpError(new TypeError('Client is not a constructor'))
  assert.equal(mapped.code, 'plugin-internal-error')
  assert.match(mapped.message, /during a remote file operation/)
  assert.match(mapped.message, /Restart DSH/)
  assert.equal(mapSftpError(Object.assign(new Error('no such file'), { code: 2 })).code, 'not-found')
  assert.equal(mapSftpError(Object.assign(new Error('permission denied'), { code: 3 })).code, 'permission-denied')
  assert.equal(mapSftpError(Object.assign(new Error('exists'), { code: 8 })).code, 'already-exists')
  assert.equal(mapSftpError(Object.assign(new Error('failure'), { code: 4 })).code, 'sftp-failure')
  assert.equal(mapSftpError(new Error('odd')).code, 'sftp-error')
  const passthrough = new RemoteWorkspaceError('x', 'y')
  assert.equal(mapSftpError(passthrough), passthrough)
})

test('SshPool disposal is idempotent and marks the pool stale', async () => {
  const pool = new SshPool({ store: { settings: {} }, logger: {} })
  assert.deepEqual(pool.runtimeStatus(), { ok: true })
  pool.dispose()
  pool.dispose()
  const workspace = {
    id: 'rw_1', host: 'h', port: 22, username: 'u', authType: 'privateKey', keyPath: 'k', remotePath: '/r',
  }
  await assert.rejects(() => pool.ensure(workspace), (error) => {
    assert.ok(error instanceof RemoteWorkspaceError)
    assert.equal(error.code, 'plugin-reloaded')
    assert.equal(error.status, 503)
    return true
  })
  await assert.rejects(() => pool.probe({ host: 'h', username: 'u' }), error => error.code === 'plugin-reloaded')
  await assert.rejects(() => pool.exec(workspace, 'true'), error => error.code === 'plugin-reloaded')
})

test('dispose ends pooled connections and logs the closed count', () => {
  const logged = []
  const calls = []
  const pool = new SshPool({ store: { settings: {} }, logger: { info: line => logged.push(line) } })
  const client = { end: () => calls.push('end'), destroy: () => calls.push('destroy') }
  pool.sessions.set('rw_1', { client, sftp: null, status: 'connected', connectPromise: null, fingerprint: '' })
  pool.dispose()
  assert.deepEqual(calls, ['end', 'destroy'])
  assert.equal(pool.sessions.size, 0)
  assert.ok(logged.some(line => line.includes('closed 1 pooled SSH connection')))
})
