/** Browser-facing routes for remote workspace management and remote @ mentions. */

import {
  RemoteWorkspaceError, clampInt, errorResponse, isRecord, messageOf, okResponse, posixBasename, posixDirname,
  readJsonBody, resolveRemotePath, text,
} from './util.js'
import { ensureWorkspaceEntity } from './registry.js'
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
      id: `__probe_${credentials.host}_${credentials.port}_${credentials.username}`.replace(/[^A-Za-z0-9_-]/gu, '_'),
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

  /** GET /api/remote-dialog/state */
  const state = guarded(async () => {
    return okResponse({
      workspaces: store.list().map(workspace => ({
        ...workspace,
        title: workspace.title,
        localPath: workspace.localPath,
      })),
      dataDir: store.dataDir,
      sessionsRoot: store.sessionsRoot,
      settings: store.settings,
    })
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
      const remoteFacts = await ssh.probe(credentials)
      const path = resolveRemotePath(text(payload.path) || remoteFacts.home, remoteFacts.home, remoteFacts.home)
      const entries = await ssh.list({ ...workspace, hostFingerprint: remoteFacts.fingerprint }, path)
      return { path, home: remoteFacts.home, entries, fingerprint: remoteFacts.fingerprint, facts: remoteFacts }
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

    // 1. Validate the connection and remember its host-key fingerprint.
    const facts = await ssh.probe(credentials)

    // 2. Generate (or reuse) the plugin key and authorize it on the remote host.
    const keyPair = await store.ensureKeyPair()
    await ssh.installPublicKey(credentials, keyPair.publicKey)
    const verified = await verifyKey(credentials, keyPair, facts.fingerprint)

    // 3. Validate the remote directory.
    const temporary = {
      id: `__add_${Date.now()}`,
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
    } finally {
      ssh.disconnect(temporary.id)
    }
    if (info.type !== 'directory') throw new RemoteWorkspaceError('not-a-directory', 'The remote path is not a directory.', { status: 400 })

    // 4. Register the remote workspace and its placeholder.
    const created = await store.add({
      host: credentials.host,
      port: credentials.port,
      username: credentials.username,
      authType: 'privateKey',
      remotePath,
      title: text(payload.title),
      keyPath: keyPair.privateKeyPath,
      hostFingerprint: facts.fingerprint,
    }).catch(error => {
      throw error
    })
    const record = created
    record.title = record.title || `${posixBasename(record.remotePath)} · ${record.username}@${record.host}`
    await store.update(record.id, { title: record.title, hostFingerprint: facts.fingerprint })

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

  /** POST /api/remote-dialog/remove */
  const remove = guarded(async request => {
    const payload = await readJsonBody(request)
    const workspace = requireWorkspace(text(payload.workspaceId))
    ssh.disconnect(workspace.id)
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

  /** POST /api/remote-dialog/refresh */
  const refresh = guarded(async request => {
    const payload = await readJsonBody(request)
    const workspace = requireWorkspace(text(payload.workspaceId))
    workspace.localPath = await store.ensureLocalPath(workspace.id)
    const entity = await ensureWorkspaceEntity(ctx, store, workspace)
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

    const cacheKey = `${workspace.id}:${query}`
    const cached = mentionCache.get(cacheKey)
    if (cached !== undefined && Date.now() - cached.at < 1500) {
      return okResponse({ items: cached.value, workspace: workspaceView, cached: true })
    }

    const plan = planMentionQuery(query, workspace.remotePath)
    let items = []
    if (plan.mode === 'list') {
      if (!listingBlocked(plan)) {
        try {
          const entries = await ssh.list(workspace, plan.directory)
          const listed = entries
            .filter(entry => mentionableEntry(entry, plan.fragment))
            .map(entry => mentionCandidate(plan.display, entry))
          items = rankMentionCandidates(listed, plan.fragment)
        } catch (error) {
          if (!(error instanceof RemoteWorkspaceError && error.code === 'not-found')) throw error
        }
      }
    } else {
      // A slashless query ranks the workspace tree; the fragment after a slash
      // lists one directory instead (same split as the shipped local search).
      const prune = MENTION_EXCLUDED_DIRECTORIES.map(name => `-name '${name}'`).join(' -o ')
      const command = `find . -maxdepth 6 \\( ${prune} \\) -prune -o \\( -type d -print \\)`
      const filesCommand = `find . -maxdepth 6 \\( ${prune} \\) -prune -o \\( -type f -print \\)`
      const [directories, files] = await Promise.all([
        ssh.exec(workspace, command, { cwd: workspace.remotePath, timeoutMs: 20000, maxBytes: 2 * 1024 * 1024 }),
        ssh.exec(workspace, filesCommand, { cwd: workspace.remotePath, timeoutMs: 20000, maxBytes: 2 * 1024 * 1024 }),
      ])
      const pathOf = line => line.replace(/^\.\//u, '')
      const rows = [
        ...directories.stdout.split(/\r?\n/u).map(pathOf).filter(Boolean).map(pathValue => ({ path: pathValue, kind: 'directory' })),
        ...files.stdout.split(/\r?\n/u).map(pathOf).filter(Boolean).map(pathValue => ({ path: pathValue, kind: 'file' })),
      ]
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
    addRoute(post('probe', probe))
    addRoute(post('list', list))
    addRoute(post('add', add))
    addRoute(post('remove', remove))
    addRoute(post('refresh', refresh))
    addRoute(post('sync', sync))
    addRoute(get('mentions', mentions))
    addRoute(get('session', sessionInfo))
    addRoute(get('connection', connection))
    addRoute(post('reconnect', reconnect))
    return disposers
  }

  return { register, state, probe, list, add, remove, refresh, sync, mentions, sessionInfo, connection, reconnect }
}
