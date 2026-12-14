/** Workspace registry bridging for remote workspaces. */

import { messageOf, text } from './util.js'
import { displayTitle } from './store.js'

/** Ensure one remote workspace has a durable Workspace registration. */
export async function ensureWorkspaceEntity(ctx, record) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return undefined
  const title = text(record.title) || displayTitle(record)
  let entity = await registry.resolveByPath(record.localPath)
  if (entity === undefined) {
    entity = await registry.create(record.localPath, title)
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
      const entity = await ensureWorkspaceEntity(ctx, record)
      if (entity !== undefined) entities.set(record.id, entity)
    } catch (error) {
      logger?.warn?.(`[remote-workspace] cannot register workspace ${record.id}: ${messageOf(error)}`)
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
