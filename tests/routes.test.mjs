/**
 * Regression tests for the remote directory browser projection.
 *
 * The browser climbs a remote listing by each entry's absolute `path`. The Host
 * mapping dropped that field, so every directory row called the list route with
 * an undefined path and the dialog re-listed the home directory instead of the
 * picked child: the picker looked unselectable.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { directoryEntry } from '../lib/routes.js'

/** One `ssh.list()` entry as the SSH transport returns it. */
function sshEntry(overrides = {}) {
  return {
    name: 'RobotChatSystem',
    path: '/root/RobotChatSystem',
    type: 'directory',
    size: 4096,
    mode: 0o755,
    mtime: 1700000000000,
    ...overrides,
  }
}

test('directory listing entries keep the absolute path the browser climbs by', () => {
  const entry = directoryEntry(sshEntry())
  assert.equal(entry.name, 'RobotChatSystem')
  assert.equal(entry.path, '/root/RobotChatSystem')
  assert.equal(entry.type, 'directory')
})

test('directoryEntry projects sizes and ISO timestamps', () => {
  const entry = directoryEntry(sshEntry({ name: 'report.txt', path: '/root/report.txt', type: 'file', size: 1536 }))
  assert.equal(entry.type, 'file')
  assert.equal(entry.size, 1536)
  assert.equal(entry.mtime, new Date(1700000000000).toISOString())
})

test('directoryEntry reports an unknown mtime as null', () => {
  const entry = directoryEntry(sshEntry({ mtime: 0 }))
  assert.equal(entry.mtime, null)
})

test('directoryEntry tolerates the sparse entries the SSH layer can produce', () => {
  const entry = directoryEntry({ name: 'link', path: '/root/link', type: 'symlink' })
  assert.equal(entry.path, '/root/link')
  assert.equal(entry.size, 0)
  assert.equal(entry.mtime, null)
})
