/** Host half of dsh-remote-dialog. */

import path from 'node:path'
import { RemoteWorkspaceError, messageOf } from './lib/util.js'
import {
  RemoteWorkspaceStore, displayTitle, resolveDataDir, resolveSessionsRoot,
} from './lib/store.js'
import { SshPool, waitForSshRuntime } from './lib/ssh.js'
import { ConnectionSupervisor } from './lib/connection-supervisor.js'
import { SessionMirror } from './lib/remote-sessions.js'
import { createHandlers } from './lib/routes.js'
import { createRemoteWorkspaceTool } from './lib/tools.js'
import { ensureAllWorkspaceEntities, findRemoteWorkspaceForSession, workspaceForSession } from './lib/registry.js'
import { projectOfWorkspacePath, repairSessionConflicts, scanSessionHealth } from './lib/session-repair.js'
import { createWorkspaceDeletionTracker } from './lib/workspace-deletion.js'

/** Plugin row name. */
export const name = 'remote-dialog'

/** This Host half needs the browser Fetch transport and the tool registry. */
export const inject = ['connection']

/** Local tools that operate on the DSH host and are therefore unavailable in a remote Session. */
const LOCAL_ONLY_TOOLS = new Set([
  'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh',
  'read_image', 'str_replace_editor', 'document_render', 'document_convert', 'document_recalculate',
])

/** Whether a tool always runs on the DSH host rather than the remote machine. */
function isLocalOnlyTool(name) {
  return typeof name === 'string' && (LOCAL_ONLY_TOOLS.has(name) || name.startsWith('terminal_'))
}

/** Build the per-session remote workspace instructions. */
function instructionsFor(record) {
  return [
    '# Remote workspace',
    '',
    `This Session is attached to a remote workspace on **${record.username}@${record.host}:${record.port}**.`,
    `- Remote working directory: \`${record.remotePath}\``,
    `- Workspace title: ${record.title || displayTitle(record)}`,
    `- The harness working directory shown above is a local placeholder (\`${record.localPath}\`) used only for grouping and session storage. Do not read, write, or run commands there.`,
    '',
    'Use the `remote_workspace` tool for all project work: `exec` for shell commands (build, test, git, package managers), `read`/`write`/`edit` for files, `list`/`glob`/`grep` for discovery, and `sync` to mirror the current conversation to the remote `.dsh` folder. Relative paths resolve against the remote working directory.',
    '',
    'The standard `read`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `read_image`, `bash`, `pwsh`, local editor, terminal, and document tools are disabled in this Session because they run on the DSH host, not on the remote machine.',
    '',
    `Conversation logs are mirrored to \`${record.remotePath.replace(/\/+$/u, '')}/.dsh/sessions\` in addition to the local session store.`,
  ].join('\n')
}

/** Build a logger facade from the Cordis logger. */
function makeLogger(ctx) {
  const bind = level => {
    const logger = ctx.logger
    return typeof logger?.[level] === 'function' ? logger[level].bind(logger) : () => {}
  }
  return {
    info: bind('info'),
    warn: bind('warn'),
    error: bind('error'),
    debug: bind('debug'),
  }
}

