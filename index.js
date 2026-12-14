/** Host half of dsh-remote-workspace. */

import { messageOf } from './lib/util.js'
import {
  RemoteWorkspaceStore, displayTitle, resolveDataDir, resolveSessionsRoot,
} from './lib/store.js'
import { SshPool } from './lib/ssh.js'
import { SessionMirror } from './lib/remote-sessions.js'
import { createHandlers } from './lib/routes.js'
import { createRemoteWorkspaceTool } from './lib/tools.js'
import { ensureAllWorkspaceEntities, workspaceForSession } from './lib/registry.js'

/** Plugin row name. */
export const name = 'remote-workspace'

/** This Host half needs the browser Fetch transport and the tool registry. */
export const inject = ['connection']

/** Local tools that operate on the DSH host and are therefore unavailable in a remote Session. */
const LOCAL_ONLY_TOOLS = new Set(['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh'])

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
    'The standard `read`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `bash`, and `pwsh` tools are disabled in this Session because they run on the DSH host, not on the remote machine.',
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
  const sessionsRoot = resolveSessionsRoot()
  const store = new RemoteWorkspaceStore({ dataDir, sessionsRoot, logger })
  await store.load()
  logger.info(`[remote-workspace] data directory: ${dataDir}`)
  logger.info(`[remote-workspace] ${store.list().length} remote workspace(s)`)

  const ssh = new SshPool({ store, logger })
  const mirror = new SessionMirror({ ctx, store, ssh, logger, sessionsRoot })
  const handlers = createHandlers({ ctx, store, ssh, mirror, logger })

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
  }, 'remote-workspace: routes')

  // The agent tool is global; it refuses to run outside a remote Session.
  ctx.inject(['tools'], child => {
    const dispose = child.tools.register(createRemoteWorkspaceTool({ ctx, store, ssh, mirror, logger }))
    child.effect(() => dispose, 'remote-workspace: agent tool')
  })

  // Add remote instructions only for Sessions attached to a remote workspace.
  ctx.inject(['systemPrompt'], child => {
    const dispose = child.systemPrompt.section({
      name: 'remote-workspace:instructions',
      order: child.systemPrompt.getSectionOrder('FILE_REFERENCE') + 1,
      text: assembly => {
        const session = assembly.session
        if (session === undefined) return ''
        const record = store.findByLocalPath(session.header?.cwd)
        return record === undefined ? '' : instructionsFor(record)
      },
    })
    child.effect(() => dispose, 'remote-workspace: prompt section')
  })

  // Deny local file/shell tools in a remote Session with a corrective message.
  ctx.inject(['tools'], child => {
    const dispose = child.tools.guard(execution => {
      if (execution.agent === undefined) return undefined
      if (!LOCAL_ONLY_TOOLS.has(execution.name)) return undefined
      const record = workspaceForSession(ctx, store, execution.agent.id)
      if (record === undefined) return undefined
      return {
        reason:
          `The "${execution.name}" tool runs on the DSH host, but this Session is attached to the remote workspace `
          + `"${record.title || displayTitle(record)}" (${record.username}@${record.host}). Use the \`remote_workspace\` tool instead: `
          + 'action=exec for commands, action=read/write/edit for files, action=list/glob/grep for discovery.',
        info: { code: 'REMOTE_WORKSPACE_LOCAL_TOOL_DISABLED' },
      }
    })
    child.effect(() => dispose, 'remote-workspace: local tool guard')
  })

  // Mirror a Session to the remote workspace shortly after each completed turn.
  const syncTimers = new Map()
  const scheduleSync = (sessionId, record, delayMs = 1200) => {
    const key = String(sessionId)
    const previous = syncTimers.get(key)
    if (previous !== undefined) clearTimeout(previous)
    const timer = setTimeout(() => {
      syncTimers.delete(key)
      void mirror.syncSession(sessionId, record, { force: true }).catch(error => {
        logger.warn?.(`[remote-workspace] background session sync failed: ${messageOf(error)}`)
      })
    }, delayMs)
    timer.unref?.()
    syncTimers.set(key, timer)
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    const record = store.findByLocalPath(session.header?.cwd)
    if (record === undefined) return
    scheduleSync(session.id, record)
  })

  ctx.on('session/flush', session => {
    const record = store.findByLocalPath(session.header?.cwd)
    if (record === undefined) return undefined
    return mirror.syncSession(session.id, record).catch(error => {
      logger.warn?.(`[remote-workspace] flush sync failed: ${messageOf(error)}`)
    })
  })

  ctx.effect(() => () => {
    for (const timer of syncTimers.values()) clearTimeout(timer)
    syncTimers.clear()
    ssh.dispose()
  }, 'remote-workspace: transport disposal')

  // Restore workspace registrations and mirrored conversations before the
  // browser connects so the session list already contains remote Sessions.
  // Workspace registry availability is asynchronous, so wait for its
  // activation instead of sampling it during this plugin's own apply.
  const startup = new Promise(resolve => {
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      resolve()
    }
    const timer = setTimeout(finish, 20000)
    timer.unref?.()
    ctx.inject(['workspaceRegistry'], () => {
      void (async () => {
        try {
          const entities = await ensureAllWorkspaceEntities(ctx, store, logger)
          if (entities.size > 0) {
            const results = await mirror.importAll(entities)
            const imported = results.reduce((sum, item) => sum + (item.imported ?? 0), 0)
            if (imported > 0) logger.info(`[remote-workspace] restored ${imported} remote conversation(s)`)
            for (const result of results) {
              if (result.error !== undefined) logger.warn?.(`[remote-workspace] restore for ${result.workspaceId}: ${result.error}`)
            }
          }
        } catch (error) {
          logger.warn?.(`[remote-workspace] startup restore failed: ${messageOf(error)}`)
        } finally {
          clearTimeout(timer)
          finish()
        }
      })()
    })
  })
  await startup

  logger.info('[remote-workspace] host ready')
}
