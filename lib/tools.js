/** The model-facing `remote_workspace` tool: file operations and commands on the remote machine. */

import {
  RemoteWorkspaceError, clampInt, humanSize, internalWorkspaceError, isProgrammingError, messageOf, resolveRemotePath,
  shellQuote, text,
} from './util.js'
import { findRemoteWorkspaceForSession } from './registry.js'

const ACTIONS = [
  'status', 'exec', 'list', 'read', 'write', 'edit', 'mkdir', 'remove', 'move', 'stat', 'glob', 'grep', 'sync',
]

const MAX_READ_BYTES = 1024 * 1024
const MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_LIST_ENTRIES = 500

/** Resolve the remote workspace attached to a tool execution's Session. */
function workspaceForExecution(ctx, store, exec) {
  const sessionId = exec?.agent?.id
  if (sessionId === undefined) throw new RemoteWorkspaceError('no-session', 'This tool can only run inside a Session.', { status: 400 })
  const session = ctx.get('sessions')?.get(sessionId)
  if (session === undefined) throw new RemoteWorkspaceError('session-not-found', 'The current Session is not available.', { status: 404 })
  const workspace = findRemoteWorkspaceForSession(ctx, store, session)
  if (workspace === undefined) {
    throw new RemoteWorkspaceError(
      'not-remote',
      'This Session is not attached to a remote workspace. Use the standard read/write/edit/bash tools instead.',
      { status: 400 },
    )
  }
  return { sessionId, session, workspace }
}

/** Resolve a tool path against the workspace root. */
function toolPath(workspace, value) {
  const target = resolveRemotePath(text(value) || '.', workspace.remotePath, '/root')
  const root = workspace.remotePath.endsWith('/') ? workspace.remotePath : `${workspace.remotePath}/`
  if (target !== workspace.remotePath && !target.startsWith(root)) {
    throw new RemoteWorkspaceError(
      'outside-workspace',
      `Path "${target}" is outside the remote workspace root (${workspace.remotePath}). Use a path inside the workspace.`,
      { status: 400 },
    )
  }
  return target
}

/** Decode file bytes as UTF-8 text; report binary content. */
function decodeText(buffer) {
  if (buffer.includes(0)) return { text: '', binary: true }
  return { text: buffer.toString('utf8'), binary: false }
}

/** Build a line window and its metadata. */
function lineWindow(textValue, offset, limit) {
  const lines = textValue.split(/\r?\n/u)
  const totalLines = lines.length
  const start = clampInt(offset, 0, 0, Math.max(0, totalLines - 1))
  const count = clampInt(limit, 400, 1, 4000)
  const selected = lines.slice(start, start + count)
  return {
    content: selected.join('\n'),
    offset: start,
    totalLines,
    truncated: start + selected.length < totalLines,
    lineCount: selected.length,
  }
}

