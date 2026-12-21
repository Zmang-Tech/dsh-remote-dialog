/** Browser-facing routes for remote workspace management and remote @ mentions. */

import path from 'node:path'
import {
  RemoteWorkspaceError, clampInt, errorResponse, isRecord, makeId, messageOf, okResponse, posixDirname,
  readJsonBody, resolveRemotePath, text,
} from './util.js'
import { ensureWorkspaceEntity } from './registry.js'
import { displayTitle, publicWorkspace } from './store.js'
import { projectOfWorkspacePath, repairSessionConflicts, scanSessionHealth } from './session-repair.js'
import {
  MENTION_EXCLUDED_DIRECTORIES, listingBlocked, mentionCandidate, mentionableEntry, planMentionQuery,
  rankMentionCandidates, visibleForSearch,
} from './mentions.js'

const API = '/api/remote-dialog'

/**
 * Public projection of one remote directory listing entry.
 *
 * The browser climbs the listing by the entry's absolute `path`; omitting it
 * made every directory row a dead click (the follow-up listing fell back to the
 * home directory instead of the picked child).
 * @param entry - one `ssh.list()` entry.
 * @returns the fields the browser renders and navigates with.
 */
export function directoryEntry(entry) {
  const mtime = Number(entry.mtime ?? 0)
  return {
    name: text(entry.name),
    path: text(entry.path),
    type: text(entry.type),
    size: Number(entry.size ?? 0),
    mtime: mtime === 0 ? null : new Date(mtime).toISOString(),
  }
}

/** Read one credentials payload from the browser. */
function credentialsFrom(payload) {
  const source = isRecord(payload) ? payload : {}
  const host = text(source.host)
  if (host === '') throw new RemoteWorkspaceError('missing-host', 'Remote host is required.', { status: 400 })
  const authType = text(source.authType) === 'privateKey' ? 'privateKey' : 'password'
  const credentials = {
    host,
    port: clampInt(source.port, 22, 1, 65535),
    username: text(source.username) || 'root',
    authType,
    privateKeyPath: text(source.privateKeyPath),
    passphrase: typeof source.passphrase === 'string' ? source.passphrase : '',
    password: typeof source.password === 'string' ? source.password : '',
    expectedFingerprint: text(source.expectedFingerprint),
  }
  if (authType === 'privateKey' && credentials.privateKeyPath === '') {
    throw new RemoteWorkspaceError('missing-private-key', 'A private key path is required.', { status: 400 })
  }
  if (authType === 'password' && credentials.password === '') {
    throw new RemoteWorkspaceError('missing-password', 'A password is required.', { status: 400 })
  }
  return credentials
}

/** Public connection projection for the browser. */
function publicConnection(credentials, facts) {
  return {
    host: credentials.host,
    port: credentials.port,
    username: credentials.username,
    authType: credentials.authType,
    home: facts.home,
    platform: facts.platform,
    arch: facts.arch,
    nodeVersion: facts.nodeVersion,
    fingerprint: facts.fingerprint,
    latencyMs: facts.latencyMs,
  }
}

/** Build a temporary workspace object for an unsaved connection. */
function temporaryWorkspace(credentials, fingerprint) {
  return {
    id: '__probe__',
    host: credentials.host,
    port: credentials.port,
    username: credentials.username,
    authType: 'privateKey',
    remotePath: '/',
    localPath: '/',
    title: 'probe',
    keyPath: credentials.privateKeyPath,
    hostFingerprint: fingerprint,
  }
}

