/** Workspace registry bridging for remote workspaces. */

import fs from 'node:fs/promises'
import { ensureDir, messageOf, projectKey, text } from './util.js'
import { displayTitle, samePath } from './store.js'
import { scanSessionArtifacts } from './session-repair.js'

/**
 * Failures a Live Host can report while its profile is (re)composing and the
 * workspace services are not mounted yet. They are transient by nature, so
 * registration retries them instead of leaving the remote workspace
 * unregistered until the next restart.
 */
const TRANSIENT = /service-unavailable|not started|unavailable|no longer mounted|peer-disposed/i

/** Small delay between registration attempts. */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Whether one failed registration may succeed after the Host settles. */
export function isTransientWorkspaceError(error) {
  return TRANSIENT.test(messageOf(error))
}

/**
 * Ensure the local placeholder directory exists and return its canonical path.
 * A placeholder removed while DSH was closed used to make the Host registry
 * reject the stored path, so it is recreated before every registration.
 */
export async function ensurePlaceholderPath(store, record) {
  const directory = typeof store?.localPathFor === 'function'
    ? store.localPathFor(record.id)
    : text(record.localPath)
  if (directory === '') return ''
  try {
    await ensureDir(directory)
  } catch {
    // The registry call below reports an unusable path with its own error.
  }
  try {
    return await fs.realpath(directory)
  } catch {
    return directory
  }
}

/** Create one registration, retrying a transient registry failure. */
async function createEntity(registry, localPath, title) {
  const attempts = 4
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await registry.create(localPath, title)
    } catch (error) {
      lastError = error
      if (!isTransientWorkspaceError(error)) throw error
      await sleep(200 * (attempt + 1))
    }
  }
  throw lastError
}

/**
 * Attach local Sessions whose stored cwd points at this placeholder.
 *
 * DSH keeps session logs when a Workspace registration is deleted, but shows
 * them under the ungrouped bucket. Re-registering the placeholder (a saved
 * "Use", an edit, or startup recovery) should bring those Sessions back to
 * the Workspace without touching their logs.
 */
export async function attachLocalWorkspaceSessions(ctx, store, record, entity, logger) {
  if (entity === undefined || entity === null || typeof entity.attachSession !== 'function') return 0
  const sessionsRoot = typeof store?.sessionsRoot === 'string' ? store.sessionsRoot : ''
  if (sessionsRoot === '') return 0
  const localPath = text(record.localPath)
  if (localPath === '') return 0
  let project
  try {
    project = projectKey(localPath)
  } catch {
    return 0
  }
  const ids = new Set()
  try {
    for (const artifact of await scanSessionArtifacts(sessionsRoot)) {
      if (artifact.project === project) ids.add(artifact.sessionId)
    }
  } catch {
    // A missing sessions root simply means there is nothing to reattach.
  }
  try {
    for (const session of ctx.get('sessions')?.list?.() ?? []) {
      if (typeof session?.header?.cwd === 'string' && samePath(session.header.cwd, localPath)) ids.add(String(session.id))
    }
  } catch {
    // Live Session discovery is best effort.
  }
  if (ids.size === 0) return 0
  const claimed = new Set()
  try {
    const registry = ctx.get('workspaceRegistry')
    const entities = typeof registry?.list === 'function' ? registry.list() : []
    for (const other of entities) {
      if (other === entity || String(other.id) === String(entity.id)) continue
      for (const sessionId of other.sessionIds ?? []) claimed.add(String(sessionId))
    }
  } catch {
    // Claim inspection is advisory; attachSession still validates the cwd.
  }
  let attached = 0
  for (const sessionId of ids) {
    if (claimed.has(sessionId)) continue
    try {
      await entity.attachSession(sessionId)
      attached += 1
    } catch (error) {
      logger?.warn?.(`[remote-dialog] cannot reattach local session ${sessionId} to workspace ${record.id}: ${messageOf(error)}`)
    }
  }
  return attached
}

/** Ensure one remote workspace has a durable Workspace registration. */
export async function ensureWorkspaceEntity(ctx, store, record, logger) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return undefined
  const title = text(record.title) || displayTitle(record)
  const localPath = await ensurePlaceholderPath(store, record)
  if (localPath === '') return undefined
  if (localPath !== record.localPath) record.localPath = localPath
  let entity = await registry.resolveByPath(localPath)
  if (entity === undefined) {
    entity = await createEntity(registry, localPath, title)
  }
  if (entity.title !== title) {
    await entity.setTitle(title).catch(() => {})
  }
  await attachLocalWorkspaceSessions(ctx, store, record, entity, logger)
  return entity
}

/** Ensure every stored remote workspace is registered and return entities by id. */
export async function ensureAllWorkspaceEntities(ctx, store, logger) {
  const entities = new Map()
  for (const record of store.list()) {
    // A DSH-side delete marks the saved connection detached; startup must not
    // recreate the Workspace the user removed. "Use" in the saved list (or an
    // Edit/Refresh) explicitly reactivates it.
    if (record.detached === true) continue
    try {
      const entity = await ensureWorkspaceEntity(ctx, store, record, logger)
      if (entity !== undefined) entities.set(record.id, entity)
    } catch (error) {
      logger?.warn?.(`[remote-dialog] cannot register workspace ${record.id}: ${messageOf(error)}`)
    }
  }
  return entities
}

/** Find the remote workspace attached to a Session id through its stored cwd. */
export function workspaceForSession(ctx, store, sessionId) {
  const session = ctx.get('sessions')?.get(sessionId)
  if (session === undefined) return undefined
  const cwd = session.header?.cwd
  if (typeof cwd !== 'string') return undefined
  return store.findByLocalPath(cwd)
}
