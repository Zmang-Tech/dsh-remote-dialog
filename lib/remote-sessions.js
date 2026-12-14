/** Remote conversation mirroring between the local session store and a remote `.dsh` directory. */

import fs from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { RemoteWorkspaceError, encodeSegment, ensureDir, messageOf, normalizePosix, posixJoin, projectKey } from './util.js'

/** Current session format generation used by the shipped JSONL backend. */
const SESSION_FORMAT_VERSION = 4
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Whether a buffer starts with the Zstandard frame magic. */
function isZstd(buffer) {
  return buffer.length >= 4 && buffer.subarray(0, 4).equals(ZSTD_MAGIC)
}

/** Decompress a session artifact when needed. */
function decodeLog(buffer) {
  if (!isZstd(buffer)) return { text: buffer.toString('utf8'), compression: 'none' }
  try {
    return { text: zlib.zstdDecompressSync(buffer).toString('utf8'), compression: 'zstd' }
  } catch (error) {
    throw new RemoteWorkspaceError('session-decode-failed', `Cannot decode the session log: ${messageOf(error)}`, { status: 500 })
  }
}

/** Encode a session log in the local backend's physical format. */
function encodeLog(text, compression) {
  if (compression === 'none') return Buffer.from(text, 'utf8')
  const newline = text.indexOf('\n')
  if (newline < 0) throw new RemoteWorkspaceError('session-encode-failed', 'Session log has no header line.', { status: 500 })
  const header = text.slice(0, newline + 1)
  const rest = text.slice(newline + 1)
  const headerFrame = zlib.zstdCompressSync(Buffer.from(header, 'utf8'))
  if (rest === '') return headerFrame
  const restFrame = zlib.zstdCompressSync(Buffer.from(rest, 'utf8'))
  return Buffer.concat([headerFrame, restFrame])
}

/** Read the logical header line from a session log. */
function readHeader(text) {
  const newline = text.indexOf('\n')
  const line = newline < 0 ? text : text.slice(0, newline)
  try {
    const header = JSON.parse(line)
    if (typeof header !== 'object' || header === null || header.type !== 'session' || typeof header.id !== 'string') return null
    return header
  } catch {
    return null
  }
}

/** Replace the header's cwd and return the complete logical log text. */
function rewriteHeader(text, patch) {
  const newline = text.indexOf('\n')
  if (newline < 0) throw new RemoteWorkspaceError('session-corrupt', 'Session log has no header line.', { status: 500 })
  const header = JSON.parse(text.slice(0, newline))
  Object.assign(header, patch)
  return `${JSON.stringify(header)}\n${text.slice(newline + 1)}`
}

/** Mirror remote conversations into the remote workspace's `.dsh` directory. */
export class SessionMirror {
  /**
   * @param {{
   *   ctx: any, store: import('./store.js').RemoteWorkspaceStore,
   *   ssh: import('./ssh.js').SshPool, logger?: Record<string, Function>,
   *   sessionsRoot: string,
   * }} options
   */
  constructor(options) {
    this.ctx = options.ctx
    this.store = options.store
    this.ssh = options.ssh
    this.logger = options.logger ?? {}
    this.sessionsRoot = options.sessionsRoot
    this.compression = null
    this.inflight = new Map()
    this.synced = new Map()
    this.ensured = new Set()
  }

  /** Remote `.dsh` directory for one workspace. */
  dshPath(workspace) {
    return posixJoin(workspace.remotePath, '.dsh')
  }

  /** Remote sessions directory for one workspace. */
  remoteSessionsPath(workspace) {
    return posixJoin(this.dshPath(workspace), 'sessions')
  }

  /** Detect the local backend compression by looking for materialized artifacts. */
  async localCompression() {
    if (this.compression !== null) return this.compression
    this.compression = 'zstd'
    try {
      const projects = await fs.readdir(this.sessionsRoot, { withFileTypes: true })
      for (const project of projects) {
        if (!project.isDirectory()) continue
        const sessions = await fs.readdir(path.join(this.sessionsRoot, project.name), { withFileTypes: true })
        for (const session of sessions) {
          if (!session.isDirectory()) continue
          const files = await fs.readdir(path.join(this.sessionsRoot, project.name, session.name)).catch(() => [])
          if (files.some(file => file.endsWith('.zstd'))) return this.compression
        }
      }
      // No materialized session yet: the shipped backend defaults to Zstandard.
      return this.compression
    } catch {
      return this.compression
    }
  }

  /** Local artifact path for one session of a remote workspace. */
  localArtifactPath(workspace, sessionId, compression = 'zstd') {
    const suffix = compression === 'none' ? '.jsonl' : '.jsonl.zstd'
    return path.join(
      this.sessionsRoot,
      projectKey(workspace.localPath),
      encodeSegment(String(sessionId)),
      `session.v${SESSION_FORMAT_VERSION}${suffix}`,
    )
  }