/** Create the route handlers. */
export function createHandlers(deps) {
  const { ctx, store, ssh, mirror, logger, monitor } = deps
  /** @type {Map<string, { at: number, value: any }>} */
  const mentionCache = new Map()
  /** Raw readdir results keyed by workspace + directory (so drill typing stops re-listing). */
  const mentionListingCache = new Map()
  /** One workspace tree scan keyed by workspace id (so slashless typing stops re-running find). */
  const mentionTreeCache = new Map()
  /** Shared in-flight loads (two keystrokes must not launch two scans). */
  const mentionInflight = new Map()
  const clearMentionCaches = () => {
    mentionCache.clear()
    mentionListingCache.clear()
    mentionTreeCache.clear()
  }
  const loadMentionOnce = (key, load) => {
    const pending = mentionInflight.get(key)
    if (pending !== undefined) return pending
    const promise = load().finally(() => {
      if (mentionInflight.get(key) === promise) mentionInflight.delete(key)
    })
    mentionInflight.set(key, promise)
    return promise
  }

  const guarded = handler => async request => {
    try {
      return await handler(request)
    } catch (error) {
      if (!(error instanceof RemoteWorkspaceError)) logger?.warn?.(`[remote-dialog] route error: ${error?.stack ?? String(error)}`)
      return errorResponse(error)
    }
  }

  /** Resolve a workspace reference from an id. */
  const requireWorkspace = reference => {
    const workspace = store.resolve(reference)
    if (workspace === undefined) throw new RemoteWorkspaceError('workspace-not-found', 'Remote workspace not found.', { status: 404 })
    return workspace
  }

  /** Connect with credentials and execute one callback, then close the temporary pool entry. */
  async function withCredentials(credentials, fn) {
    const workspace = {
      id: makeId('probe'),
      host: credentials.host,
      port: credentials.port,
      username: credentials.username,
      authType: credentials.authType,
      remotePath: '/',
      localPath: '/',
      title: 'probe',
      keyPath: credentials.privateKeyPath,
      password: credentials.password,
      passphrase: credentials.passphrase,
      hostFingerprint: credentials.expectedFingerprint,
    }
    try {
      return await fn(workspace)
    } finally {
      ssh.disconnect(workspace.id)
    }
  }

  // Session artefact health lives in the DSH home one level above the
  // sessions root; a custom sessionsRoot simply disables the repair action.
  const sessionWorkspaceFile = typeof store.sessionsRoot === 'string' && store.sessionsRoot !== ''
    ? path.join(path.dirname(store.sessionsRoot), 'storages', 'workspace.json')
    : undefined
  const sessionQuarantineRoot = typeof store.dataDir === 'string' && store.dataDir !== ''
    ? path.join(store.dataDir, 'quarantine')
    : undefined

  /** GET /api/remote-dialog/state */
  const state = guarded(async () => {
    return okResponse({
      workspaces: store.list().map(workspace => publicWorkspace(workspace)),
      dataDir: store.dataDir,
      sessionsRoot: store.sessionsRoot,
      settings: store.settings,
    })
  })

  /** GET /api/remote-dialog/health - detect the duplicate sessions that break DSH's workspace service. */
  const health = guarded(async () => {
    const report = await scanSessionHealth({ sessionsRoot: store.sessionsRoot, workspaceFile: sessionWorkspaceFile })
    return okResponse(report)
  })

  /**
   * POST /api/remote-dialog/repair - quarantine duplicate session artefacts and
   * remove duplicate workspace claims. Files are moved to the plugin data
   * directory's quarantine folder and workspace.json is backed up first.
   */
  const repair = guarded(async () => {
    if (sessionQuarantineRoot === undefined) {
      throw new RemoteWorkspaceError('plugin-unavailable', 'Session repair needs the plugin data directory.', { status: 503 })
    }
    const preferredProjects = store.list()
      .slice()
      .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
      .map(item => projectOfWorkspacePath(item.localPath))
    const result = await repairSessionConflicts({
      sessionsRoot: store.sessionsRoot,
      workspaceFile: sessionWorkspaceFile,
      quarantineRoot: sessionQuarantineRoot,
      preferredProjects,
    })
    if (result.repaired) {
      logger?.warn?.(`[remote-dialog] session conflict repair: quarantined ${result.moved.length} duplicate(s), fixed ${result.claimsRepaired} workspace claim(s); restart DSH if the workspace services remain unavailable`)
    }
    return okResponse(result)
  })

  /** POST /api/remote-dialog/probe */
  const probe = guarded(async request => {
    const payload = await readJsonBody(request)
    const credentials = credentialsFrom(payload)
    const facts = await ssh.probe(credentials)
    return okResponse(publicConnection(credentials, facts))
  })

  /** POST /api/remote-dialog/list */
  const list = guarded(async request => {
    const payload = await readJsonBody(request)
    const workspaceId = text(payload.workspaceId)
    let target
    if (workspaceId !== '') {
      target = requireWorkspace(workspaceId)
      const path = resolveRemotePath(text(payload.path) || target.remotePath, target.remotePath)
      try {
        const entries = await ssh.list(target, path)
        return okResponse({
          path,
          root: target.remotePath,
          parent: path === '/' ? null : posixDirname(path),
          entries: entries.map(directoryEntry),
        })
      } catch (error) {
        if (error instanceof RemoteWorkspaceError && error.code === 'not-found') {
          throw new RemoteWorkspaceError('not-found', `Remote directory not found: ${path}`, { status: 404 })
        }
        throw error
      }
    }
    const credentials = credentialsFrom(payload)
    const facts = await withCredentials(credentials, async workspace => {
      // One pooled connection: read HOME on it, then list through the same
      // session. The previous flow opened a throwaway probe connection and
      // then a second connection for the listing on every browse click.
      const entry = await ssh.ensure(workspace)
      const homeResult = await ssh.exec(workspace, 'printf %s "$HOME"', { timeoutMs: 10000 })
      const home = homeResult.stdout.trim() || '/'
      const path = resolveRemotePath(text(payload.path) || home, home, home)
      const entries = await ssh.list({ ...workspace, hostFingerprint: entry.fingerprint || workspace.hostFingerprint }, path)
      return { path, home, entries, fingerprint: entry.fingerprint || workspace.hostFingerprint }
    })
    return okResponse({
      path: facts.path,
      root: facts.home,
      parent: facts.path === '/' ? null : posixDirname(facts.path),
      entries: facts.entries.map(directoryEntry),
    })
  })

  /** Verify that the generated key can authenticate after it is installed. */
  async function verifyKey(credentials, keyPair, fingerprint) {
    const probeCredentials = {
      host: credentials.host,
      port: credentials.port,
      username: credentials.username,
      authType: 'privateKey',
      privateKeyPath: keyPair.privateKeyPath,
      passphrase: '',
      password: '',
      expectedFingerprint: fingerprint,
    }
    return ssh.probe(probeCredentials)
  }

  /** POST /api/remote-dialog/add */
  const add = guarded(async request => {
    const payload = await readJsonBody(request)
    const credentials = credentialsFrom(payload)
    const remotePath = resolveRemotePath(text(payload.remotePath), '/', '/root')
    if (!remotePath.startsWith('/')) throw new RemoteWorkspaceError('invalid-path', 'Remote path must be absolute.', { status: 400 })

    // The same host/port/user/path is a saved connection, not a new one: fail
    // before spending SSH handshakes and point the operator at Edit connection.
    const duplicate = store.list().find(item =>
      item.host === credentials.host
      && item.port === credentials.port
      && item.username === credentials.username
      && item.remotePath === remotePath,
    )
    if (duplicate !== undefined) {
      throw new RemoteWorkspaceError(
        'workspace-exists',
        'This remote directory is already registered. Use Edit connection to update its credentials.',
        { status: 409, details: { workspaceId: duplicate.id } },
      )
    }

    // 1. Inspect the host and authorize the plugin key over one SSH connection.
    const keyPair = await store.ensureKeyPair()
    const facts = await ssh.probeAndInstallPublicKey(credentials, keyPair.publicKey)
    // 2. Prove the generated key can authenticate on its own.
    const verified = await verifyKey(credentials, keyPair, facts.fingerprint)

    // 3. Validate the remote directory and keep that connection for the
    //    registration/import work below (one handshake instead of two).
    const recordId = makeId('rw')
    const temporary = {
      id: recordId,
      host: credentials.host,
      port: credentials.port,
      username: credentials.username,
      authType: 'privateKey',
      remotePath,
      localPath: '/',
      title: 'add',
      keyPath: keyPair.privateKeyPath,
      hostFingerprint: facts.fingerprint,
    }
    let info
    try {
      info = await ssh.stat(temporary, remotePath)
    } catch (error) {
      ssh.disconnect(recordId)
      throw error
    }
    if (info.type !== 'directory') {
      ssh.disconnect(recordId)
      throw new RemoteWorkspaceError('not-a-directory', 'The remote path is not a directory.', { status: 400 })
    }

    // 4. Register the remote workspace and its placeholder. The record reuses
    //    the pooled connection opened for the directory validation.
    let record
    try {
      record = await store.add({
        id: recordId,
        host: credentials.host,
        port: credentials.port,
        username: credentials.username,
        authType: 'privateKey',
        remotePath,
        title: text(payload.title),
        keyPath: keyPair.privateKeyPath,
        hostFingerprint: facts.fingerprint,
      })
    } catch (error) {
      ssh.disconnect(recordId)
      throw error
    }

    let imported = 0
    let importError = ''
    try {
      // The placeholder is part of the durable registration; recreating it here
      // keeps an add succeeding even when DSH was closed over a cleanup.
      record.localPath = await store.ensureLocalPath(record.id)
      const entity = await ensureWorkspaceEntity(ctx, store, record)
      const result = await mirror.importWorkspace(record, entity)
      imported = result.imported
    } catch (error) {
      importError = messageOf(error)
      logger?.warn?.(`[remote-dialog] session import after add failed: ${importError}`)
    }

    return okResponse({
      workspace: record,
      connection: publicConnection(credentials, { ...facts, ...verified, fingerprint: facts.fingerprint }),
      localPath: record.localPath,
      imported,
      importError: importError || undefined,
    })
  })

  /**
   * POST /api/remote-dialog/update - point an existing remote workspace at a
   * new host/port/user/path without losing its sessions or registration.
   *
   * The workspace id (and so the placeholder cwd, its Sessions, and the DSH
   * workspace registration) stays stable. Everything is validated against the
   * new target before the durable record is touched.
   */
  const update = guarded(async request => {
    const payload = await readJsonBody(request)
    const workspace = requireWorkspace(text(payload.workspaceId))
    const credentials = credentialsFrom(payload)
    const remotePath = resolveRemotePath(text(payload.remotePath) || workspace.remotePath, workspace.remotePath, '/root')
    if (!remotePath.startsWith('/')) throw new RemoteWorkspaceError('invalid-path', 'Remote path must be absolute.', { status: 400 })
    if (store.list().some(item =>
      item.id !== workspace.id
      && item.host === credentials.host
      && item.port === credentials.port
      && item.username === credentials.username
      && item.remotePath === remotePath,
    )) {
      throw new RemoteWorkspaceError('workspace-exists', 'This remote directory is already registered.', { status: 409 })
    }

    // Stop the old reconnect window before touching the pool: it belongs to
    // the previous target and could race the new connection for the same id.
    monitor?.forget?.(workspace.id)
    ssh.disconnect(workspace.id)
    const previousAutoTitle = displayTitle(workspace)

    // 1. Validate the new target and authorize the plugin key over one SSH connection.
    const keyPair = await store.ensureKeyPair()
    const facts = await ssh.probeAndInstallPublicKey(credentials, keyPair.publicKey)
    const verified = await verifyKey(credentials, keyPair, facts.fingerprint)

    // 2. Prove the new directory exists before mutating the saved record. The
    //    connection opened for this stat is kept for the import below.
    const target = {
      id: workspace.id,
      host: credentials.host,
      port: credentials.port,
      username: credentials.username,
      authType: 'privateKey',
      remotePath,
      localPath: workspace.localPath,
      title: workspace.title,
      keyPath: keyPair.privateKeyPath,
      hostFingerprint: facts.fingerprint,
    }
    let info
    try {
      info = await ssh.stat(target, remotePath)
    } catch (error) {
      ssh.disconnect(workspace.id)
      throw error
    }
    if (info.type !== 'directory') {
      ssh.disconnect(workspace.id)
      throw new RemoteWorkspaceError('not-a-directory', 'The remote path is not a directory.', { status: 400 })
    }

    // 3. Switch the durable record in place. The workspace id (and therefore
    //    the placeholder cwd, its Sessions and the registry binding) is stable.
    const updated = await store.update(workspace.id, {
      host: credentials.host,
      port: credentials.port,
      username: credentials.username,
      authType: 'privateKey',
      remotePath,
      keyPath: keyPair.privateKeyPath,
      hostFingerprint: facts.fingerprint,
      lastConnectedAt: new Date().toISOString(),
      detached: false,
    })
    if (text(workspace.title) === '' || workspace.title === previousAutoTitle) {
      updated.title = displayTitle(updated)
      await store.update(updated.id, { title: updated.title })
    }
    // Running Agents in this workspace may still hold the old target. Interrupt
    // them once (kept inbox) and drop every cache tied to the old connection.
    monitor?.abortRunningSessions?.(workspace)
    monitor?.noteConnected?.(updated)
    mirror?.forgetWorkspace?.(workspace.id)
    clearMentionCaches()

    let imported = 0
    let importError = ''
    try {
      updated.localPath = await store.ensureLocalPath(updated.id)
      const entity = await ensureWorkspaceEntity(ctx, store, updated, logger)
      const result = await mirror.importWorkspace(updated, entity)
      imported = result.imported
    } catch (error) {
      importError = messageOf(error)
      logger?.warn?.(`[remote-dialog] session import after connection update failed: ${importError}`)
    }

    return okResponse({
      workspace: updated,
      connection: publicConnection(credentials, { ...facts, ...verified, fingerprint: facts.fingerprint }),
      imported,
      importError: importError || undefined,
    })
  })

  /** POST /api/remote-dialog/remove */
  const remove = guarded(async request => {
    const payload = await readJsonBody(request)
    const workspace = requireWorkspace(text(payload.workspaceId))
    // Interrupt first: once the record is gone the local-tool guard can no
    // longer identify the Session as remote, so a live Agent could fall back to
    // host tools on the placeholder directory.
    monitor?.abortRunningSessions?.(workspace)
    ssh.disconnect(workspace.id)
    monitor?.forget?.(workspace.id)
    mirror?.forgetWorkspace?.(workspace.id)
    clearMentionCaches()
    await store.remove(workspace.id)
    try {
      const registry = ctx.get('workspaceRegistry')
      const entity = registry === undefined ? undefined : await registry.resolveByPath(workspace.localPath)
      if (entity !== undefined) await registry.delete(entity.id)
    } catch (error) {
      logger?.warn?.(`[remote-dialog] workspace registration cleanup failed: ${messageOf(error)}`)
    }
    // Local session artifacts and the remote .dsh directory intentionally stay.
    return okResponse({ removed: true, workspaceId: workspace.id, localPath: workspace.localPath })
  })

  /**
   * POST /api/remote-dialog/activate - re-register a saved workspace and
   * reattach the local Sessions that DSH moved to the ungrouped bucket after a
   * DSH-side workspace deletion. Local-only and fast: it never waits for SSH.
   */
  const activate = guarded(async request => {
    const payload = await readJsonBody(request)
    const workspace = requireWorkspace(text(payload.workspaceId))
    workspace.localPath = await store.ensureLocalPath(workspace.id)
    const entity = await ensureWorkspaceEntity(ctx, store, workspace, logger)
    if (entity === undefined) {
      throw new RemoteWorkspaceError('plugin-unavailable', 'The DSH workspace service is not available yet. Try again in a moment.', { status: 503 })
    }
    if (workspace.detached === true) {
      await store.update(workspace.id, { detached: false })
      workspace.detached = false
    }
    return okResponse({ workspace: publicWorkspace(workspace), entityId: String(entity.id) })
  })

  /** POST /api/remote-dialog/refresh */
  const refresh = guarded(async request => {
    const payload = await readJsonBody(request)
    const workspace = requireWorkspace(text(payload.workspaceId))
    workspace.localPath = await store.ensureLocalPath(workspace.id)
    const entity = await ensureWorkspaceEntity(ctx, store, workspace, logger)
    if (workspace.detached === true) {
      await store.update(workspace.id, { detached: false })
      workspace.detached = false
    }
    const result = await mirror.importWorkspace(workspace, entity, { tolerant: false })
    return okResponse(result)
  })

  /** POST /api/remote-dialog/sync */
  const sync = guarded(async request => {
    const payload = await readJsonBody(request)
    const workspaceId = text(payload.workspaceId)
    if (workspaceId !== '') {
      const workspace = requireWorkspace(workspaceId)
      const sessions = ctx.get('sessions')?.list() ?? []
      const results = []
      for (const session of sessions) {
        if (store.findByLocalPath(session.header?.cwd)?.id !== workspace.id) continue
        results.push({ sessionId: session.id, ...(await mirror.syncSession(session.id, workspace, { force: true })) })
      }
      return okResponse({ results })
    }
    return okResponse({ results: await mirror.syncAll() })
  })

  /** GET /api/remote-dialog/mentions */
  const mentions = guarded(async request => {
    const url = new URL(request.url)
    const sessionId = text(url.searchParams.get('sessionId'))
    const query = text(url.searchParams.get('q'))
    if (sessionId === '') throw new RemoteWorkspaceError('missing-session', 'sessionId is required.', { status: 400 })
    const session = ctx.get('sessions')?.get(sessionId)
    if (session === undefined) return okResponse({ items: [], workspace: null })
    const workspace = store.findByLocalPath(session.header?.cwd)
    if (workspace === undefined) return okResponse({ items: [], workspace: null })
    const workspaceView = { id: workspace.id, root: workspace.remotePath }

    // A disconnected workspace cannot answer a scan promptly; do not hold the
    // request for a 20 s connect timeout while the user is typing `@`. The
    // conversation notice already offers Reconnect.
    if (monitor !== undefined && monitor.stateOf(workspace.id).status !== 'connected') {
      return okResponse({ items: [], workspace: workspaceView })
    }

    const cacheKey = `${workspace.id}:${query}`
    const cached = mentionCache.get(cacheKey)
    if (cached !== undefined && Date.now() - cached.at < 1500) {
      return okResponse({ items: cached.value, workspace: workspaceView, cached: true })
    }

    const plan = planMentionQuery(query, workspace.remotePath)
    let items = []
    if (plan.mode === 'list') {
      if (!listingBlocked(plan)) {
        // Cache the raw directory entries, not the fragment-specific rows:
        // every further keystroke in the same directory filters/ranks locally.
        const listKey = `${workspace.id}:list:${plan.directory}`
        let entries
        const cachedList = mentionListingCache.get(listKey)
        if (cachedList !== undefined && Date.now() - cachedList.at < 5000) {
          entries = cachedList.entries
        } else {
          entries = await loadMentionOnce(listKey, async () => {
            try {
              const value = await ssh.list(workspace, plan.directory)
              mentionListingCache.set(listKey, { at: Date.now(), entries: value })
              if (mentionListingCache.size > 64) mentionListingCache.clear()
              return value
            } catch (error) {
              if (error instanceof RemoteWorkspaceError && error.code === 'not-found') return []
              throw error
            }
          })
        }
        const listed = entries
          .filter(entry => mentionableEntry(entry, plan.fragment))
          .map(entry => mentionCandidate(plan.display, entry))
        items = rankMentionCandidates(listed, plan.fragment)
      }
    } else {
      // A slashless query ranks the workspace tree; the fragment after a slash
      // lists one directory instead (same split as the shipped local search).
      // Cache the tree scan for a few seconds so type-ahead does not run two
      // `find` processes on every keystroke.
      const treeKey = `${workspace.id}:tree`
      let rows
      const cachedTree = mentionTreeCache.get(treeKey)
      if (cachedTree !== undefined && Date.now() - cachedTree.at < 10000) {
        rows = cachedTree.rows
      } else {
        rows = await loadMentionOnce(treeKey, async () => {
          const prune = MENTION_EXCLUDED_DIRECTORIES.map(name => `-name '${name}'`).join(' -o ')
          const command = `find . -maxdepth 6 \\( ${prune} \\) -prune -o \\( -type d -print \\)`
          const filesCommand = `find . -maxdepth 6 \\( ${prune} \\) -prune -o \\( -type f -print \\)`
          const [directories, files] = await Promise.all([
            ssh.exec(workspace, command, { cwd: workspace.remotePath, timeoutMs: 20000, maxBytes: 2 * 1024 * 1024 }),
            ssh.exec(workspace, filesCommand, { cwd: workspace.remotePath, timeoutMs: 20000, maxBytes: 2 * 1024 * 1024 }),
          ])
          const pathOf = line => line.replace(/^\.\//u, '')
          const value = [
            ...directories.stdout.split(/\r?\n/u).map(pathOf).filter(Boolean).map(pathValue => ({ path: pathValue, kind: 'directory' })),
            ...files.stdout.split(/\r?\n/u).map(pathOf).filter(Boolean).map(pathValue => ({ path: pathValue, kind: 'file' })),
          ]
          mentionTreeCache.set(treeKey, { at: Date.now(), rows: value })
          if (mentionTreeCache.size > 16) mentionTreeCache.clear()
          return value
        })
      }
      items = rankMentionCandidates(rows.filter(row => visibleForSearch(row.path, plan.query)), plan.query)
    }

    mentionCache.set(cacheKey, { at: Date.now(), value: items })
    if (mentionCache.size > 200) mentionCache.clear()
    return okResponse({ items, workspace: workspaceView })
  })

  /** GET /api/remote-dialog/session - remote workspace attached to one Session. */
  const sessionInfo = guarded(async request => {
    const url = new URL(request.url)
    const sessionId = text(url.searchParams.get('sessionId'))
    if (sessionId === '') throw new RemoteWorkspaceError('missing-session', 'sessionId is required.', { status: 400 })
    const session = ctx.get('sessions')?.get(sessionId)
    if (session === undefined) return okResponse({ workspace: null })
    const workspace = store.findByLocalPath(session.header?.cwd)
    if (workspace === undefined) return okResponse({ workspace: null })
    return okResponse({
      workspace: {
        id: workspace.id,
        title: workspace.title,
        host: workspace.host,
        port: workspace.port,
        username: workspace.username,
        remotePath: workspace.remotePath,
      },
    })
  })

  /** Resolve one remote workspace by Session id. */
  function workspaceOfSession(sessionId) {
    if (sessionId === '') return undefined
    const session = ctx.get('sessions')?.get(sessionId)
    if (session === undefined) return undefined
    return store.findByLocalPath(session.header?.cwd)
  }

  /** Public projection of one workspace for connection notices. */
  function workspaceSummary(workspace) {
    return {
      id: workspace.id,
      title: workspace.title,
      host: workspace.host,
      port: workspace.port,
      username: workspace.username,
      remotePath: workspace.remotePath,
    }
  }

  /** GET /api/remote-dialog/connection - live SSH connection state for one Session. */
  const connection = guarded(async request => {
    const url = new URL(request.url)
    const sessionId = text(url.searchParams.get('sessionId'))
    if (sessionId === '') throw new RemoteWorkspaceError('missing-session', 'sessionId is required.', { status: 400 })
    const workspace = workspaceOfSession(sessionId)
    if (workspace === undefined) return okResponse({ workspace: null, connection: null })
    return okResponse({
      workspace: workspaceSummary(workspace),
      connection: monitor === undefined ? { status: 'connected' } : monitor.stateOf(workspace.id),
    })
  })

  /** POST /api/remote-dialog/reconnect - manual reconnect for one Session's workspace. */
  const reconnect = guarded(async request => {
    const payload = await readJsonBody(request)
    const sessionId = text(payload.sessionId)
    let workspace = workspaceOfSession(sessionId)
    if (workspace === undefined) {
      const workspaceId = text(payload.workspaceId)
      workspace = workspaceId === '' ? undefined : store.get(workspaceId)
    }
    if (workspace === undefined) throw new RemoteWorkspaceError('workspace-not-found', 'Remote workspace not found.', { status: 404 })
    if (monitor === undefined) throw new RemoteWorkspaceError('plugin-unavailable', 'The connection supervisor is unavailable.', { status: 503 })
    const state = await monitor.reconnect(workspace)
    return okResponse({ workspace: workspaceSummary(workspace), connection: state })
  })

  /** Register the exact routes. */
  function register() {
    const disposers = []
    const addRoute = route => {
      try {
        const registration = ctx.connection.fetch.register(route)
        disposers.push(typeof registration === 'function' ? registration : () => registration?.dispose?.())
      } catch (error) {
        logger?.warn?.(`[remote-dialog] cannot register ${route.path}: ${messageOf(error)}`)
      }
    }
    const get = (route, fetch) => ({ path: `${API}/${route}`, methods: ['GET', 'HEAD'], requestBody: 'buffered', fetch })
    const post = (route, fetch) => ({ path: `${API}/${route}`, methods: ['POST'], requestBody: 'buffered', fetch })
    addRoute(get('state', state))
    addRoute(get('health', health))
    addRoute(post('repair', repair))
    addRoute(post('probe', probe))
    addRoute(post('list', list))
    addRoute(post('add', add))
    addRoute(post('update', update))
    addRoute(post('activate', activate))
    addRoute(post('remove', remove))
    addRoute(post('refresh', refresh))
    addRoute(post('sync', sync))
    addRoute(get('mentions', mentions))
    addRoute(get('session', sessionInfo))
    addRoute(get('connection', connection))
    addRoute(post('reconnect', reconnect))
    return disposers
  }

  return { register, state, health, repair, probe, list, add, update, activate, remove, refresh, sync, mentions, sessionInfo, connection, reconnect }
}