/** Register the Host half. */
export async function apply(ctx) {
  const logger = makeLogger(ctx)
  const dataDir = resolveDataDir(ctx)
  const sessionsRoot = resolveSessionsRoot({}, ctx)
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, logger })
  await store.load()
  logger.info(`[remote-dialog] data directory: ${dataDir}`)
  logger.info(`[remote-dialog] ${store.list().length} remote workspace(s)`)

  // A plugin hot reload can leave the host process with a dangling ssh2 module
  // binding. Checking here fails activation with a clear, actionable message
  // instead of letting every remote action fail later as `SSH operation failed`.
  // An in-place install may recompose while the package manager is still swapping
  // node_modules, so retry briefly before declaring the binding unusable.
  const sshRuntime = await waitForSshRuntime()
  if (!sshRuntime.ok) {
    logger.error(`[remote-dialog] ${sshRuntime.message}${sshRuntime.stack === undefined ? '' : `\n${sshRuntime.stack}`}`)
    throw new RemoteWorkspaceError('ssh-module-invalid', sshRuntime.message, { status: 503 })
  }
  logger.debug('[remote-dialog] ssh2 client ready')

  const ssh = new SshPool({ store, logger })
  const monitor = new ConnectionSupervisor({ ctx, store, ssh, logger })
  ssh.setLifecycle({
    onConnectionLost: (workspace, error) => monitor.connectionLost(workspace, error),
    onConnected: workspace => monitor.noteConnected(workspace),
  })
  const mirror = new SessionMirror({ ctx, store, ssh, logger, sessionsRoot })
  const handlers = createHandlers({ ctx, store, ssh, mirror, logger, monitor })

  // DSH's own sidebar "Delete workspace" removes the Workspace registration
  // without calling this plugin. Track the Workspace entity id -> path so the
  // matching saved connection becomes `detached` (keeping its sessions under
  // DSH's ungrouped bucket) instead of being recreated at the next startup.
  const deletionTracker = createWorkspaceDeletionTracker({ ctx, store, monitor, ssh, mirror, logger })
  ctx.inject(['workspaceRegistry'], child => {
    try {
      deletionTracker.remember(child.workspaceRegistry.list())
    } catch {
      // The listener and the restore snapshot will seed the map shortly.
    }
  })
  ctx.on('domain/changed', change => {
    void deletionTracker.sync(change)
  })

  // Browser routes belong to this plugin's effect lifetime.
  ctx.effect(() => {
    const disposers = handlers.register()
    return () => {
      for (const dispose of disposers) {
        try {
          const result = dispose()
          if (result && typeof result.then === 'function') result.catch(() => {})
        } catch {
          // ignore
        }
      }
    }
  }, 'remote-dialog: routes')

  // The agent tool is global; it refuses to run outside a remote Session.
  ctx.inject(['tools'], child => {
    const dispose = child.tools.register(createRemoteWorkspaceTool({ ctx, store, ssh, mirror, logger }))
    child.effect(() => dispose, 'remote-dialog: agent tool')
  })

  // Add remote instructions only for Sessions attached to a remote workspace.
  ctx.inject(['systemPrompt'], child => {
    const dispose = child.systemPrompt.section({
      name: 'remote-dialog:instructions',
      order: child.systemPrompt.getSectionOrder('FILE_REFERENCE') + 1,
      text: assembly => {
        const session = assembly.session
        if (session === undefined) return ''
        const record = findRemoteWorkspaceForSession(ctx, store, session)
        return record === undefined ? '' : instructionsFor(record)
      },
    })
    child.effect(() => dispose, 'remote-dialog: prompt section')
  })

  // Deny local file/shell tools in a remote Session with a corrective message.
  ctx.inject(['tools'], child => {
    const dispose = child.tools.guard(execution => {
      if (execution.agent === undefined) return undefined
      if (!isLocalOnlyTool(execution.name)) return undefined
      const record = workspaceForSession(ctx, store, execution.agent.id)
      if (record === undefined) return undefined
      return {
        reason:
          `The "${execution.name}" tool runs on the DSH host, but this Session is attached to the remote workspace `
          + `"${record.title || displayTitle(record)}" (${record.username}@${record.host}). Use the \`remote_workspace\` tool instead: `
          + 'action=exec for commands, action=read/write/edit for files, action=list/glob/grep for discovery.',
        info: { name: 'RemoteWorkspaceLocalToolDisabledError', code: 'REMOTE_WORKSPACE_LOCAL_TOOL_DISABLED' },
      }
    })
    child.effect(() => dispose, 'remote-dialog: local tool guard')
  })

  // Mirror a Session to the remote workspace shortly after each completed turn.
  // Background syncs are best-effort and never start while the connection is
  // known to be down; an explicit user action is what reconnects.
  const syncTimers = new Map()
  const scheduleSync = (sessionId, record, delayMs = 1200) => {
    const key = String(sessionId)
    const previous = syncTimers.get(key)
    if (previous !== undefined) clearTimeout(previous)
    const timer = setTimeout(() => {
      syncTimers.delete(key)
      // A timer queued before remove() still holds the old record object.
      if (store.get(record.id) === undefined) return
      if (record.detached === true) return
      if (monitor.stateOf(record.id).status !== 'connected') return
      void mirror.syncSession(sessionId, record, { force: true }).catch(error => {
        logger.warn?.(`[remote-dialog] background session sync failed: ${messageOf(error)}`)
      })
    }, delayMs)
    timer.unref?.()
    syncTimers.set(key, timer)
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    try {
      const record = findRemoteWorkspaceForSession(ctx, store, session)
      if (record === undefined) return
      scheduleSync(session.id, record)
    } catch (error) {
      logger.warn?.(`[remote-dialog] cannot schedule session sync: ${messageOf(error)}`)
    }
  })

  // Mirroring is best-effort, while `session/flush` is DSH's awaited durability
  // barrier. Returning a promise that waits for SSH (up to the 20 s connect
  // timeout on a dead host) stalled the checkpoint pipeline and the UI after a
  // dropped connection. Queue a background snapshot and release the barrier
  // immediately instead.
  ctx.on('session/flush', session => {
    try {
      const record = findRemoteWorkspaceForSession(ctx, store, session)
      if (record !== undefined) scheduleSync(session.id, record, 0)
    } catch (error) {
      logger.warn?.(`[remote-dialog] cannot schedule flush sync: ${messageOf(error)}`)
    }
  })

  ctx.effect(() => () => {
    for (const timer of syncTimers.values()) clearTimeout(timer)
    syncTimers.clear()
    monitor.dispose()
    ssh.dispose()
    logger.info('[remote-dialog] host stopped; SSH transport disposed')
  }, 'remote-dialog: transport disposal')

  // Restore workspace registrations and mirrored conversations after this
  // plugin's activation instead of blocking it.
  //
  // The restore talks to remote SSH hosts, so awaiting it here would keep the
  // Loader's composition pending: at boot it delays the app's ready signal,
  // and after a live plugin installation it delays the profile
  // reconciliation. While that reconciliation is in flight the workspace
  // services are briefly unmounted, and a directory pick adopted during that
  // window fails with `gateway/service-unavailable: ... "workspaceController"
  // is unavailable`. Deferring the restore keeps activation and reconciliation
  // independent from network latency.
  let restoreStarted = false
  const restore = () => {
    if (restoreStarted) return
    restoreStarted = true
    ctx.inject(['workspaceRegistry'], () => {
      void (async () => {
        try {
          const entities = await ensureAllWorkspaceEntities(ctx, store, logger)
          deletionTracker.remember([...entities.values()])
          if (entities.size > 0) {
            const results = await mirror.importAll(entities)
            const imported = results.reduce((sum, item) => sum + (item.imported ?? 0), 0)
            if (imported > 0) logger.info(`[remote-dialog] restored ${imported} remote conversation(s)`)
            for (const result of results) {
              if (result.error !== undefined) logger.warn?.(`[remote-dialog] restore for ${result.workspaceId}: ${result.error}`)
            }
          }
        } catch (error) {
          logger.warn?.(`[remote-dialog] startup restore failed: ${messageOf(error)}`)
        }
      })()
    })
  }
  /**
   * Quarantine duplicate local session artefacts before the workspace restore.
   *
   * A remove + re-add at a changed endpoint used to import the same remote
   * session id under a second placeholder path. DSH's JSONL listing then throws
   * on the duplicate id, WorkspaceRegistry stays failed and every workspace
   * create (local or remote) answers `gateway/service-unavailable`. Moving the
   * extra copy to the plugin's quarantine directory makes the next registry
   * start healthy again; nothing is deleted. Runs before and independently of
   * the workspaceRegistry-dependent restore, because a poisoned registry never
   * reaches that injection callback.
   */
  const repairDuplicateSessions = async () => {
    try {
      const workspaceFile = path.join(path.dirname(sessionsRoot), 'storages', 'workspace.json')
      const health = await scanSessionHealth({ sessionsRoot, workspaceFile })
      if (health.healthy) return
      const preferredProjects = store.list()
        .slice()
        .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
        .map(item => projectOfWorkspacePath(item.localPath))
      const result = await repairSessionConflicts({
        sessionsRoot,
        workspaceFile,
        quarantineRoot: path.join(dataDir, 'quarantine'),
        preferredProjects,
      })
      if (result.repaired) {
        logger.warn?.(`[remote-dialog] quarantined ${result.moved.length} duplicate session artefact(s) and fixed ${result.claimsRepaired} workspace claim(s); restart DSH if the workspace services remain unavailable`)
      }
    } catch (error) {
      logger.warn?.(`[remote-dialog] session conflict repair failed: ${messageOf(error)}`)
    }
  }

  // One macrotask lets the current fiber settle first, so not even the first
  // restore step can hold up the composition that mounts this plugin. Session
  // repair runs before the restore and must not wait for workspaceRegistry:
  // a duplicate artefact is exactly what leaves that service unavailable.
  const restoreTimer = setImmediate(() => {
    void repairDuplicateSessions().then(() => { restore() })
  })
  restoreTimer.unref?.()
  ctx.effect(() => () => clearImmediate(restoreTimer), 'remote-dialog: startup restore')

  logger.info('[remote-dialog] host ready')
}
