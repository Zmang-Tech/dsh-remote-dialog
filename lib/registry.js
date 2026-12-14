/** Workspace registry bridging for remote workspaces. */

import fs from 'node:fs/promises'
import { ensureDir, messageOf, text } from './util.js'
import { displayTitle } from './store.js'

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

/** Ensure one remote workspace has a durable Workspace registration. */
export async function ensureWorkspaceEntity(ctx, store, record) {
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
  return entity
}

/** Ensure every stored remote workspace is registered and return entities by id. */
export async function ensureAllWorkspaceEntities(ctx, store, logger) {
  const entities = new Map()
  for (const record of store.list()) {
    try {
      const entity = await ensureWorkspaceEntity(ctx, store, record)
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
