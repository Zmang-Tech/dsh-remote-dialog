/**
 * Reconcile a DSH-side Workspace deletion with the plugin's saved connections.
 *
 * The sidebar's own "Delete workspace" action removes the DSH Workspace
 * registration without calling this plugin. DSH intentionally keeps Session
 * logs and shows them under its ungrouped bucket ("未分组"). The saved SSH
 * connection must stay available so "Use" can re-register the placeholder and
 * reattach those Sessions, but startup must not silently recreate a Workspace
 * the user just removed. This watcher marks such records `detached` and drops
 * the old connection state.
 */

import { samePath } from './store.js'

/**
 * @param {{
 *   store: import('./store.js').RemoteWorkspaceStore,
 *   monitor?: any,
 *   ssh?: any,
 *   mirror?: any,
 *   logger?: Record<string, Function>,
 * }} options
 */
export function createWorkspaceDeletionTracker({ store, monitor, ssh, mirror, logger }) {
  /** DSH Workspace entity id -> canonical directory path. */
  const entityPaths = new Map()
  let tail = Promise.resolve()

  /** Remember the Workspace entities visible at plugin start (or after restore). */
  const remember = entities => {
    for (const entity of entities ?? []) {
      if (entity === null || entity === undefined) continue
      if (entity.id === undefined || entity.id === null) continue
      if (typeof entity.path !== 'string' || entity.path === '') continue
      entityPaths.set(String(entity.id), entity.path)
    }
  }

  /** Mark the saved record whose placeholder matches `path` as detached. */
  const markDetached = path => {
    tail = tail.then(async () => {
      try {
        const record = store.list().find(item => item.detached !== true && samePath(item.localPath, path))
        if (record === undefined || store.get(record.id) === undefined) return undefined
        try {
          monitor?.abortRunningSessions?.(record)
        } catch (error) {
          logger?.warn?.(`[remote-dialog] cannot interrupt sessions after DSH-side deletion: ${error?.message ?? error}`)
        }
        ssh?.disconnect?.(record.id)
        monitor?.forget?.(record.id)
        mirror?.forgetWorkspace?.(record.id)
        await store.update(record.id, { detached: true })
        logger?.warn?.(
          `[remote-dialog] DSH workspace for "${record.title || record.id}" was removed outside the plugin. `
          + `Saved connection ${record.id} is kept as detached; its sessions are under the ungrouped bucket and can be reattached with Use.`,
        )
        return record
      } catch (error) {
        logger?.warn?.(`[remote-dialog] cannot mark workspace detached after DSH-side deletion: ${error?.message ?? error}`)
        return undefined
      }
    })
    return tail
  }

  /**
   * Consume one `domain/changed` event. Only the workspace table is relevant:
   * a put refreshes the id -> path map, a delete detaches the matching record.
   * @returns a promise that settles after any detach work queued by this event.
   */
  const sync = change => {
    try {
      if (change?.domain !== 'workspace' || change?.table !== 'workspaces') return Promise.resolve(undefined)
      if (change.operation === 'put') {
        if (change.value !== null && typeof change.value === 'object' && typeof change.value.path === 'string') {
          entityPaths.set(String(change.key), change.value.path)
        }
        return Promise.resolve(undefined)
      }
      if (change.operation !== 'deleted') return Promise.resolve(undefined)
      const path = entityPaths.get(String(change.key))
      entityPaths.delete(String(change.key))
      if (path === undefined) return Promise.resolve(undefined)
      return markDetached(path)
    } catch (error) {
      logger?.warn?.(`[remote-dialog] cannot process workspace change: ${error?.message ?? error}`)
      return Promise.resolve(undefined)
    }
  }

  /** Wait until queued detach work settles (tests and teardown). */
  const whenIdle = () => tail

  return { remember, sync, whenIdle, entityPaths }
}
