/** Durable registry of remote workspaces and the plugin's local data directory. */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  RemoteWorkspaceError, clampInt, ensureDir, isRecord, makeId, messageOf, normalizePosix, nowIso,
  posixBasename, readJsonFile, text, textOr, writeJsonAtomic,
} from './util.js'

const execFileAsync = promisify(execFile)

/** Directory holding one installed plugin's durable data. */
export function resolveDataDir(ctx, config = {}) {
  const configured = text(config.dataDir)
  if (configured !== '') return path.resolve(configured)
  try {
    const homePath = ctx.get('dshHomePath')
    if (typeof homePath === 'function') {
      const resolved = homePath('remote-dialog')
      if (typeof resolved === 'string' && resolved.trim() !== '') return resolved
    }
  } catch {
    // fall through
  }
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'remote-dialog')
}

/** Local session-persistence root used by the shipped JSONL backend. */
export function resolveSessionsRoot(config = {}, ctx) {
  const configured = text(config.sessionsRoot)
  if (configured !== '') return path.resolve(configured)
  try {
    const homePath = ctx?.get?.('dshHomePath')
    if (typeof homePath === 'function') {
      const resolved = homePath('sessions')
      if (typeof resolved === 'string' && resolved.trim() !== '') return resolved
    }
  } catch {
    // fall through to the environment/home default
  }
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'sessions')
}

const DEFAULT_SETTINGS = Object.freeze({
  connectTimeoutMs: 20000,
  commandTimeoutMs: 120000,
  keepaliveIntervalMs: 10000,
  maxReadBytes: 1048576,
  maxListEntries: 2000,
})

/** Normalize connection settings. */
function normalizeSettings(input) {
  const source = isRecord(input) ? input : {}
  return {
    connectTimeoutMs: clampInt(source.connectTimeoutMs, DEFAULT_SETTINGS.connectTimeoutMs, 2000, 120000),
    commandTimeoutMs: clampInt(source.commandTimeoutMs, DEFAULT_SETTINGS.commandTimeoutMs, 1000, 1800000),
    keepaliveIntervalMs: clampInt(source.keepaliveIntervalMs, DEFAULT_SETTINGS.keepaliveIntervalMs, 1000, 120000),
    maxReadBytes: clampInt(source.maxReadBytes, DEFAULT_SETTINGS.maxReadBytes, 1024, 16 * 1024 * 1024),
    maxListEntries: clampInt(source.maxListEntries, DEFAULT_SETTINGS.maxListEntries, 10, 20000),
  }
}

/** Normalize one stored remote workspace record. */
function normalizeWorkspace(input) {
  if (!isRecord(input)) return null
  const host = text(input.host)
  const remotePath = text(input.remotePath)
  if (host === '' || remotePath === '') return null
  const id = text(input.id) || makeId('rw')
  const port = clampInt(input.port, 22, 1, 65535)
  const username = text(input.username) || 'root'
  const authType = text(input.authType) === 'privateKey' ? 'privateKey' : 'password'
  return {
    id,
    host,
    port,
    username,
    authType,
    remotePath: normalizePosix(remotePath),
    localPath: text(input.localPath),
    title: text(input.title),
    keyPath: text(input.keyPath),
    hostFingerprint: text(input.hostFingerprint),
    createdAt: text(input.createdAt) || nowIso(),
    updatedAt: text(input.updatedAt) || nowIso(),
    lastConnectedAt: text(input.lastConnectedAt),
    // True when the DSH Workspace registration was deleted from DSH's own UI:
    // the saved connection stays available for "Use", but startup must not
    // recreate the Workspace behind the user's back.
    detached: input.detached === true,
  }
}

/** Public projection of one workspace (never includes secrets). */
export function publicWorkspace(workspace) {
  if (workspace === null || workspace === undefined) return null
  return {
    id: workspace.id,
    host: workspace.host,
    port: workspace.port,
    username: workspace.username,
    authType: workspace.authType,
    remotePath: workspace.remotePath,
    localPath: workspace.localPath,
    title: workspace.title || displayTitle(workspace),
    hostFingerprint: workspace.hostFingerprint,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
    lastConnectedAt: workspace.lastConnectedAt,
    detached: workspace.detached === true,
  }
}

/** Default display title for a remote workspace. */
export function displayTitle(workspace) {
  const base = posixBasename(workspace.remotePath)
  return `${base || workspace.remotePath} · ${workspace.username}@${workspace.host}`
}

/** Durable registry for remote workspaces. */
export class RemoteWorkspaceStore {
  /**
   * @param {{ dataDir: string, sessionsRoot?: string, logger?: Record<string, Function>, config?: Record<string, unknown> }} options
   */
  constructor(options) {
    this.dataDir = options.dataDir
    this.sessionsRoot = options.sessionsRoot || resolveSessionsRoot(options.config)
    this.logger = options.logger ?? {}
    this.registryFile = path.join(this.dataDir, 'workspaces.json')
    this.keysDir = path.join(this.dataDir, 'keys')
    this.knownHostsFile = path.join(this.dataDir, 'known_hosts')
    this.sessionMirrorRoot = path.join(this.dataDir, 'session-mirror')
    this.settings = normalizeSettings(options.config)
    this.workspaces = []
    this.loaded = false
  }

