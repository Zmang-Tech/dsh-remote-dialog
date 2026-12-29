import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { SessionMirror } from '../lib/remote-sessions.js'
import { RemoteWorkspaceStore } from '../lib/store.js'
import { encodeSegment, projectKey } from '../lib/util.js'

const SESSION_ID = 'session-12345678-1234-1234-1234-123456789abc'

test('SessionMirror imports a remote zstd log and rewrites its cwd', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rw-mirror-'))
  const dataDir = path.join(root, 'data')
  const sessionsRoot = path.join(root, 'sessions')
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, config: {} })
  await store.load()
  const workspace = await store.add({
    host: '127.0.0.1',
    port: 22,
    username: 'root',
    authType: 'privateKey',
    remotePath: '/srv/app',
    keyPath: 'C:/keys/id_ed25519',
  })

  const remoteHeader = {
    type: 'session', version: 4, id: SESSION_ID, createdAt: 123,
    cwd: '/srv/app', isSeeded: false, delegationDepth: 0,
  }
  const remoteText = `${JSON.stringify(remoteHeader)}\n${JSON.stringify({ type: 'session/title', seq: 0, time: 124, data: { title: 'Remote chat' } })}\n`
  const remoteZstd = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(remoteHeader)}\n`)),
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session/title', seq: 0, time: 124, data: { title: 'Remote chat' } })}\n`)),
  ])
  assert.equal(remoteText.length > 0, true)

  const files = new Map([[`/srv/app/.dsh/sessions/${encodeSegment(SESSION_ID)}.jsonl.zstd`, remoteZstd]])
  const ssh = {
    async mkdirp() {},
    async stat(_workspace, remotePath) {
      if (!files.has(remotePath)) {
        const error = new Error('not found')
        error.code = 'not-found'
        throw error
      }
      return { type: 'file', size: files.get(remotePath).length, mode: 0, mtime: 0 }
    },
    async writeFile(_workspace, remotePath, data) {
      files.set(remotePath, Buffer.from(data))
    },
    async list() {
      return [...files.keys()].map((file, index) => ({
        name: path.posix.basename(file), path: file, type: 'file', size: files.get(file).length, mode: 0, mtime: index,
      }))
    },
    async readFile(_workspace, remotePath) {
      return files.get(remotePath)
    },
  }
  const ctx = { get: () => undefined }
  const mirror = new SessionMirror({ ctx, store, ssh, sessionsRoot })
  const attached = []
  const entity = { attachSession: async id => { attached.push(id) } }
  const result = await mirror.importWorkspace(workspace, entity)
  assert.equal(result.imported, 1)
  assert.equal(result.failed, 0)
  assert.deepEqual(attached, [SESSION_ID])

  const localArtifact = path.join(
    sessionsRoot,
    projectKey(workspace.localPath),
    encodeSegment(SESSION_ID),
    'session.v4.jsonl.zstd',
  )
  const localBytes = await fs.readFile(localArtifact)
  const decoded = zlib.zstdDecompressSync(localBytes).toString('utf8')
  const header = JSON.parse(decoded.split('\n')[0])
  assert.equal(header.cwd, workspace.localPath)
  assert.equal(header.id, SESSION_ID)
  assert.match(decoded, /Remote chat/)

  // A second import must not overwrite the local artifact.
  const before = await fs.readFile(localArtifact)
  const second = await mirror.importWorkspace(workspace, entity)
  assert.equal(second.imported, 0)
  assert.equal(second.skipped, 1)
  assert.deepEqual(await fs.readFile(localArtifact), before)

  await fs.rm(root, { recursive: true, force: true })
})

test('SessionMirror skips remote logs that are not in the local v4 session format', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rw-mirror-format-'))
  const dataDir = path.join(root, 'data')
  const sessionsRoot = path.join(root, 'sessions')
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, config: {} })
  await store.load()
  const workspace = await store.add({
    host: '127.0.0.1', port: 22, username: 'root', authType: 'privateKey',
    remotePath: '/srv/app', keyPath: 'C:/keys/id_ed25519',
  })
  const oldId = 'session-00000000-0000-4000-8000-000000000001'
  const oldHeader = { type: 'session', version: 3, id: oldId, createdAt: 1, cwd: '/srv/app' }
  const oldLog = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(oldHeader)}\n`))
  const missingId = 'session-00000000-0000-4000-8000-000000000002'
  const missingHeader = { type: 'session', version: 4, id: missingId, createdAt: 1, cwd: '/srv/app' }
  const missingLog = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(missingHeader)}\n`))
  const files = new Map([
    [`/srv/app/.dsh/sessions/${encodeSegment(oldId)}.jsonl.zstd`, oldLog],
    [`/srv/app/.dsh/sessions/${encodeSegment(missingId)}.jsonl.zstd`, missingLog],
  ])
  const ssh = {
    async mkdirp() {},
    async stat(_workspace, remotePath) {
      if (!files.has(remotePath)) { const error = new Error('not found'); error.code = 'not-found'; throw error }
      return { type: 'file', size: files.get(remotePath).length, mode: 0, mtime: 0 }
    },
    async writeFile(_workspace, remotePath, data) { files.set(remotePath, Buffer.from(data)) },
    async list() {
      return [...files.keys()].map((file, index) => ({
        name: path.posix.basename(file), path: file, type: 'file', size: files.get(file).length, mode: 0, mtime: index,
      }))
    },
    async readFile(_workspace, remotePath) { return files.get(remotePath) },
  }
  const warnings = []
  const mirror = new SessionMirror({ ctx: { get: () => undefined }, store, ssh, sessionsRoot, logger: { warn: line => warnings.push(line) } })
  const attached = []
  const result = await mirror.importWorkspace(workspace, { attachSession: async id => { attached.push(id) } })
  assert.equal(result.imported, 0)
  assert.equal(result.skipped, 2)
  assert.deepEqual(attached, [])
  assert.ok(warnings.some(line => line.includes('session format v3')))
  assert.ok(warnings.some(line => line.includes(`skipped`)))
  const artifactDir = path.join(sessionsRoot, projectKey(workspace.localPath))
  await assert.rejects(() => fs.stat(artifactDir), /ENOENT/)
  await fs.rm(root, { recursive: true, force: true })
})
