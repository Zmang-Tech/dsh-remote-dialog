/** Remote conversation mirroring between the local session store and a remote `.dsh` directory. */

import fs from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { RemoteWorkspaceError, decodeSegment, encodeSegment, ensureDir, messageOf, normalizePosix, posixJoin, projectKey } from './util.js'
import { scanSessionArtifacts } from './session-repair.js'
import { findRemoteWorkspaceForSession } from './registry.js'

/** Current session format generation used by the shipped JSONL backend. */
const SESSION_FORMAT_VERSION = 4
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const MAX_IMPORT_BYTES = 64 * 1024 * 1024

/** Recover the session id from a mirrored file name; undefined unless it is canonical. */
function sessionIdForEntry(name) {
  const match = /^(.*)\.jsonl(?:\.zstd)?$/u.exec(name)
  if (match === null) return undefined
  const raw = match[1]
  if (!/^[A-Za-z0-9._~-]+$/u.test(raw)) return undefined
  try {
    const id = decodeSegment(raw)
    if (id === '' || encodeSegment(id) !== raw) return undefined
    return id
  } catch {
    return undefined
  }
}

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

/** ZSTD frame options matching the local JSONL backend's checksummed frames. */
const ZSTD_FRAME_OPTIONS = zlib.constants.ZSTD_c_checksumFlag === undefined
  ? undefined
  : { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }

/** Compress one text frame in the local JSONL backend's physical format. */
function compressFrame(text) {
  const bytes = Buffer.from(text, 'utf8')
  return ZSTD_FRAME_OPTIONS === undefined ? zlib.zstdCompressSync(bytes) : zlib.zstdCompressSync(bytes, ZSTD_FRAME_OPTIONS)
}

