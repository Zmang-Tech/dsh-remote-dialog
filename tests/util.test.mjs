import test from 'node:test'
import assert from 'node:assert/strict'
import {
  encodeSegment, posixBasename, posixDirname, posixJoin, projectKey, resolveRemotePath, shellQuote,
} from '../lib/util.js'

test('posix helpers normalize remote paths', () => {
  assert.equal(posixJoin('/root', 'project', 'src'), '/root/project/src')
  assert.equal(posixJoin('/root/', '../other'), '/other')
  assert.equal(posixDirname('/root/project/file.txt'), '/root/project')
  assert.equal(posixDirname('/root'), '/')
  assert.equal(posixBasename('/root/project/file.txt'), 'file.txt')
  assert.equal(resolveRemotePath('src/index.ts', '/root/app'), '/root/app/src/index.ts')
  assert.equal(resolveRemotePath('/etc/hosts', '/root/app'), '/etc/hosts')
  assert.equal(resolveRemotePath('~/app', '/root'), '/root/app')
})

test('shellQuote survives single quotes', () => {
  assert.equal(shellQuote("a'b"), "'a'\\''b'")
  assert.equal(shellQuote(''), "''")
})

test('session persistence path encoding matches the shipped layout', () => {
  assert.equal(projectKey('D:\\DeepSeek_Plugins'), '--D-DeepSeek_Plugins--')
  assert.equal(projectKey('/root/test_dsh_remote_workspace'), '--root-test_dsh_remote_workspace--')
  assert.equal(encodeSegment('session-1234'), 'session-1234')
  assert.equal(encodeSegment('..'), '~002E~002E')
})
