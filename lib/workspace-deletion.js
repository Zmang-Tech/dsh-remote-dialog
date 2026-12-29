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
 *
 * DSH 0.4 (workspace domain version 3) stores a Workspace as a title, session
 * account and `defaultEnvironmentId`; its directories live in the owned
 * `environments` record's `resources` list (the first is the main directory,
 * later entries are extra folders). The registry writes the environment record
 * before the workspace record on create, and removes the workspace record
 * before the environment on delete, so both tables and both orders are tracked
 * here. A legacy v2 payload (`path` on the workspace record) still resolves.
 */

import { samePath } from './store.js'

/** Non-empty string key from an id, or undefined. */
function keyOf(value) {
  if (value === undefined || value === null) return undefined
  const key = String(value)
  return key === '' ? undefined : key
}

/** Non-empty directory paths from a v3 environment `resources` list. */
function resourcePaths(resources) {
  if (!Array.isArray(resources)) return []
  const paths = []
  for (const resource of resources) {
    if (resource === null || typeof resource !== 'object') continue
    if (typeof resource.path !== 'string' || resource.path === '') continue
    paths.push(resource.path)
  }
  return paths
}

/** Read the workspace registry's environment store, tolerating an absent or unstarted registry. */
function environmentsOf(ctx) {
  try {
    return ctx?.get?.('workspaceRegistry')?.environments
  } catch {
    return undefined
  }
}

/** Every resource path of one saved environment, as the registry exposes it (v3). */
function registryEnvironmentPaths(ctx, environmentId) {
  if (environmentId === undefined) return []
  const environments = environmentsOf(ctx)
  if (environments === undefined || environments === null) return []
  try {
    return resourcePaths(environments.get?.(environmentId)?.resources)
  } catch {
    return []
  }
}

/** Main directory of one saved environment when only `mainDirectory` is available. */
function registryMainDirectory(ctx, environmentId) {
  if (environmentId === undefined) return undefined
  const environments = environmentsOf(ctx)
  if (environments === undefined || environments === null) return undefined
  try {
    const directory = environments.mainDirectory?.(environmentId)
    return typeof directory === 'string' && directory !== '' ? directory : undefined
  } catch {
    return undefined
  }
}

/**
 * @param {{
 *   ctx?: any,
 *   store: import('./store.js').RemoteWorkspaceStore,
 *   monitor?: any,
 *   ssh?: any,
 *   mirror?: any,
 *   logger?: Record<string, Function>,
 * }} options
 */