/** Encode a session log in the local backend's physical format. */
function encodeLog(text, compression) {
  if (compression === 'none') return Buffer.from(text, 'utf8')
  const newline = text.indexOf('\n')
  if (newline < 0) throw new RemoteWorkspaceError('session-encode-failed', 'Session log has no header line.', { status: 500 })
  const header = text.slice(0, newline + 1)
  const rest = text.slice(newline + 1)
  const headerFrame = compressFrame(header)
  if (rest === '') return headerFrame
  const restFrame = compressFrame(rest)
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

/** Whether a parsed remote header uses the local harness's supported session format. */
function isSupportedHeader(header) {
  if (header.version !== SESSION_FORMAT_VERSION) return false
  if (typeof header.isSeeded !== 'boolean') return false
  if (typeof header.createdAt !== 'number' || !Number.isSafeInteger(header.createdAt) || header.createdAt < 0) return false
  if (header.delegationDepth !== undefined
    && (typeof header.delegationDepth !== 'number' || !Number.isSafeInteger(header.delegationDepth) || header.delegationDepth < 0)) return false
  return true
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
    /** One in-flight `.dsh` bootstrap per workspace (parallel syncs may race it). */
    this.ensuring = new Map()
    /** Bumped by `forgetWorkspace` so a late old-host ensure cannot mark the new target ensured. */
    this.epochs = new Map()
  }

  /** Remote `.dsh` directory for one workspace. */
  dshPath(workspace) {
    return posixJoin(workspace.remotePath, '.dsh')
  }

  /** Remote sessions directory for one workspace. */
  remoteSessionsPath(workspace) {
    return posixJoin(this.dshPath(workspace), 'sessions')
  }

  /**
   * Compression used for mirrored local artifacts. The shipped JSONL backend
   * defaults to Zstandard; the former directory walk always resolved to this
   * value and only added readdir noise to the first import.
   */
  async localCompression() {
    if (this.compression === null) this.compression = 'zstd'
    return this.compression
  }

  /** Drop remote-workspace caches after removal or a connection edit. */
  forgetWorkspace(workspaceId) {
    const id = String(workspaceId)
    this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1)
    this.ensured.delete(id)
    this.ensuring.delete(id)
    for (const key of [...this.synced.keys()]) {
      if (key === id || key.startsWith(`${id}:`)) this.synced.delete(key)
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
    const inflight = this.ensuring.get(workspace.id)
    if (inflight !== undefined) return inflight
    const epoch = this.epochs.get(workspace.id) ?? 0
    const task = this.#ensureRemoteDsh(workspace).then(() => {
      // A connection edit/removal while this bootstrap was in flight makes its
      // result belong to the old host; never cache it for the new target.
      if ((this.epochs.get(workspace.id) ?? 0) === epoch) this.ensured.add(workspace.id)
    }).finally(() => {
      if (this.ensuring.get(workspace.id) === task) this.ensuring.delete(workspace.id)
    })
    this.ensuring.set(workspace.id, task)
    return task
  }

  /** Perform the one-time `.dsh` bootstrap; `ensureRemoteDsh` deduplicates callers. */
  async #ensureRemoteDsh(workspace) {
    await this.ssh.mkdirp(workspace, this.remoteSessionsPath(workspace))
    const readmePath = posixJoin(this.dshPath(workspace), 'README.md')
    const readme = [
      '# DeepSeek Harness remote workspace data',
      '',
      'This directory is maintained by the `dsh-remote-dialog` plugin.',
      '',
      '- `sessions/` holds one mirrored conversation log per Session.',
      '- `remote-dialog.json` describes the workspace registered by the plugin.',
      '',
      'Do not edit session files while DeepSeek Harness is connected to this workspace.',
      '',
    ].join('\n')
    const existing = await this.ssh.stat(workspace, readmePath).catch(() => null)
    if (existing === null) await this.ssh.writeFile(workspace, readmePath, Buffer.from(readme, 'utf8'))
    const metadataPath = posixJoin(this.dshPath(workspace), 'remote-dialog.json')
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
  }

  /** Mirror one local session artifact to the remote workspace. */
  async syncSession(sessionId, workspace, options = {}) {
    const key = `${workspace.id}:${String(sessionId)}`
    const existing = this.inflight.get(key)
    if (existing !== undefined && options.force !== true) return existing
    // A forced sync waits for the current write and then takes one fresh
    // snapshot: the latest snapshot covers everything an earlier queued sync
    // would have sent, without letting two SFTP writes race the same path.
    const previous = existing === undefined ? Promise.resolve() : existing.catch(() => {})
    const promise = previous.then(() => this.#syncSession(sessionId, workspace)).finally(() => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key)
    })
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
      this.logger.warn?.(`[remote-dialog] session sync failed for ${String(sessionId)}: ${messageOf(error)}`)
      return { synced: false, reason: messageOf(error) }
    }
  }

  /** Import mirrored conversations from a remote workspace into the local session store. */
  async importWorkspace(workspace, workspaceEntity, options = {}) {
    const compression = await this.localCompression()
    try {
      await this.ensureRemoteDsh(workspace)
    } catch (error) {
      // A stale host (changed IP/user, or an offline network) must not abort
      // restoration of the remaining workspaces.
      if (options.tolerant !== false) {
        this.logger.warn?.(`[remote-dialog] cannot prepare remote sessions for ${workspace.id}: ${messageOf(error)}`)
        return { imported: 0, skipped: 0, failed: 0, error: messageOf(error) }
      }
      throw error
    }
    let entries = []
    try {
      entries = await this.ssh.list(workspace, this.remoteSessionsPath(workspace))
    } catch (error) {
      if (options.tolerant !== false) {
        this.logger.warn?.(`[remote-dialog] cannot list remote sessions for ${workspace.id}: ${messageOf(error)}`)
        return { imported: 0, skipped: 0, failed: 0, error: messageOf(error) }
      }
      throw error
    }
    let imported = 0
    let skipped = 0
    let failed = 0
    const importedIds = []
    const duplicateIds = new Set()
    const currentProject = projectKey(workspace.localPath)
    const localIndex = new Map()
    for (const artifact of await scanSessionArtifacts(this.sessionsRoot)) {
      let projects = localIndex.get(artifact.sessionId)
      if (projects === undefined) {
        projects = new Set()
        localIndex.set(artifact.sessionId, projects)
      }
      projects.add(artifact.project)
    }
    const noteDuplicate = sessionId => {
      duplicateIds.add(String(sessionId))
      this.logger.warn?.(`[remote-dialog] session ${sessionId} already exists in multiple local project directories; not writing or attaching another copy (use the session repair endpoint to quarantine the extras)`)
    }
    const attachExisting = async (sessionId, projects) => {
      // A session already on disk may only be attached when this workspace is
      // its sole owner. Attaching a copy stored under another workspace's
      // placeholder would make two workspaces claim the same session id, which
      // is another permanent WorkspaceRegistry startup failure.
      if (projects.size > 1) {
        noteDuplicate(sessionId)
        return
      }
      if (!projects.has(currentProject)) {
        this.logger.warn?.(`[remote-dialog] session ${sessionId} already exists under another local workspace project; keeping that copy and not writing a duplicate`)
        return
      }
      if (workspaceEntity === undefined) return
      await workspaceEntity.attachSession(sessionId).catch(error => {
        this.logger.warn?.(`[remote-dialog] cannot attach existing session ${sessionId}: ${messageOf(error)}`)
      })
    }
    for (const entry of entries) {
      if (entry.type !== 'file' || !/\.jsonl(?:\.zstd)?$/u.test(entry.name)) continue
      if (Number(entry.size ?? 0) > MAX_IMPORT_BYTES) {
        failed += 1
        this.logger.warn?.(`[remote-dialog] skipped oversized session file ${entry.path}: ${entry.size} bytes`)
        continue
      }
      // Plugin-written names carry the session id, so an already-local log
      // needs no download (re-imports and startup restore become O(1) per file).
      const candidateId = sessionIdForEntry(entry.name)
      if (candidateId !== undefined) {
        const projects = localIndex.get(candidateId)
        if (projects !== undefined && projects.size > 0) {
          skipped += 1
          await attachExisting(candidateId, projects)
          continue
        }
      }
      try {
        const remoteBytes = await this.ssh.readFile(workspace, entry.path, MAX_IMPORT_BYTES, { knownSize: Number(entry.size ?? 0) })
        const decoded = decodeLog(remoteBytes)
        const header = readHeader(decoded.text)
        if (header === null) {
          skipped += 1
          continue
        }
        if (!isSupportedHeader(header)) {
          skipped += 1
          this.logger.warn?.(`[remote-dialog] skipped ${entry.path}: session format v${String(header.version)} cannot be imported into local format v${SESSION_FORMAT_VERSION}`)
          continue
        }
        const sid = String(header.id)
        const existingProjects = localIndex.get(sid)
        if (existingProjects !== undefined && existingProjects.size > 0) {
          // The same conversation already exists under a local project key.
          // Writing it again under this placeholder would leave two session
          // artefacts with one id; DSH's JSONL listing then throws and the
          // workspace services stay unavailable on every later start.
          skipped += 1
          await attachExisting(sid, existingProjects)
          continue
        }
        const localPath = this.localArtifactPath(workspace, header.id, compression)
        const localText = rewriteHeader(decoded.text, { cwd: workspace.localPath })
        const localBytes = encodeLog(localText, compression)
        await ensureDir(path.dirname(localPath))
        await fs.writeFile(localPath, localBytes)
        let projects = localIndex.get(sid)
        if (projects === undefined) {
          projects = new Set()
          localIndex.set(sid, projects)
        }
        projects.add(currentProject)
        imported += 1
        importedIds.push(header.id)
        if (workspaceEntity !== undefined) {
          await workspaceEntity.attachSession(header.id).catch(error => {
            this.logger.warn?.(`[remote-dialog] cannot attach imported session ${header.id}: ${messageOf(error)}`)
          })
        }
      } catch (error) {
        failed += 1
        this.logger.warn?.(`[remote-dialog] cannot import ${entry.path}: ${messageOf(error)}`)
      }
    }
    return {
      imported, skipped, failed, importedIds,
      ...(duplicateIds.size > 0 ? { duplicateIds: [...duplicateIds] } : {}),
    }
  }

  /** Import every registered workspace; one stale host never blocks the rest. */
  async importAll(workspaceEntities = new Map()) {
    const results = []
    for (const workspace of this.store.list()) {
      if (workspace.detached === true) continue
      const entity = workspaceEntities.get(workspace.id)
      try {
        results.push({ workspaceId: workspace.id, ...(await this.importWorkspace(workspace, entity)) })
      } catch (error) {
        this.logger.warn?.(`[remote-dialog] cannot restore workspace ${workspace.id}: ${messageOf(error)}`)
        results.push({ workspaceId: workspace.id, imported: 0, skipped: 0, failed: 0, error: messageOf(error) })
      }
    }
    return results
  }

  /** Mirror every live session whose working directory belongs to a remote workspace. */
  async syncAll() {
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) return []
    const results = []
    for (const session of sessions.list()) {
      const workspace = findRemoteWorkspaceForSession(this.ctx, this.store, session)
      if (workspace === undefined || workspace.detached === true) continue
      results.push({ sessionId: session.id, ...(await this.syncSession(session.id, workspace)) })
    }
    return results
  }
}

/** Normalize a remote path for use in logs and metadata. */
export function remoteDialogPath(workspace) {
  return normalizePosix(workspace.remotePath)
}