/** Convert a glob pattern to a regular expression over POSIX relative paths. */
function globToRegExp(pattern) {
  let source = ''
  const raw = String(pattern).replace(/^\.\//u, '')
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]
    if (char === '*') {
      if (raw[index + 1] === '*') {
        index += 1
        if (raw[index + 1] === '/') {
          index += 1
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else if (char === '{') {
      const end = raw.indexOf('}', index)
      if (end < 0) {
        source += '\\{'
        continue
      }
      const options = raw.slice(index + 1, end).split(',').map(option => option.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
      source += `(?:${options.join('|')})`
      index = end
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    }
  }
  return new RegExp(`^${source}$`, 'u')
}

/** Create the `remote_workspace` tool definition. */
export function createRemoteWorkspaceTool(deps) {
  const { ctx, store, ssh, mirror, logger } = deps

  /** Execute one action. */
  async function run(args, exec) {
    const action = text(args?.action) || 'status'
    const { workspace } = workspaceForExecution(ctx, store, exec)
    switch (action) {
      case 'status': {
        return {
          workspace: {
            id: workspace.id,
            title: workspace.title,
            host: workspace.host,
            port: workspace.port,
            username: workspace.username,
            remotePath: workspace.remotePath,
          },
          tool: 'remote_workspace',
          actions: ACTIONS,
          ssh: ssh.runtimeStatus?.(),
          note: 'All file paths and commands in this Session operate on the remote machine. Relative paths resolve against the remote workspace root.',
        }
      }
      case 'exec': {
        const command = text(args.command)
        if (command === '') throw new RemoteWorkspaceError('missing-command', 'action=exec requires command.', { status: 400 })
        const cwd = toolPath(workspace, text(args.cwd) || '.')
        const result = await ssh.exec(workspace, command, {
          cwd,
          timeoutMs: args.timeout_ms,
          maxBytes: args.max_bytes ?? MAX_OUTPUT_BYTES,
        })
        return {
          command,
          cwd,
          exitCode: result.code,
          signal: result.signal,
          stdout: result.stdout,
          stderr: result.stderr,
          truncated: result.truncated,
        }
      }
      case 'list': {
        const target = toolPath(workspace, text(args.path) || '.')
        const entries = await ssh.list(workspace, target)
        const sliced = entries.slice(0, clampInt(args.max_entries, MAX_LIST_ENTRIES, 1, 5000))
        return {
          path: target,
          entries: sliced.map(entry => ({
            name: entry.name,
            type: entry.type,
            size: entry.size,
            humanSize: humanSize(entry.size),
            mtime: entry.mtime === 0 ? null : new Date(entry.mtime).toISOString(),
          })),
          total: entries.length,
          truncated: sliced.length < entries.length,
        }
      }
      case 'read': {
        const target = toolPath(workspace, text(args.path))
        if (text(args.path) === '') throw new RemoteWorkspaceError('missing-path', 'action=read requires path.', { status: 400 })
        const buffer = await ssh.readFile(workspace, target, clampInt(args.max_bytes, MAX_READ_BYTES, 1024, 8 * 1024 * 1024))
        const decoded = decodeText(buffer)
        if (decoded.binary) return { path: target, binary: true, bytes: buffer.length, note: 'Binary file; use action=exec with a suitable viewer or download it another way.' }
        const window = lineWindow(decoded.text, args.offset, args.limit)
        return {
          path: target,
          bytes: buffer.length,
          ...window,
          ...(window.truncated
            ? { note: `Showing lines ${window.offset + 1}-${window.offset + window.lineCount} of ${window.totalLines}.` }
            : {}),
        }
      }
      case 'write': {
        const target = toolPath(workspace, text(args.path))
        if (text(args.path) === '') throw new RemoteWorkspaceError('missing-path', 'action=write requires path.', { status: 400 })
        if (typeof args.content !== 'string') throw new RemoteWorkspaceError('missing-content', 'action=write requires string content.', { status: 400 })
        const content = args.append === true
          ? (await ssh.readFile(workspace, target, 32 * 1024 * 1024).then(buffer => buffer.toString('utf8')).catch(() => '')) + args.content
          : args.content
        await ssh.writeFile(workspace, target, Buffer.from(content, 'utf8'))
        return { path: target, bytes: Buffer.byteLength(content, 'utf8'), written: true, appended: args.append === true }
      }
      case 'edit': {
        const target = toolPath(workspace, text(args.path))
        if (text(args.path) === '') throw new RemoteWorkspaceError('missing-path', 'action=edit requires path.', { status: 400 })
        const oldText = typeof args.old_text === 'string' ? args.old_text : ''
        const newText = typeof args.new_text === 'string' ? args.new_text : ''
        if (oldText === '') throw new RemoteWorkspaceError('missing-old-text', 'action=edit requires old_text.', { status: 400 })
        const buffer = await ssh.readFile(workspace, target, 16 * 1024 * 1024)
        const current = buffer.toString('utf8')
        const occurrences = current.split(oldText).length - 1
        if (occurrences === 0) throw new RemoteWorkspaceError('text-not-found', 'old_text does not occur in the remote file.', { status: 409 })
        if (args.replace_all !== true && occurrences > 1) {
          throw new RemoteWorkspaceError('ambiguous-edit', `old_text occurs ${occurrences} times; pass replace_all=true or use a unique excerpt.`, { status: 409 })
        }
        const next = args.replace_all === true ? current.split(oldText).join(newText) : current.replace(oldText, newText)
        await ssh.writeFile(workspace, target, Buffer.from(next, 'utf8'))
        return { path: target, replacements: args.replace_all === true ? occurrences : 1, bytes: Buffer.byteLength(next, 'utf8') }
      }
      case 'mkdir': {
        const target = toolPath(workspace, text(args.path))
        if (text(args.path) === '') throw new RemoteWorkspaceError('missing-path', 'action=mkdir requires path.', { status: 400 })
        await ssh.mkdirp(workspace, target)
        return { path: target, created: true }
      }
      case 'remove': {
        const target = toolPath(workspace, text(args.path))
        if (text(args.path) === '') throw new RemoteWorkspaceError('missing-path', 'action=remove requires path.', { status: 400 })
        if (args.recursive === true) {
          if (target === '/' || target === '~' || target === workspace.remotePath) {
            throw new RemoteWorkspaceError('unsafe-remove', 'Refusing to recursively remove the workspace root or a filesystem root.', { status: 400 })
          }
          const result = await ssh.exec(workspace, `rm -rf -- ${shellQuote(target)}`, { timeoutMs: 30000 })
          if (result.code !== 0) {
            throw new RemoteWorkspaceError('remove-failed', `Remote remove failed: ${result.stderr || result.stdout || 'unknown error'}`, { status: 502 })
          }
          return { path: target, removed: true, recursive: true }
        }
        await ssh.remove(workspace, target, { recursive: args.recursive === true })
        return { path: target, removed: true }
      }
      case 'move': {
        const from = toolPath(workspace, text(args.from))
        const to = toolPath(workspace, text(args.to))
        if (text(args.from) === '' || text(args.to) === '') throw new RemoteWorkspaceError('missing-path', 'action=move requires from and to.', { status: 400 })
        await ssh.rename(workspace, from, to)
        return { from, to, moved: true }
      }
      case 'stat': {
        const target = toolPath(workspace, text(args.path))
        if (text(args.path) === '') throw new RemoteWorkspaceError('missing-path', 'action=stat requires path.', { status: 400 })
        return await ssh.stat(workspace, target)
      }
      case 'glob': {
        const pattern = text(args.pattern)
        if (pattern === '') throw new RemoteWorkspaceError('missing-pattern', 'action=glob requires pattern.', { status: 400 })
        const base = toolPath(workspace, text(args.cwd) || '.')
        const command = "find . -maxdepth 8 \\( -path './.git' -o -path './node_modules' -o -path './.dsh' \\) -prune -o -print"
        const result = await ssh.exec(workspace, command, { cwd: base, timeoutMs: 30000, maxBytes: 4 * 1024 * 1024 })
        const paths = result.stdout.split(/\r?\n/u).map(line => line.replace(/^\.\//u, '')).filter(Boolean)
        const matcher = globToRegExp(pattern)
        const matches = paths.filter(path => matcher.test(path)).slice(0, clampInt(args.max_results, 300, 1, 2000))
        const limit = clampInt(args.max_results, 300, 1, 2000)
        return { pattern, cwd: base, paths: matches, total: matches.length, truncated: matches.length >= limit }
      }
      case 'grep': {
        const pattern = text(args.pattern)
        if (pattern === '') throw new RemoteWorkspaceError('missing-pattern', 'action=grep requires pattern.', { status: 400 })
        const target = toolPath(workspace, text(args.path) || '.')
        const flags = args.regex === true ? '-E' : '-F'
        const command = `grep -RIn ${flags} --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.dsh -- ${shellQuote(pattern)} ${shellQuote(target)}`
        const result = await ssh.exec(workspace, command, { timeoutMs: 60000, maxBytes: 2 * 1024 * 1024 })
        const lines = result.stdout.split(/\r?\n/u).filter(Boolean).slice(0, clampInt(args.max_results, 200, 1, 2000))
        return {
          pattern,
          path: target,
          matches: lines.map(line => {
            const match = /^(.*?):(\d+):(.*)$/u.exec(line)
            return match === null
              ? { line }
              : { path: match[1], line: Number(match[2]), text: match[3] }
          }),
          exitCode: result.code,
          truncated: result.truncated || lines.length >= 200,
        }
      }
      case 'sync': {
        const result = await mirror.syncSession(exec.agent.id, workspace, { force: true })
        return { sessionId: exec.agent.id, ...result }
      }
      default:
        throw new RemoteWorkspaceError('unknown-action', `Unknown action "${action}". Actions: ${ACTIONS.join(', ')}.`, { status: 400 })
    }
  }

  return {
    name: 'remote_workspace',
    description:
      'Operate on the remote workspace attached to this Session. Use this tool for every file read, write, edit, listing, search, and shell command while working in a remote workspace: the standard read/write/edit/apply_patch/glob/grep/bash/pwsh tools run on the DSH host, not on the remote machine. '
      + 'Relative paths resolve against the remote workspace root. Actions: '
      + `${ACTIONS.join(', ')}. Start with action=status to confirm the remote host and directory.`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS, description: 'Operation to perform.' },
        path: { type: 'string', description: 'Remote path; relative paths resolve against the remote workspace root.' },
        from: { type: 'string', description: 'Source remote path for action=move.' },
        to: { type: 'string', description: 'Destination remote path for action=move.' },
        content: { type: 'string', description: 'UTF-8 content for action=write.' },
        append: { type: 'boolean', description: 'Append instead of replacing for action=write.' },
        old_text: { type: 'string', description: 'Exact text to replace for action=edit.' },
        new_text: { type: 'string', description: 'Replacement text for action=edit.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence for action=edit (default: require exactly one).' },
        command: { type: 'string', description: 'Shell command for action=exec.' },
        cwd: { type: 'string', description: 'Working directory for action=exec or action=glob, relative to the remote workspace root.' },
        timeout_ms: { type: 'number', description: 'Command timeout in milliseconds.' },
        max_bytes: { type: 'number', description: 'Byte cap for read or exec output.' },
        offset: { type: 'number', description: 'Zero-based line offset for action=read.' },
        limit: { type: 'number', description: 'Maximum lines for action=read.' },
        pattern: { type: 'string', description: 'Glob or search pattern for action=glob/grep.' },
        regex: { type: 'boolean', description: 'Treat the grep pattern as a regular expression.' },
        max_results: { type: 'number', description: 'Maximum matches for action=glob/grep.' },
        recursive: { type: 'boolean', description: 'Allow removing a non-empty directory for action=remove.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    async execute(args, exec) {
      const action = text(args?.action) || 'status'
      try {
        const value = await run(args ?? {}, exec)
        return { ok: true, action, ...value }
      } catch (error) {
        const mapped = error instanceof RemoteWorkspaceError
          ? error
          : isProgrammingError(error)
            ? internalWorkspaceError(error, 'The remote workspace plugin failed internally')
            : new RemoteWorkspaceError('tool-failed', messageOf(error), { status: 500 })
        if (mapped.code === 'plugin-internal-error' || mapped.code === 'ssh-module-invalid') {
          logger?.warn?.(`[remote-dialog] ${mapped.code}: ${error instanceof Error && typeof error.stack === 'string' ? error.stack : messageOf(error)}`)
        } else if (!(error instanceof RemoteWorkspaceError)) {
          logger?.warn?.(`[remote-dialog] tool error: ${messageOf(error)}`)
        }
        return {
          ok: false,
          action,
          error: { code: mapped.code, message: mapped.message, ...(mapped.details === undefined ? {} : { details: mapped.details }) },
        }
      }
    },
  }
}

export { ACTIONS }
