import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { RemoteWorkspaceStore, displayTitle, resolveSessionsRoot, samePath } from '../lib/store.js'

test('store persists, resolves and removes workspace records', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rw-store-'))
  const dataDir = path.join(root, 'data')
  const sessionsRoot = path.join(root, 'sessions')
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, config: {} })
  await store.load()
  assert.equal(store.list().length, 0)

  const first = await store.add({
    host: '10.0.0.5',
    port: 22,
    username: 'root',
    authType: 'privateKey',
    remotePath: '/srv/app',
    keyPath: 'C:/keys/id_ed25519',
    hostFingerprint: 'SHA256:test',
    title: '',
  })
  assert.equal(first.remotePath, '/srv/app')
  assert.equal(first.title, 'app · root@10.0.0.5')
  assert.equal(displayTitle(first), 'app · root@10.0.0.5')
  assert.equal(store.findByLocalPath(first.localPath)?.id, first.id)
  assert.equal(store.resolve(first.id)?.id, first.id)
  assert.equal(store.resolve(first.localPath)?.id, first.id)
  assert.equal(samePath(first.localPath, first.localPath), true)
  assert.ok((await fs.stat(first.localPath)).isDirectory())

  await assert.rejects(
    store.add({ host: '10.0.0.5', port: 22, username: 'root', remotePath: '/srv/app' }),
    /already registered/,
  )

  const reloaded = new RemoteWorkspaceStore({ dataDir, sessionsRoot, config: {} })
  await reloaded.load()
  assert.equal(reloaded.list().length, 1)
  assert.equal(reloaded.list()[0].remotePath, '/srv/app')

  assert.equal(await reloaded.remove(first.id), true)
  assert.equal(reloaded.list().length, 0)
  await fs.rm(root, { recursive: true, force: true })
})

test('resolveSessionsRoot prefers an explicit root, then dshHomePath, then DSH_HOME', () => {
  const home = path.join(os.tmpdir(), 'dsh-rw-home')
  const dshHomePath = (...segments) => path.join(home, ...segments)
  const ctx = { get: name => (name === 'dshHomePath' ? dshHomePath : undefined) }
  assert.equal(resolveSessionsRoot({}, ctx), path.join(home, 'sessions'))
  assert.equal(resolveSessionsRoot({ sessionsRoot: path.join(home, 'explicit') }, ctx), path.join(home, 'explicit'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(home, 'env-home')
  try {
    assert.equal(resolveSessionsRoot({}, { get: () => undefined }), path.join(home, 'env-home', 'sessions'))
    assert.equal(resolveSessionsRoot({}), path.join(home, 'env-home', 'sessions'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('store generates an Ed25519 key once and reuses it', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rw-key-'))
  const store = new RemoteWorkspaceStore({
    dataDir: path.join(root, 'data'),
    sessionsRoot: path.join(root, 'sessions'),
    config: {},
  })
  await store.load()
  const first = await store.ensureKeyPair()
  assert.match(first.publicKey, /^ssh-ed25519 /)
  const second = await store.ensureKeyPair()
  assert.equal(second.created, false)
  assert.equal(second.publicKey, first.publicKey)
  await fs.rm(root, { recursive: true, force: true })
})
