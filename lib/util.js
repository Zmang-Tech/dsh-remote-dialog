/** Shared helpers for the dsh-remote-dialog Host plugin. */

import fs from 'node:fs/promises'
import fss from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

/** Error carrying a stable machine code and an HTTP-ish status. */
export class RemoteWorkspaceError extends Error {
  /**
   * @param {string} code stable error code returned to the browser
   * @param {string} message human readable message
   * @param {{ status?: number, details?: Record<string, unknown> }} [options]
   */
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'RemoteWorkspaceError'
    this.code = code
    this.status = Number.isFinite(options.status) ? Number(options.status) : 400
    if (options.details !== undefined) this.details = options.details
    if (options.cause !== undefined) this.cause = options.cause
  }
}

/** Stable error codes that mean the SSH transport itself is gone or unreachable. */
export const CONNECTION_FAILURE_CODES = Object.freeze([
  'ssh-disconnected', 'ssh-connection-refused', 'ssh-unreachable', 'ssh-timeout',
])

/** Whether a stable plugin error code describes a lost or unreachable SSH transport. */
export function isConnectionFailureCode(code) {
  return typeof code === 'string' && CONNECTION_FAILURE_CODES.includes(code)
}

/** Whether an error is a local programming failure rather than a remote condition. */
export function isProgrammingError(error) {
  return error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError || error instanceof SyntaxError
}

/**
 * Wrap a local plugin/programming failure in a stable plugin error that names the
 * original error and tells the user how to recover. The original error stays on
 * `cause` so callers can log its stack.
 * @param error - the original failure.
 * @param context - what the plugin was doing when it failed.
 * @returns a RemoteWorkspaceError with code `plugin-internal-error`.
 */
export function internalWorkspaceError(error, context = 'The remote workspace plugin failed internally') {
  const name = error instanceof Error ? error.name : 'Error'
  const detail = messageOf(error)
  const details = { errorName: name }
  if (error !== null && typeof error === 'object' && error.code !== undefined && error.code !== '') {
    details.errorCode = String(error.code)
  }
  return new RemoteWorkspaceError(
    'plugin-internal-error',
    `${context} (${name}: ${detail}). Restart DSH to reload the plugin if this persists.`,
    { status: 500, cause: error, details },
  )
}

/** Build a RemoteWorkspaceError. */
export function workspaceError(code, message, options) {
  return new RemoteWorkspaceError(code, message, options)
}

/** True for a non-array plain object. */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Trimmed string, or '' for anything that is not a string. */
export function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Non-empty trimmed string or the fallback. */
export function textOr(value, fallback) {
  const result = text(value)
  return result === '' ? fallback : result
}

/** Integer clamped into [min, max], or the fallback for non-numbers. */
export function clampInt(value, fallback, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

/** Boolean coercion for form payloads. */
export function asBool(value, fallback = false) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(lower)) return true
    if (['0', 'false', 'no', 'off', ''].includes(lower)) return false
  }
  if (typeof value === 'number') return value !== 0
  return fallback
}

/** UTC ISO timestamp. */
export function nowIso() {
  return new Date().toISOString()
}

/** Compact random identifier with a stable prefix. */
export function makeId(prefix = 'rw') {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`
}

/** Short stable hash for generated filesystem names. */
export function shortHash(value, length = 12) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, length)
}

/** UTF-8 byte length of a value. */
export function byteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8')
}

/** Human-readable byte size. */
export function humanSize(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '-'
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = value / 1024
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`
}