  /** Load the durable registry; missing or invalid files start empty. */
  async load() {
    await ensureDir(this.dataDir)
    await ensureDir(this.keysDir)
    const document = await readJsonFile(this.registryFile, null)
    const source = isRecord(document) ? document : {}
    if (isRecord(source.settings)) this.settings = normalizeSettings({ ...this.settings, ...source.settings })
    const records = Array.isArray(source.workspaces) ? source.workspaces : []
    const seen = new Set()
    this.workspaces = []
    for (const input of records) {
      const record = normalizeWorkspace(input)
      if (record === null || seen.has(record.id)) continue
      seen.add(record.id)
      record.localPath = record.localPath || this.localPathFor(record.id)
      record.localPath = path.resolve(record.localPath)
      this.workspaces.push(record)
    }
    this.loaded = true
    return this.workspaces
  }

  /** Persist the registry. */
  async save() {
    await writeJsonAtomic(this.registryFile, {
      version: 1,
      updatedAt: nowIso(),
      settings: this.settings,
      workspaces: this.workspaces,
    })
  }

  /** All workspaces. */
  list() {
    return [...this.workspaces]
  }

  /** One workspace by id. */
  get(id) {
    const reference = text(id)
    if (reference === '') return undefined
    return this.workspaces.find(workspace => workspace.id === reference)
  }

  /** Resolve a workspace by id, local path, or display title. */
  resolve(reference) {
    const value = text(reference)
    if (value === '') return undefined
    return this.workspaces.find(workspace => workspace.id === value)
      || this.workspaces.find(workspace => path.resolve(workspace.localPath) === path.resolve(value))
      || this.workspaces.find(workspace => workspace.title === value || displayTitle(workspace) === value)
  }

  /** Resolve a remote workspace by the local placeholder path used as a session cwd. */
  findByLocalPath(localPath) {
    const target = text(localPath)
    if (target === '') return undefined
    return this.workspaces.find(workspace => samePath(workspace.localPath, target))
  }

  /** Local placeholder path for one workspace id. */
  localPathFor(id) {
    return path.join(this.dataDir, 'workspaces', id)
  }

  /** Create the local placeholder directory for a workspace and return its canonical path. */
  async ensureLocalPath(id) {
    const directory = this.localPathFor(id)
    await ensureDir(directory)
    try {
      return await fs.realpath(directory)
    } catch {
      return directory
    }
  }

  /** Register one new workspace. */
  async add(input) {
    const record = normalizeWorkspace(input)
    if (record === null) throw new RemoteWorkspaceError('invalid-workspace', 'Host and remote path are required.')
    if (this.workspaces.some(workspace =>
      workspace.host === record.host
      && workspace.port === record.port
      && workspace.username === record.username
      && workspace.remotePath === record.remotePath,
    )) {
      throw new RemoteWorkspaceError('workspace-exists', 'This remote directory is already registered.')
    }
    record.localPath = await this.ensureLocalPath(record.id)
    if (this.workspaces.some(workspace => samePath(workspace.localPath, record.localPath))) {
      throw new RemoteWorkspaceError('workspace-exists', 'This remote directory is already registered.')
    }
    record.title = textOr(record.title, displayTitle(record))
    record.updatedAt = nowIso()
    this.workspaces.push(record)
    await this.save()
    return record
  }

  /** Update a workspace record in place. */
  async update(id, patch) {
    const workspace = this.get(id)
    if (workspace === undefined) throw new RemoteWorkspaceError('workspace-not-found', 'Remote workspace not found.', { status: 404 })
    Object.assign(workspace, patch)
    workspace.updatedAt = nowIso()
    await this.save()
    return workspace
  }

  /** Remove a workspace registration without touching its remote or local data. */
  async remove(id) {
    const index = this.workspaces.findIndex(workspace => workspace.id === text(id))
    if (index < 0) return false
    this.workspaces.splice(index, 1)
    await this.save()
    return true
  }

  /** Read or create the plugin's local SSH key pair and return its paths. */
  async ensureKeyPair() {
    await ensureDir(this.keysDir)
    const privateKeyPath = path.join(this.keysDir, 'id_ed25519')
    const publicKeyPath = `${privateKeyPath}.pub`
    try {
      const publicKey = (await fs.readFile(publicKeyPath, 'utf8')).trim()
      const privateKey = await fs.readFile(privateKeyPath, 'utf8')
      if (publicKey !== '' && privateKey !== '') return { privateKeyPath, publicKeyPath, publicKey, created: false }
    } catch {
      // generate below
    }
    try {
      await execFileAsync('ssh-keygen', [
        '-q', '-t', 'ed25519', '-N', '', '-C', 'dsh-remote-dialog', '-f', privateKeyPath,
      ], { timeout: 20000, windowsHide: true })
    } catch (error) {
      throw new RemoteWorkspaceError(
        'ssh-keygen-failed',
        `Cannot generate an SSH key with ssh-keygen: ${messageOf(error)}`,
        { status: 500 },
      )
    }
    const publicKey = (await fs.readFile(publicKeyPath, 'utf8')).trim()
    await fs.chmod(privateKeyPath, 0o600).catch(() => {})
    return { privateKeyPath, publicKeyPath, publicKey, created: true }
  }
}

/** Compare two filesystem paths without trainling separators or case differences on Windows. */
export function samePath(left, right) {
  const normalize = value => {
    let result = path.resolve(String(value ?? ''))
    while (result.length > 3 && (result.endsWith('/') || result.endsWith('\\'))) result = result.slice(0, -1)
    return process.platform === 'win32' ? result.toLowerCase() : result
  }
  return normalize(left) === normalize(right)
}