  /** Ensure the remote `.dsh` directory exists and carries a short README. */
  async ensureRemoteDsh(workspace) {
    if (this.ensured.has(workspace.id)) return
    await this.ssh.mkdirp(workspace, this.remoteSessionsPath(workspace))
    const readmePath = posixJoin(this.dshPath(workspace), 'README.md')
    const readme = [
      '# DeepSeek Harness remote workspace data',
      '',
      'This directory is maintained by the `dsh-remote-workspace` plugin.',
      '',
      '- `sessions/` holds one mirrored conversation log per Session.',
      '- `remote-workspace.json` describes the workspace registered by the plugin.',
      '',
      'Do not edit session files while DeepSeek Harness is connected to this workspace.',
      '',
    ].join('\n')
    const existing = await this.ssh.stat(workspace, readmePath).catch(() => null)
    if (existing === null) await this.ssh.writeFile(workspace, readmePath, Buffer.from(readme, 'utf8'))
    const metadataPath = posixJoin(this.dshPath(workspace), 'remote-workspace.json')
    const metadata = `${JSON.stringify({
      version: 1,
      id: workspace.id,
      host: workspace.host,
      port: workspace.port,
      username: workspace.username,
      path: workspace.remotePath,
      title: workspace.title,
      updatedAt: new Date().toISOString(),
    }, null, 2)}\n`
    await this.ssh.writeFile(workspace, metadataPath, Buffer.from(metadata, 'utf8'))
    this.ensured.add(workspace.id)
  }

  /** Mirror one local session artifact to the remote workspace. */
  async syncSession(sessionId, workspace, options = {}) {
    const key = `${workspace.id}:${String(sessionId)}`
    const existing = this.inflight.get(key)
    if (existing !== undefined && options.force !== true) return existing
    const promise = this.#syncSession(sessionId, workspace).finally(() => this.inflight.delete(key))
    this.inflight.set(key, promise)
    return promise
  }

  async #syncSession(sessionId, workspace) {
    try {
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence === undefined) return { synced: false, reason: 'session-persistence-unavailable' }
      let snapshot = await persistence.stat(String(sessionId))
      if (snapshot?.location?.path === undefined) {
        await persistence.flush().catch(() => {})
        snapshot = await persistence.stat(String(sessionId))
      }
      const artifactPath = snapshot?.location?.path
      if (typeof artifactPath !== 'string' || artifactPath === '') return { synced: false, reason: 'not-materialized' }
      const bytes = await fs.readFile(artifactPath)
      await this.ensureRemoteDsh(workspace)
      const suffix = artifactPath.endsWith('.zstd') ? '.jsonl.zstd' : '.jsonl'
      const remotePath = posixJoin(this.remoteSessionsPath(workspace), `${encodeSegment(String(sessionId))}${suffix}`)
      await this.ssh.writeFile(workspace, remotePath, bytes)
      this.synced.set(String(sessionId), Date.now())
      return { synced: true, remotePath, bytes: bytes.length }
    } catch (error) {
      this.logger.warn?.(`[remote-workspace] session sync failed for ${String(sessionId)}: ${messageOf(error)}`)
      return { synced: false, reason: messageOf(error) }
    }
  }

  /** Import mirrored conversations from a remote workspace into the local session store. */
  async importWorkspace(workspace, workspaceEntity, options = {}) {
    const compression = await this.localCompression()
    await this.ensureRemoteDsh(workspace)
    let entries = []
    try {
      entries = await this.ssh.list(workspace, this.remoteSessionsPath(workspace))
    } catch (error) {
      if (options.tolerant !== false) {
        this.logger.warn?.(`[remote-workspace] cannot list remote sessions for ${workspace.id}: ${messageOf(error)}`)
        return { imported: 0, skipped: 0, failed: 0, error: messageOf(error) }
      }
      throw error
    }
    let imported = 0
    let skipped = 0
    let failed = 0
    const importedIds = []
    for (const entry of entries) {
      if (entry.type !== 'file' || !/\.jsonl(?:\.zstd)?$/u.test(entry.name)) continue
      try {
        const remoteBytes = await this.ssh.readFile(workspace, entry.path, 64 * 1024 * 1024)
        const decoded = decodeLog(remoteBytes)
        const header = readHeader(decoded.text)
        if (header === null) {
          skipped += 1
          continue
        }
        const localPath = this.localArtifactPath(workspace, header.id, compression)
        const exists = await fs.access(localPath).then(() => true).catch(() => false)
        if (!exists) {
          const localText = rewriteHeader(decoded.text, { cwd: workspace.localPath })
          const localBytes = encodeLog(localText, compression)
          await ensureDir(path.dirname(localPath))
          await fs.writeFile(localPath, localBytes)
          imported += 1
          importedIds.push(header.id)
        } else {
          skipped += 1
        }
        if (workspaceEntity !== undefined) {
          await workspaceEntity.attachSession(header.id).catch(error => {
            this.logger.warn?.(`[remote-workspace] cannot attach imported session ${header.id}: ${messageOf(error)}`)
          })
        }
      } catch (error) {
        failed += 1
        this.logger.warn?.(`[remote-workspace] cannot import ${entry.path}: ${messageOf(error)}`)
      }
    }
    return { imported, skipped, failed, importedIds }
  }

  /** Import every registered workspace. */
  async importAll(workspaceEntities = new Map()) {
    const results = []
    for (const workspace of this.store.list()) {
      const entity = workspaceEntities.get(workspace.id)
      results.push({ workspaceId: workspace.id, ...(await this.importWorkspace(workspace, entity)) })
    }
    return results
  }

  /** Mirror every live session whose working directory belongs to a remote workspace. */
  async syncAll() {
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) return []
    const results = []
    for (const session of sessions.list()) {
      const cwd = session.header?.cwd
      if (typeof cwd !== 'string') continue
      const workspace = this.store.findByLocalPath(cwd)
      if (workspace === undefined) continue
      results.push({ sessionId: session.id, ...(await this.syncSession(session.id, workspace)) })
    }
    return results
  }
}

/** Normalize a remote path for use in logs and metadata. */
export function remoteWorkspacePath(workspace) {
  return normalizePosix(workspace.remotePath)
}
