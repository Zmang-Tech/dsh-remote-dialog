/**
 * Error classification tests: local plugin/programming failures must stay
 * distinguishable from remote conditions and tell the user how to recover.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RemoteWorkspaceError, internalWorkspaceError, isProgrammingError, messageOf,
} from '../lib/util.js'

test('programming errors are recognised by constructor', () => {
  for (const error of [
    new TypeError('Client is not a constructor'),
    new RangeError('bad range'),
    new ReferenceError('missing'),
    new SyntaxError('bad syntax'),
  ]) {
    assert.equal(isProgrammingError(error), true, error.name)
  }
  for (const error of [new Error('ssh failed'), new RemoteWorkspaceError('ssh-failed', 'x'), 'text', undefined, null]) {
    assert.equal(isProgrammingError(error), false, String(error))
  }
})

test('internalWorkspaceError names the original error, keeps its cause and points at a restart', () => {
  const cause = new TypeError('Client is not a constructor')
  const mapped = internalWorkspaceError(cause, 'The remote workspace plugin failed during an SSH operation')
  assert.ok(mapped instanceof RemoteWorkspaceError)
  assert.equal(mapped.code, 'plugin-internal-error')
  assert.equal(mapped.status, 500)
  assert.match(mapped.message, /failed during an SSH operation/)
  assert.match(mapped.message, /TypeError: Client is not a constructor/)
  assert.match(mapped.message, /Restart DSH/)
  assert.equal(mapped.cause, cause)
  assert.deepEqual(mapped.details, { errorName: 'TypeError' })
})

test('internalWorkspaceError records an error code when the cause carries one', () => {
  const cause = new TypeError('broken')
  cause.code = 'ERR_BROKEN'
  const mapped = internalWorkspaceError(cause)
  assert.equal(mapped.details.errorCode, 'ERR_BROKEN')
  assert.match(mapped.message, /Restart DSH/)
})

test('internalWorkspaceError tolerates non-Error causes', () => {
  const mapped = internalWorkspaceError('plain failure')
  assert.equal(mapped.code, 'plugin-internal-error')
  assert.match(mapped.message, /Error: plain failure/)
  assert.equal(mapped.cause, 'plain failure')
})

test('RemoteWorkspaceError keeps an optional cause and omits it otherwise', () => {
  const cause = new Error('root cause')
  const withCause = new RemoteWorkspaceError('ssh-failed', 'failed', { status: 502, cause })
  assert.equal(withCause.cause, cause)
  assert.equal(withCause.status, 502)
  assert.equal(messageOf(withCause), 'failed')
  const withoutCause = new RemoteWorkspaceError('x', 'y')
  assert.equal('cause' in withoutCause, false)
})