/** Quote one value for a POSIX shell command. */
export function shellQuote(value) {
  const raw = String(value ?? '')
  if (raw === '') return "''"
  return `'${raw.replace(/'/g, `'\\''`)}'`
}

/** Expand a leading `~/` or `~` against a home directory. */
export function expandHome(value, home) {
  const raw = text(value)
  if (raw === '' || raw === '~') return raw === '~' ? home : ''
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return `${home}/${raw.slice(2)}`
  return raw
}

/** Join POSIX path fragments without normalizing the left side. */
export function posixJoin(...parts) {
  const filtered = parts.filter(part => typeof part === 'string' && part !== '')
  if (filtered.length === 0) return '/'
  let result = filtered[0]
  for (let index = 1; index < filtered.length; index += 1) {
    const part = filtered[index]
    result = result.endsWith('/') ? `${result}${part}` : `${result}/${part}`
  }
  return normalizePosix(result)
}

/** Collapse duplicate slashes, `.` and `..` in a POSIX path. */
export function normalizePosix(input) {
  const value = String(input ?? '')
  if (value === '') return '/'
  if (value === '~') return '~'
  const home = value.startsWith('~')
  const rest = home ? value.slice(1) : value
  const absolute = rest.startsWith('/')
  const stack = []
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop()
      else if (!absolute) stack.push('..')
      continue
    }
    stack.push(segment)
  }
  const joined = stack.join('/')
  if (home) return joined === '' ? '~' : `~/${joined}`
  if (absolute) return joined === '' ? '/' : `/${joined}`
  return joined === '' ? '.' : joined
}

/** Resolve a remote path against a base, always returning an absolute POSIX path. */
export function resolveRemotePath(input, base = '/', home = '/root') {
  let value = text(input)
  if (value.includes('\0')) throw workspaceError('bad-path', 'Path must not contain a NUL character.')
  if (value === '' || value === '.') value = base
  if (value === '~') value = home
  else if (value.startsWith('~/')) value = `${home}/${value.slice(2)}`
  if (!value.startsWith('/')) value = `${base.replace(/\/+$/u, '')}/${value}`
  return normalizePosix(value)
}

/** Parent directory of a POSIX path. */
export function posixDirname(input) {
  const value = normalizePosix(input)
  if (value === '/' || value === '~') return value
  const index = value.lastIndexOf('/')
  if (index <= 0) return value.startsWith('/') ? '/' : '.'
  return value.slice(0, index)
}

/** Final segment of a POSIX path. */
export function posixBasename(input) {
  const value = normalizePosix(input)
  if (value === '/' || value === '~') return value
  const index = value.lastIndexOf('/')
  return index < 0 ? value : value.slice(index + 1)
}

/** Whether a remote path is absolute (a leading `~` is accepted as home-relative). */
export function isAbsoluteRemotePath(value) {
  const raw = text(value)
  return raw.startsWith('/') || raw === '~' || raw.startsWith('~/')
}

/** Decode one path segment written by encodeSegment (used to recover mirrored session ids). */
export function decodeSegment(raw) {
  const value = String(raw ?? '')
  let out = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char === '~') {
      const hex = value.slice(index + 1, index + 5)
      if (/^[0-9A-Fa-f]{4}$/u.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16))
        index += 4
        continue
      }
    }
    out += char
  }
  return out
}

/** Encode one path segment for the session persistence directory layout. */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const char = String.fromCharCode(code)
    if (char !== '~' && /^[A-Za-z0-9._-]$/u.test(char)) out += char
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/** Build the JSONL backend project directory key for a local session cwd. */
export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index)
    const char = String.fromCharCode(code)
    if (char === '/' || char === '\\' || char === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (char !== '~' && /^[A-Za-z0-9._-]$/u.test(char)) {
      readable += char
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/u, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/** Read a JSON body with a byte cap. */
export async function readJsonBody(request, maxBytes = 1024 * 1024) {
  const length = Number(request.headers.get('content-length') ?? '0')
  if (Number.isFinite(length) && length > maxBytes) {
    throw workspaceError('body-too-large', 'Request body is too large.', { status: 413 })
  }
  const raw = await request.text()
  if (byteLength(raw) > maxBytes) {
    throw workspaceError('body-too-large', 'Request body is too large.', { status: 413 })
  }
  if (raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    if (!isRecord(parsed)) throw new Error('not an object')
    return parsed
  } catch {
    throw workspaceError('bad-json', 'Request body must be a JSON object.', { status: 400 })
  }
}

/** JSON success envelope. */
export function okResponse(value, status = 200) {
  return Response.json({ ok: true, value }, { status })
}

/** JSON error envelope. */
export function errorResponse(error, status) {
  const code = error instanceof RemoteWorkspaceError ? error.code : 'internal-error'
  const message = error instanceof Error ? error.message : String(error)
  const httpStatus = status ?? (error instanceof RemoteWorkspaceError ? error.status : 500)
  const details = error instanceof RemoteWorkspaceError ? error.details : undefined
  return Response.json({ ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } }, { status: httpStatus })
}

/** Format an unknown error for logs. */
export function errorText(error) {
  if (error instanceof Error) {
    const code = error.code ? ` [${String(error.code)}]` : ''
    return `${error.name}${code}: ${error.message}`
  }
  return String(error)
}

/** Ensure a local directory exists. */
export async function ensureDir(directory) {
  await fs.mkdir(directory, { recursive: true })
  return directory
}

/** Atomically write a local text file with restrictive permissions. */
export async function writeFileAtomic(filename, content) {
  await ensureDir(path.dirname(filename))
  const temporary = `${filename}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 })
  try {
    await fs.rename(temporary, filename)
  } catch (error) {
    // Some Windows filesystems and endpoint-protection filters reject a
    // same-directory rename with EXDEV/EPERM. Fall back to a direct copy so a
    // settings write still succeeds; the temporary file is always removed.
    if (['EXDEV', 'EPERM', 'EACCES', 'EBUSY'].includes(String(error?.code))) {
      try {
        await fs.copyFile(temporary, filename)
      } catch (copyError) {
        await fs.rm(temporary, { force: true }).catch(() => {})
        throw copyError
      }
      await fs.rm(temporary, { force: true }).catch(() => {})
      return
    }
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** Read a JSON file, returning undefined when absent or invalid. */
export async function readJsonFile(filename, fallback) {
  try {
    const raw = await fs.readFile(filename, 'utf8')
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

/** Write JSON with a trailing newline. */
export async function writeJsonAtomic(filename, value) {
  await writeFileAtomic(filename, `${JSON.stringify(value, null, 2)}\n`)
}

/** Synchronous existence check used by path-only helpers. */
export function existsSync(filename) {
  try {
    return fss.existsSync(filename)
  } catch {
    return false
  }
}

/** Cancellable sleep. */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, Math.max(0, Number(ms) || 0))
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** Convert an unknown error to a stable message. */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
