/**
 * Duplicate-session regression tests.
 *
 * Re-adding a remote workspace at an already-used remote path (changed IP or
 * username, or Remove + Add) used to import the same remote session id under a
 * second local placeholder project directory. DSH's JSONL listing rejects a
 * session id that appears in two project directories, which leaves
 * WorkspaceRegistry failed and every local or remote workspace create returning
 * `gateway/service-unavailable`. These tests pin the guard, the import
 * shortcuts, and the repair/quarantine path.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { SessionMirror } from '../lib/remote-sessions.js'
import { RemoteWorkspaceStore } from '../lib/store.js'
import { projectKey, encodeSegment, decodeSegment } from '../lib/util.js'
import {
  projectOfWorkspacePath, repairSessionConflicts, scanSessionHealth,
} from '../lib/session-repair.js'

const SESSION_ID = 'session-11111111-2222-3333-4444-555555555555'

async function makeHome(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rd-dupes-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'remote-dialog')
  const sessionsRoot = path.join(root, 'sessions')
  return { root, dataDir, sessionsRoot }
}

function remoteLog(id = SESSION_ID) {
  const header = {
    type: 'session', version: 4, id, createdAt: 123,
    cwd: '/srv/app', isSeeded: false, delegationDepth: 0,
  }
  const body = { type: 'session/title', seq: 0, time: 124, data: { title: 'Remote chat' } }
  return Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)),
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(body)}\n`)),
  ])
}

function makeSsh(remotePath, entries) {
  const files = new Map()
  for (const [name, data] of entries) {
    files.set(`${remotePath}/.dsh/sessions/${name}`, data)
  }
  const reads = []
  return {
    files,
    reads,
    async mkdirp() {},
    async stat(_workspace, target) {
      if (!files.has(target)) {
        const error = new Error('not found')
        error.code = 'not-found'
        throw error
      }
      return { path: target, type: 'file', size: files.get(target).length, mode: 0, mtime: 0 }
    },
    async writeFile(_workspace, target, data) {
      files.set(target, Buffer.from(data))
    },
    async list(_workspace, directory) {
      return [...files.keys()]
        .filter(file => file.startsWith(`${directory}/`))
        .map((file, index) => ({
          name: path.posix.basename(file),
          path: file,
          type: 'file',
          size: files.get(file).length,
          mode: 0,
          mtime: index,
        }))
    },
    async readFile(_workspace, target) {
      reads.push(target)
      return files.get(target)
    },
  }
}

function fakeWorkspace(id, root, remotePath = '/srv/app') {
  return {
    id,
    host: '127.0.0.1',
    port: 22,
    username: 'root',
    authType: 'privateKey',
    remotePath,
    localPath: path.join(root, 'remote-dialog', 'workspaces', id),
    title: id,
    keyPath: 'C:/keys/id_ed25519',
    hostFingerprint: 'SHA256:test',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function entityRecorder() {
  const attached = []
  return { attached, entity: { attachSession: async id => { attached.push(id) } } }
}

async function listArtifacts(sessionsRoot) {
  const found = []
  let projects = []
  try { projects = await fs.readdir(sessionsRoot, { withFileTypes: true }) } catch { return found }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let sessions = []
    try { sessions = await fs.readdir(path.join(sessionsRoot, project.name), { withFileTypes: true }) } catch { continue }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const dir = path.join(sessionsRoot, project.name, session.name)
      for (const file of await fs.readdir(dir)) {
        if (file.startsWith('session.v')) found.push({ project: project.name, session: session.name, file, dir })
      }
    }
  }
  return found
}

test('decodeSegment round-trips the encodeSegment grammar', () => {
  for (const value of ['session-abc', 'a/b c~d', '..', '.', '无空格', 'x~002Fy', '~002E']) {
    const encoded = encodeSegment(value)
    assert.equal(decodeSegment(encoded), value)
    assert.equal(encodeSegment(decodeSegment(encoded)), encoded)
  }
})

test('importing the same remote session into a second placeholder writes no duplicate artifact', async t => {
  const { root, dataDir, sessionsRoot } = await makeHome(t)
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [] }))
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, config: {} })
  await store.load()
  const oldWorkspace = fakeWorkspace('rw_old', root)
  const newWorkspace = fakeWorkspace('rw_new', root)
  const ssh = makeSsh('/srv/app', [[`${encodeSegment(SESSION_ID)}.jsonl.zstd`, remoteLog()]])
  const logs = []
  const mirror = new SessionMirror({
    ctx: { get: () => undefined }, store, ssh, sessionsRoot,
    logger: { warn: line => logs.push(line) },
  })

  const oldEntity = entityRecorder()
  const first = await mirror.importWorkspace(oldWorkspace, oldEntity.entity)
  assert.equal(first.imported, 1)
  assert.equal(first.skipped, 0)
  assert.deepEqual(oldEntity.attached, [SESSION_ID])

  const newEntity = entityRecorder()
  const second = await mirror.importWorkspace(newWorkspace, newEntity.entity)
  assert.equal(second.imported, 0)
  assert.equal(second.skipped, 1)
  assert.equal(second.failed, 0)
  assert.deepEqual(newEntity.attached, [], 'the second workspace must not claim the same session')

  const artifacts = await listArtifacts(sessionsRoot)
  assert.equal(artifacts.length, 1, 'exactly one local artifact for the session id')
  assert.equal(artifacts[0].project, projectKey(oldWorkspace.localPath))
  assert.equal(ssh.reads.length, 1, 'the second import needs no download')
  assert.ok(logs.some(line => line.includes('already exists')))
})

test('a pre-existing duplicate is reported and never extended by a third import', async t => {
  const { root, dataDir, sessionsRoot } = await makeHome(t)
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [] }))
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, config: {} })
  await store.load()
  const one = fakeWorkspace('rw_one', root)
  const two = fakeWorkspace('rw_two', root)
  const three = fakeWorkspace('rw_three', root)
  for (const workspace of [one, two]) {
    const dir = path.join(sessionsRoot, projectKey(workspace.localPath), encodeSegment(SESSION_ID))
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), remoteLog())
  }
  const ssh = makeSsh('/srv/app', [[`${encodeSegment(SESSION_ID)}.jsonl.zstd`, remoteLog()]])
  const mirror = new SessionMirror({ ctx: { get: () => undefined }, store, ssh, sessionsRoot })
  const entity = entityRecorder()
  const result = await mirror.importWorkspace(three, entity.entity)
  assert.equal(result.imported, 0)
  assert.equal(result.skipped, 1)
  assert.deepEqual(result.duplicateIds, [SESSION_ID])
  assert.deepEqual(entity.attached, [])
  assert.equal((await listArtifacts(sessionsRoot)).length, 2, 'no third artifact was written')
  assert.equal(ssh.reads.length, 0, 'the filename shortcut sees the existing session id')
})

test('an oversized session entry is rejected before any download', async t => {
  const { root, dataDir, sessionsRoot } = await makeHome(t)
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [] }))
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, config: {} })
  await store.load()
  const workspace = fakeWorkspace('rw_big', root)
  const ssh = makeSsh('/srv/app', [[`${encodeSegment(SESSION_ID)}.jsonl.zstd`, remoteLog()]])
  const originalList = ssh.list
  ssh.list = async (ws, directory) => (await originalList(ws, directory)).map(entry => ({ ...entry, size: 100 * 1024 * 1024 }))
  const mirror = new SessionMirror({ ctx: { get: () => undefined }, store, ssh, sessionsRoot })
  const result = await mirror.importWorkspace(workspace)
  assert.equal(result.failed, 1)
  assert.equal(result.imported, 0)
  assert.equal(ssh.reads.length, 0, 'oversized entry is filtered from the listing, never downloaded')
})

test('importAll continues past an unreachable workspace', async t => {
  const { root, dataDir, sessionsRoot } = await makeHome(t)
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [] }))
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, config: {} })
  await store.load()
  const broken = fakeWorkspace('rw_broken', root, '/broken')
  const healthy = fakeWorkspace('rw_healthy', root, '/srv/app')
  await store.add({ ...broken })
  await store.add({ ...healthy })
  const ssh = makeSsh('/srv/app', [[`${encodeSegment(SESSION_ID)}.jsonl.zstd`, remoteLog()]])
  ssh.mkdirp = async workspace => {
    if (workspace.id === 'rw_broken') throw new Error('remote host unreachable')
  }
  const mirror = new SessionMirror({ ctx: { get: () => undefined }, store, ssh, sessionsRoot })
  const results = await mirror.importAll()
  assert.equal(results.length, 2)
  assert.equal(results[0].workspaceId, 'rw_broken')
  assert.match(results[0].error, /unreachable/)
  assert.equal(results[1].workspaceId, 'rw_healthy')
  assert.equal(results[1].imported, 1)
})

function v3WorkspaceFile({ workspaces, environments, order }) {
  return JSON.stringify({
    unit: { name: 'workspace', version: 3 },
    global: {
      initialized: true,
      workspaceIds: order ?? Object.keys(workspaces),
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: { workspaces, environments },
  }, null, 2)
}

async function writeArtifact(sessionsRoot, workspacePath) {
  const dir = path.join(sessionsRoot, projectKey(workspacePath), encodeSegment(SESSION_ID))
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), remoteLog())
  return dir
}

test('scanSessionHealth and repairSessionConflicts quarantine the extra copy and fix claims (v3)', async t => {
  const { root, dataDir, sessionsRoot } = await makeHome(t)
  const keepPath = path.join(root, 'placeholder-new')
  const dropPath = path.join(root, 'placeholder-old')
  const keptBytes = remoteLog()
  const keptDir = path.join(sessionsRoot, projectKey(keepPath), encodeSegment(SESSION_ID))
  const dropDir = path.join(sessionsRoot, projectKey(dropPath), encodeSegment(SESSION_ID))
  await fs.mkdir(keptDir, { recursive: true })
  await fs.mkdir(dropDir, { recursive: true })
  await fs.writeFile(path.join(keptDir, 'session.v4.jsonl.zstd'), keptBytes)
  await fs.writeFile(path.join(dropDir, 'session.v4.jsonl.zstd'), remoteLog())

  const workspaceFile = path.join(root, 'storages', 'workspace.json')
  await fs.mkdir(path.dirname(workspaceFile), { recursive: true })
  await fs.writeFile(workspaceFile, v3WorkspaceFile({
    order: ['ws-old', 'ws-new'],
    workspaces: {
      'ws-old': { defaultEnvironmentId: 'env-old', title: 'old', sessionIds: [SESSION_ID], createdAt: 'x', updatedAt: 'x' },
      'ws-new': { defaultEnvironmentId: 'env-new', title: 'new', sessionIds: [SESSION_ID], createdAt: 'x', updatedAt: 'y' },
    },
    environments: {
      'env-old': { resources: [{ kind: 'dir', path: dropPath }], createdAt: 'x', updatedAt: 'x' },
      'env-new': { resources: [{ kind: 'dir', path: keepPath }], createdAt: 'x', updatedAt: 'y' },
    },
  }))

  const before = await scanSessionHealth({ sessionsRoot, workspaceFile })
  assert.equal(before.healthy, false)
  assert.equal(before.duplicateSessions.length, 1)
  assert.equal(before.duplicateSessions[0].sessionId, SESSION_ID)
  assert.equal(before.duplicateClaims.length, 1)
  assert.deepEqual(before.duplicateClaims[0].workspaces, [
    { workspaceId: 'ws-old', path: dropPath },
    { workspaceId: 'ws-new', path: keepPath },
  ])

  const quarantineRoot = path.join(dataDir, 'quarantine')
  const result = await repairSessionConflicts({
    sessionsRoot,
    workspaceFile,
    quarantineRoot,
    preferredProjects: [projectOfWorkspacePath(keepPath), projectOfWorkspacePath(dropPath)],
  })
  assert.equal(result.repaired, true)
  assert.equal(result.moved.length, 1)
  assert.equal(result.moved[0].from, dropDir)
  assert.equal(result.moved[0].sessionId, SESSION_ID)
  assert.equal(await fs.readFile(path.join(keptDir, 'session.v4.jsonl.zstd')).then(b => b.equals(keptBytes)), true)
  await assert.rejects(() => fs.access(dropDir))
  assert.equal(await fs.stat(result.moved[0].to).then(s => s.isDirectory()), true)
  assert.equal(result.claimsRepaired, 1)
  assert.equal(result.claimsBackup !== undefined, true)
  const doc = JSON.parse(await fs.readFile(workspaceFile, 'utf8'))
  assert.deepEqual(doc.tables.workspaces['ws-new'].sessionIds, [SESSION_ID])
  assert.deepEqual(doc.tables.workspaces['ws-old'].sessionIds, [])
  assert.deepEqual(Object.keys(doc.tables.environments).sort(), ['env-new', 'env-old'])

  const after = await scanSessionHealth({ sessionsRoot, workspaceFile })
  assert.equal(after.healthy, true)

  const again = await repairSessionConflicts({
    sessionsRoot,
    workspaceFile,
    quarantineRoot,
    preferredProjects: [projectOfWorkspacePath(keepPath)],
  })
  assert.equal(again.repaired, false)
  assert.equal(again.moved.length, 0)
})

test('a v3 fixture picks the artifact its environment claims over a preferred unclaimed project and removes the right claim', async t => {
  const { root, dataDir, sessionsRoot } = await makeHome(t)
  const keepPath = path.join(root, 'placeholder-claimed')
  const dropPath = path.join(root, 'placeholder-other-claim')
  const preferredPath = path.join(root, 'placeholder-unclaimed')
  const keptDir = await writeArtifact(sessionsRoot, keepPath)
  const droppedDir = await writeArtifact(sessionsRoot, dropPath)
  const preferredDir = await writeArtifact(sessionsRoot, preferredPath)

  const workspaceFile = path.join(root, 'storages', 'workspace.json')
  await fs.mkdir(path.dirname(workspaceFile), { recursive: true })
  await fs.writeFile(workspaceFile, v3WorkspaceFile({
    order: ['ws-drop', 'ws-keep', 'ws-unclaimed'],
    workspaces: {
      'ws-drop': { defaultEnvironmentId: 'env-drop', title: 'drop', sessionIds: [SESSION_ID], createdAt: 'x', updatedAt: 'x' },
      'ws-keep': { defaultEnvironmentId: 'env-keep', title: 'keep', sessionIds: [SESSION_ID], createdAt: 'x', updatedAt: 'x' },
      'ws-unclaimed': { defaultEnvironmentId: 'env-unclaimed', title: 'unclaimed', sessionIds: [], createdAt: 'x', updatedAt: 'x' },
    },
    environments: {
      'env-drop': { resources: [{ kind: 'dir', path: dropPath }], createdAt: 'x', updatedAt: 'x' },
      'env-keep': {
        resources: [{ kind: 'dir', path: keepPath }, { kind: 'dir', path: path.join(root, 'extra-folder') }],
        createdAt: 'x',
        updatedAt: 'x',
      },
      'env-unclaimed': { resources: [{ kind: 'dir', path: preferredPath }], createdAt: 'x', updatedAt: 'x' },
    },
  }))

  const health = await scanSessionHealth({ sessionsRoot, workspaceFile })
  assert.equal(health.duplicateClaims.length, 1)
  assert.deepEqual(health.duplicateClaims[0].workspaces, [
    { workspaceId: 'ws-drop', path: dropPath },
    { workspaceId: 'ws-keep', path: keepPath },
  ])

  const result = await repairSessionConflicts({
    sessionsRoot,
    workspaceFile,
    quarantineRoot: path.join(dataDir, 'quarantine'),
    preferredProjects: [
      projectOfWorkspacePath(preferredPath),
      projectOfWorkspacePath(keepPath),
      projectOfWorkspacePath(dropPath),
    ],
  })
  assert.equal(result.repaired, true)
  assert.equal(result.kept.length, 1)
  assert.equal(result.kept[0].project, projectOfWorkspacePath(keepPath))
  assert.equal(result.kept[0].directory, keptDir)
  assert.deepEqual(result.moved.map(item => item.from).sort(), [preferredDir, droppedDir].sort())
  assert.equal(result.claimsRepaired, 1)
  const doc = JSON.parse(await fs.readFile(workspaceFile, 'utf8'))
  assert.deepEqual(doc.tables.workspaces['ws-keep'].sessionIds, [SESSION_ID])
  assert.deepEqual(doc.tables.workspaces['ws-drop'].sessionIds, [])
  assert.deepEqual(doc.tables.workspaces['ws-unclaimed'].sessionIds, [])
})

test('legacy v2 workspace records still resolve claims through record.path', async t => {
  const { root, dataDir, sessionsRoot } = await makeHome(t)
  const oldPath = path.join(root, 'placeholder-old')
  const newPath = path.join(root, 'placeholder-new')
  const oldDir = await writeArtifact(sessionsRoot, oldPath)
  const newDir = await writeArtifact(sessionsRoot, newPath)
  const workspaceFile = path.join(root, 'storages', 'workspace.json')
  await fs.mkdir(path.dirname(workspaceFile), { recursive: true })
  await fs.writeFile(workspaceFile, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { workspaceIds: ['ws-old'] },
    tables: {
      workspaces: {
        'ws-old': { path: oldPath, title: 'old', sessionIds: [SESSION_ID], createdAt: 'x', updatedAt: 'x' },
      },
    },
  }))

  const health = await scanSessionHealth({ sessionsRoot, workspaceFile })
  assert.equal(health.duplicateSessions.length, 1)
  assert.deepEqual(health.duplicateClaims, [])

  const result = await repairSessionConflicts({
    sessionsRoot,
    workspaceFile,
    quarantineRoot: path.join(dataDir, 'quarantine'),
    preferredProjects: [projectOfWorkspacePath(newPath), projectOfWorkspacePath(oldPath)],
  })
  assert.equal(result.kept[0].project, projectOfWorkspacePath(oldPath))
  assert.equal(result.kept[0].directory, oldDir)
  assert.equal(result.moved.length, 1)
  assert.equal(result.moved[0].from, newDir)
  assert.equal(result.claimsRepaired, 0)
})