export function createWorkspaceDeletionTracker({ ctx, store, monitor, ssh, mirror, logger }) {
  /** DSH Workspace entity id -> its main directory path (first resource). */
  const entityPaths = new Map()
  /** DSH Workspace entity id -> default environment id. */
  const workspaceEnvironments = new Map()
  /** DSH environment id -> every directory path of its resources. */
  const environmentResources = new Map()

  let tail = Promise.resolve()

  /** Remember the Workspace entities visible at plugin start (or after restore). */
  const remember = entities => {
    for (const entity of entities ?? []) {
      if (entity === null || entity === undefined) continue
      const workspaceId = keyOf(entity.id)
      if (workspaceId === undefined) continue
      const environmentId = keyOf(entity.defaultEnvironmentId)
      let paths = registryEnvironmentPaths(ctx, environmentId)
      if (paths.length === 0 && environmentId !== undefined) paths = environmentResources.get(environmentId) ?? []
      // Version 2 entities carried their directory; version 3 entities only name an environment.
      if (paths.length === 0 && typeof entity.path === 'string' && entity.path !== '') paths = [entity.path]
      if (paths.length === 0) {
        const main = registryMainDirectory(ctx, environmentId)
        if (main !== undefined) paths = [main]
      }
      if (environmentId !== undefined) {
        workspaceEnvironments.set(workspaceId, environmentId)
        if (paths.length > 0) environmentResources.set(environmentId, [...paths])
      } else {
        workspaceEnvironments.delete(workspaceId)
      }
      if (paths.length > 0) entityPaths.set(workspaceId, paths[0])
    }
  }

  /** Mark every saved record whose placeholder matches any candidate path as detached. */
  const markDetached = paths => {
    const candidates = (Array.isArray(paths) ? paths : [paths])
      .filter(item => typeof item === 'string' && item !== '')
    tail = tail.then(async () => {
      try {
        if (candidates.length === 0) return undefined
        const records = store.list().filter(item => item.detached !== true
          && candidates.some(candidate => samePath(item.localPath, candidate)))
        let first
        for (const record of records) {
          if (store.get(record.id) === undefined) continue
          first ??= record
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
        }
        return first
      } catch (error) {
        logger?.warn?.(`[remote-dialog] cannot mark workspace detached after DSH-side deletion: ${error?.message ?? error}`)
        return undefined
      }
    })
    return tail
  }

  /** Keep the main directory of every tracked workspace that owns `environmentId` current. */
  const refreshEnvironment = (environmentId, paths) => {
    if (paths.length === 0) return
    for (const [workspaceId, trackedEnvironmentId] of workspaceEnvironments) {
      if (trackedEnvironmentId !== environmentId) continue
      entityPaths.set(workspaceId, paths[0])
    }
  }

  /**
   * Consume one `domain/changed` event. Only the workspace domain's
   * `workspaces` and `environments` tables are relevant; unrelated domains,
   * tables and unknown keys are ignored.
   * @returns a promise that settles after any detach work queued by this event.
   */
  const sync = change => {
    try {
      if (change?.domain !== 'workspace') return Promise.resolve(undefined)
      const table = change.table
      if (table !== 'workspaces' && table !== 'environments') return Promise.resolve(undefined)
      const key = keyOf(change.key)
      if (key === undefined) return Promise.resolve(undefined)

      if (table === 'environments') {
        if (change.operation === 'put') {
          const value = change.value
          if (value !== null && typeof value === 'object' && Array.isArray(value.resources)) {
            const paths = resourcePaths(value.resources)
            if (paths.length > 0) {
              environmentResources.set(key, paths)
              refreshEnvironment(key, paths)
            } else {
              environmentResources.delete(key)
            }
          }
          return Promise.resolve(undefined)
        }
        if (change.operation !== 'deleted') return Promise.resolve(undefined)
        const paths = environmentResources.get(key) ?? []
        environmentResources.delete(key)
        let result = Promise.resolve(undefined)
        for (const [workspaceId, environmentId] of [...workspaceEnvironments]) {
          if (environmentId !== key) continue
          workspaceEnvironments.delete(workspaceId)
          const mainPath = entityPaths.get(workspaceId)
          entityPaths.delete(workspaceId)
          const candidates = paths.length > 0 ? paths : (mainPath === undefined ? [] : [mainPath])
          if (candidates.length > 0) result = markDetached(candidates)
        }
        return result
      }

      // table === 'workspaces'
      if (change.operation === 'put') {
        const value = change.value !== null && typeof change.value === 'object' && !Array.isArray(change.value)
          ? change.value
          : undefined
        if (value === undefined) return Promise.resolve(undefined)
        const environmentId = keyOf(value.defaultEnvironmentId)
        if (environmentId !== undefined) {
          workspaceEnvironments.set(key, environmentId)
          let paths = environmentResources.get(environmentId) ?? []
          if (paths.length === 0) {
            paths = registryEnvironmentPaths(ctx, environmentId)
            if (paths.length > 0) environmentResources.set(environmentId, paths)
          }
          if (paths.length === 0 && typeof value.path === 'string' && value.path !== '') paths = [value.path]
          if (paths.length === 0) {
            const main = registryMainDirectory(ctx, environmentId)
            if (main !== undefined) paths = [main]
          }
          if (paths.length > 0) entityPaths.set(key, paths[0])
          return Promise.resolve(undefined)
        }
        // Legacy version 2 record: the workspace itself carried its directory.
        workspaceEnvironments.delete(key)
        if (typeof value.path === 'string' && value.path !== '') {
          entityPaths.set(key, value.path)
        }
        return Promise.resolve(undefined)
      }
      if (change.operation !== 'deleted') return Promise.resolve(undefined)

      const environmentId = workspaceEnvironments.get(key)
      workspaceEnvironments.delete(key)
      const mainPath = entityPaths.get(key)
      entityPaths.delete(key)
      let candidates = environmentId === undefined ? [] : [...(environmentResources.get(environmentId) ?? [])]
      // The registry removes the workspace record before its environment, so at
      // this point the environment still resolves through the registry when the
      // tracker never saw its create event (for example after a plugin reload).
      if (environmentId !== undefined) {
        for (const candidate of registryEnvironmentPaths(ctx, environmentId)) {
          if (!candidates.includes(candidate)) candidates.push(candidate)
        }
      }
      if (candidates.length === 0 && mainPath !== undefined) candidates = [mainPath]
      if (candidates.length === 0 && environmentId !== undefined) {
        const main = registryMainDirectory(ctx, environmentId)
        if (main !== undefined) candidates = [main]
      }
      if (candidates.length === 0) return Promise.resolve(undefined)
      return markDetached(candidates)
    } catch (error) {
      logger?.warn?.(`[remote-dialog] cannot process workspace change: ${error?.message ?? error}`)
      return Promise.resolve(undefined)
    }
  }

  /** Wait until queued detach work settles (tests and teardown). */
  const whenIdle = () => tail

  return { remember, sync, whenIdle, entityPaths }
}
