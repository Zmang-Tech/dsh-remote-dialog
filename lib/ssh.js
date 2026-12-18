/** SSH transport and SFTP operations for remote workspaces. */

import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import ssh2 from 'ssh2'
import {
  RemoteWorkspaceError, clampInt, internalWorkspaceError, isConnectionFailureCode, isProgrammingError, messageOf,
  normalizePosix, posixJoin, shellQuote, sleep,
} from './util.js'

const nodeRequire = createRequire(import.meta.url)

/** Load ssh2 through Node's CommonJS loader, independent of the ESM module graph. */
function loadSsh2FromCjs() {
  return nodeRequire('ssh2')
}

/**
 * Resolve the ssh2 `Client` constructor across the shapes a host-process module
 * reload can leave behind: the plain CJS namespace (`{ Client }`), a wrapped
 * default (`{ default: { Client } }` or deeper), or a default that is the class
 * itself. Falls back to `createRequire`, which does not share the ESM graph that
 * a hot plugin reload rewires.
 * @param candidate - imported ssh2 value (defaults to the ESM import).
 * @param loadCjs - CommonJS loader override for tests.
 * @returns the Client constructor, or undefined when nothing usable was found.
 */
/**
 * Drop cached ssh2 modules so a partially loaded copy (for example a module
 * read while the package manager was swapping node_modules) can be re-read.
 */
function purgeSsh2Cache() {
  try {
    const entry = nodeRequire.resolve('ssh2')
    const packageRoot = path.dirname(path.dirname(entry))
    const scopeRoot = packageRoot.includes(`${path.sep}.pnpm${path.sep}`) ? path.dirname(packageRoot) : packageRoot
    for (const key of Object.keys(nodeRequire.cache)) {
      if (key === packageRoot || key.startsWith(`${packageRoot}${path.sep}`) || key.startsWith(`${scopeRoot}${path.sep}`)) {
        delete nodeRequire.cache[key]
      }
    }
  } catch {
    // Resolution is unavailable (for example an injected test loader); nothing to purge.
  }
}

export function resolveSshClient(candidate = ssh2, loadCjs = loadSsh2FromCjs, notes = undefined) {
  const note = message => {
    if (Array.isArray(notes)) notes.push(message)
  }
  const shape = value => {
    if (value === null) return 'null'
    if (value === undefined) return 'undefined'
    if (typeof value !== 'object' && typeof value !== 'function') return typeof value
    let keys = []
    try {
      keys = Object.keys(value).slice(0, 6)
    } catch {
      keys = []
    }
    let clientType = '?'
    try {
      clientType = typeof value.Client
    } catch {
      clientType = 'throws'
    }
    return `${typeof value}[${keys.join(',')}] client=${clientType}`
  }
  const clientOf = required => {
    if (required === null || required === undefined) return undefined
    if (typeof required === 'function') return required
    if (typeof required.Client === 'function') return required.Client
    if (typeof required.default === 'function') return required.default
    if (typeof required.default?.Client === 'function') return required.default.Client
    return undefined
  }
  note(`import=${shape(candidate)}`)
  let value = candidate
  for (let depth = 0; depth < 5; depth += 1) {
    if (value === null || value === undefined) break
    if (typeof value !== 'object' && typeof value !== 'function') break
    if (typeof value.Client === 'function') return value.Client
    if (typeof value === 'function') return value
    if (!('default' in value)) break
    value = value.default
  }
  // A node_modules swap can leave a partially initialized ssh2 module in the
  // CommonJS cache (Client present as an object instead of a constructor).
  // Purge the ssh2 cache and read it again before giving up.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const required = loadCjs()
      const resolved = clientOf(required)
      if (typeof resolved === 'function') return resolved
      note(`require${attempt === 0 ? '' : ' after cache purge'}=${shape(required)}`)
    } catch (error) {
      note(`require${attempt === 0 ? '' : ' retry'} error: ${messageOf(error)}`)
    }
    if (attempt === 0) purgeSsh2Cache()
  }
  return undefined
}

/**
 * Resolve the ssh2 Client constructor or throw an actionable plugin error.
 * @param candidate - imported ssh2 value (defaults to the ESM import).
 * @param loadCjs - CommonJS loader override for tests.
 * @returns the ssh2 Client constructor.
 */
export function requireSshClient(candidate = ssh2, loadCjs = loadSsh2FromCjs) {
  const notes = []
  const Client = resolveSshClient(candidate, loadCjs, notes)
  if (typeof Client !== 'function') {
    const detail = notes.length === 0 ? '' : ` (${notes.join('; ').slice(0, 260)})`
    throw new RemoteWorkspaceError(
      'ssh-module-invalid',
      `The ssh2 module did not initialize correctly in the DSH host process${detail}. Restart DSH to reload the remote workspace plugin.`,
      { status: 503, details: { diagnostics: notes } },
    )
  }
  return Client
}

/**
 * Check that the ssh2 client can be constructed in this host process. A plugin
 * hot reload can leave a dangling module binding; this surfaces that state at
 * startup instead of failing every remote action later.
 * @returns `{ ok: true }` or the failure detail with its stack.
 */
export function sshRuntimeStatus() {
  try {
    const Client = requireSshClient()
    let probe
    try {
      probe = new Client()
    } catch (error) {
      throw internalWorkspaceError(error, 'The remote workspace plugin could not create an SSH client')
    } finally {
      try {
        probe?.on?.('error', () => {})
        probe?.destroy?.()
      } catch {
        // ignore cleanup failures
      }
    }
    return { ok: true }
  } catch (error) {
    const mapped = error instanceof RemoteWorkspaceError
      ? error
      : internalWorkspaceError(error, 'The remote workspace plugin could not create an SSH client')
    return {
      ok: false,
      code: mapped.code,
      message: mapped.message,
      ...(mapped.details === undefined ? {} : { diagnostics: mapped.details }),
      ...(error instanceof Error && typeof error.stack === 'string' ? { stack: error.stack } : {}),
    }
  }
}

/**
 * Wait for ssh2 to become usable. During an in-place install or update the
 * package manager may still be swapping node_modules while the Host recomposes,
 * so a single failed probe is not conclusive. The default window is about
 * 10 seconds; a healthy start returns on the first probe.
 * @param {{ attempts?: number, delayMs?: number, probe?: () => { ok: boolean } }} options
 * @returns the last probe result.
 */
export async function waitForSshRuntime(options = {}) {
  const attempts = Math.max(1, options.attempts ?? 40)
  const delayMs = Math.max(0, options.delayMs ?? 250)
  const probe = options.probe ?? sshRuntimeStatus
  let status = probe()
  for (let attempt = 1; !status.ok && attempt < attempts; attempt += 1) {
    await sleep(delayMs)
    status = probe()
  }
  return status
}

/** Compute the OpenSSH SHA256 fingerprint for a host-key blob. */
export function fingerprintOf(key) {
  const hash = createHash('sha256').update(key).digest('base64').replace(/=+$/u, '')
  return `SHA256:${hash}`
}

/** Expand a local `~/` path. */
function expandLocal(value) {
  const raw = String(value ?? '').trim()
  if (raw === '' || raw === '~') return raw === '~' ? process.env.HOME || process.env.USERPROFILE || '' : ''
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(process.env.HOME || process.env.USERPROFILE || '', raw.slice(2))
  return raw
}

/** Map a low-level SSH error to a stable plugin error. */
export function mapSshError(error, stage = 'connect') {
  if (error instanceof RemoteWorkspaceError) return error
  if (isProgrammingError(error)) return internalWorkspaceError(error, 'The remote workspace plugin failed during an SSH operation')
  const code = String(error?.code ?? '')
  const level = String(error?.level ?? '')
  const message = messageOf(error)
  const lower = message.toLowerCase()
  if (lower.includes('host key') || lower.includes('fingerprint') || lower.includes('verification failed')) {
    return new RemoteWorkspaceError('host-key-mismatch', 'The remote host key changed or is not trusted.', { status: 409 })
  }
  if (level === 'client-authentication' || lower.includes('authentication failed') || lower.includes('all configured authentication methods failed')) {
    return new RemoteWorkspaceError('ssh-auth-failed', `SSH authentication failed: ${message}`, { status: 401 })
  }
  if (code === 'ECONNREFUSED') return new RemoteWorkspaceError('ssh-connection-refused', 'The SSH server refused the connection.', { status: 502 })
  if (['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(code)) {
    return new RemoteWorkspaceError('ssh-unreachable', 'The remote host is unreachable.', { status: 502 })
  }
  if (['ECONNRESET', 'EPIPE', 'ENOTCONN'].includes(code) || lower.includes('disconnect')) {
    return new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection was closed.', { status: 502 })
  }
  // ssh2 raises this when the socket closes before the SSH handshake completes.
  if (lower.includes('connection lost') || lower.includes('before handshake') || lower.includes('closed before')) {
    return new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection was lost.', { status: 502 })
  }
  if (lower.includes('timed out') || lower.includes('timeout')) return new RemoteWorkspaceError('ssh-timeout', 'The SSH connection timed out.', { status: 504 })
  return new RemoteWorkspaceError(stage === 'sftp' ? 'sftp-failed' : 'ssh-failed', `SSH operation failed: ${message}`, { status: 502 })
}

/** Convert an SFTP status error to a stable plugin error. */
export function mapSftpError(error, action = 'sftp') {
  if (error instanceof RemoteWorkspaceError) return error
  if (isProgrammingError(error)) return internalWorkspaceError(error, 'The remote workspace plugin failed during a remote file operation')
  const code = error?.code
  const message = messageOf(error)
  if (code === 2 || code === 'ENOENT' || /no such file/i.test(message)) {
    return new RemoteWorkspaceError('not-found', 'The remote path does not exist.', { status: 404 })
  }
  if (code === 3 || code === 'EACCES' || code === 'EPERM' || /permission denied/i.test(message)) {
    return new RemoteWorkspaceError('permission-denied', 'Permission denied on the remote path.', { status: 403 })
  }
  if (code === 4 || code === 'FAILURE') {
    return new RemoteWorkspaceError('sftp-failure', `Remote ${action} failed: ${message}`, { status: 502 })
  }
  if (code === 8 || code === 'EEXIST') {
    return new RemoteWorkspaceError('already-exists', 'The remote path already exists.', { status: 409 })
  }
  return new RemoteWorkspaceError('sftp-error', `Remote ${action} failed: ${message}`, { status: 502 })
}

/** Promisify one SFTP callback method. */
function call(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    sftp[method](...args, (error, result) => {
      if (error) reject(mapSftpError(error, method))
      else resolve(result)
    })
  })
}

/** Read one SSH client's home directory, platform, and node version. */
async function inspectRemote(client) {
  const command = 'printf "HOME=%s\\n" "$HOME"; printf "PLATFORM=%s\\n" "$(uname -s 2>/dev/null || echo unknown)"; printf "ARCH=%s\\n" "$(uname -m 2>/dev/null || echo unknown)"; printf "NODE=%s\\n" "$(command -v node >/dev/null 2>&1 && node --version 2>/dev/null || echo none)"'
  const result = await execOnClient(client, command, { timeoutMs: 20000, maxBytes: 65536 })
  const lines = result.stdout.split(/\r?\n/u)
  const fact = name => {
    const line = lines.find(item => item.startsWith(`${name}=`))
    return line === undefined ? '' : line.slice(name.length + 1)
  }
  return {
    home: fact('HOME') || '/root',
    platform: fact('PLATFORM') || 'unknown',
    arch: fact('ARCH') || 'unknown',
    nodeVersion: fact('NODE') || 'none',
  }
}

/** Build the error used when the underlying SSH transport disappears mid-operation. */
function connectionLostError() {
  const error = new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection was lost.', { status: 502 })
  error.connectionLost = true
  return error
}

/** Execute a command on an already-connected SSH client. */
export function execOnClient(client, command, options = {}) {
  const timeoutMs = clampInt(options.timeoutMs, 120000, 1000, 1800000)
  const maxBytes = clampInt(options.maxBytes, 1024 * 1024, 1024, 16 * 1024 * 1024)
  const cwd = typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : ''
  const fullCommand = cwd === '' ? command : `cd ${shellQuote(cwd)} && ${command}`
  return new Promise((resolve, reject) => {
    let settled = false
    const stdout = []
    const stderr = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let truncated = false
    let timer = null
    function cleanup() {
      client.removeListener('close', onClientClose)
      client.removeListener('error', onClientError)
    }
    function onClientClose() {
      finish(connectionLostError())
    }
    function onClientError(error) {
      finish(error instanceof Error && error.fatal === true ? error : connectionLostError())
    }
    const finish = (error, code = null, signal = null) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      cleanup()
      if (error) {
        reject(mapSshError(error))
        return
      }
      resolve({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        code,
        signal,
        truncated,
      })
    }
    // A dropped transport may never emit stream events; settle as soon as the
    // client dies so the running Session is interrupted instead of hanging.
    client.once('close', onClientClose)
    client.once('error', onClientError)
    client.exec(fullCommand, { env: {} }, (error, stream) => {
      if (error) {
        finish(error)
        return
      }
      timer = setTimeout(() => {
        try {
          stream.close()
        } catch {
          // ignore
        }
        finish(null, null, 'timeout')
      }, timeoutMs)
      stream.on('data', chunk => {
        if (stdoutBytes >= maxBytes) {
          truncated = true
          return
        }
        const room = maxBytes - stdoutBytes
        const slice = chunk.length > room ? chunk.subarray(0, room) : chunk
        if (slice.length < chunk.length) truncated = true
        stdoutBytes += slice.length
        stdout.push(slice)
      })
      stream.stderr.on('data', chunk => {
        if (stderrBytes >= maxBytes) {
          truncated = true
          return
        }
        const room = maxBytes - stderrBytes
        const slice = chunk.length > room ? chunk.subarray(0, room) : chunk
        if (slice.length < chunk.length) truncated = true
        stderrBytes += slice.length
        stderr.push(slice)
      })
      stream.stderr.on('error', streamError => finish(streamError))
      stream.once('exit', code => {
        stream.exitCode = code ?? null
      })
      stream.once('close', (code, signal) => {
        const resolvedCode = typeof stream.exitCode === 'number' ? stream.exitCode : typeof code === 'number' ? code : null
        finish(null, resolvedCode, signal ?? null)
      })
      // Keep listening for the whole channel lifetime: ssh2 can emit more than
      // one error while a channel tears down.
      stream.on('error', streamError => finish(streamError))
    })
  })
}

/** Open one SSH client with explicit credentials. */
export async function openClient(credentials, options = {}) {
  const timeoutMs = clampInt(options.connectTimeoutMs, 20000, 2000, 120000)
  const keepaliveInterval = clampInt(options.keepaliveIntervalMs, 10000, 1000, 120000)
  const config = {
    host: credentials.host,
    port: clampInt(credentials.port, 22, 1, 65535),
    username: credentials.username || 'root',
    readyTimeout: timeoutMs,
    keepaliveInterval,
    keepaliveCountMax: 3,
    hostVerifier: () => true,
  }
  if (credentials.authType === 'privateKey') {
    const keyPath = expandLocal(credentials.privateKeyPath)
    if (keyPath === '') throw new RemoteWorkspaceError('missing-private-key', 'A private key path is required.', { status: 400 })
    config.privateKey = await fs.readFile(keyPath).catch(error => {
      throw new RemoteWorkspaceError('key-read-failed', `Cannot read the private key: ${messageOf(error)}`, { status: 400 })
    })
    if (typeof credentials.passphrase === 'string' && credentials.passphrase !== '') config.passphrase = credentials.passphrase
  } else {
    if (typeof credentials.password !== 'string' || credentials.password === '') {
      throw new RemoteWorkspaceError('missing-password', 'A password is required.', { status: 400 })
    }
    config.password = credentials.password
  }
  const Client = requireSshClient()
  let client
  try {
    client = new Client()
  } catch (error) {
    throw internalWorkspaceError(error, 'The remote workspace plugin could not create an SSH client')
  }
  // ssh2 emits a fatal protocol error when a socket closes during the handshake
  // (and can emit additional errors while that socket tears down). A listener
  // must exist for the client's whole lifetime: an unhandled 'error' event here
  // used to crash the entire DSH host process.
  let failEarly = null
  client.on('error', error => { failEarly?.(error) })
  let fingerprint = ''
  const originalVerifier = config.hostVerifier
  config.hostVerifier = key => {
    fingerprint = fingerprintOf(key)
    if (typeof credentials.expectedFingerprint === 'string' && credentials.expectedFingerprint !== '') {
      return credentials.expectedFingerprint === fingerprint
    }
    return originalVerifier()
  }
  await new Promise((resolve, reject) => {
    let settled = false
    const settle = error => {
      if (settled) return
      settled = true
      failEarly = null
      clearTimeout(timer)
      if (error) {
        try {
          client.end()
        } catch {
          // ignore
        }
        reject(mapSshError(error))
      } else {
        resolve()
      }
    }
    failEarly = settle
    const timer = setTimeout(() => {
      try {
        client.destroy()
      } catch {
        // ignore
      }
      settle(new RemoteWorkspaceError('ssh-timeout', 'The SSH connection timed out.', { status: 504 }))
    }, timeoutMs + 2000)
    client.once('ready', () => settle(null))
    client.once('close', () => settle(new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection closed before it was ready.', { status: 502 })))
    client.connect(config)
  })
  return { client, fingerprint }
}

/** SSH connection pool keyed by remote workspace id. */
export class SshPool {
  /**
   * @param {{ store: import('./store.js').RemoteWorkspaceStore, logger?: Record<string, Function> }} options
   */
  constructor(options) {
    this.store = options.store
    this.logger = options.logger ?? {}
    /** Injectable transport opener (tests use a fake; production uses `openClient`). */
    this.openClient = typeof options.openClient === 'function' ? options.openClient : openClient
    /** @type {Map<string, { client: any, sftp: any, status: string, connectPromise: Promise<any>|null, fingerprint: string }>} */
    this.sessions = new Map()
    /**
     * Directories already created on each workspace's current connection.
     * `writeFile` used to re-run `mkdir -p` for every write (each level is one
     * SFTP round trip), so mirroring a session cost more I/O than the file
     * itself. Cleared when a connection is dropped or replaced.
     * @type {Map<string, Set<string>>}
     */
    this.directories = new Map()
    /** Set once this instance is disposed; a reloaded plugin owns a new pool. */
    this.disposed = false
    /** Lifecycle callbacks owned by the Host connection supervisor. */
    this.onConnectionLost = null
    this.onConnected = null
  }

  /** Register the connection lifecycle callbacks (Host supervisor). */
  setLifecycle(lifecycle) {
    this.onConnectionLost = typeof lifecycle?.onConnectionLost === 'function' ? lifecycle.onConnectionLost : null
    this.onConnected = typeof lifecycle?.onConnected === 'function' ? lifecycle.onConnected : null
  }

  /** Record one lost connection and notify the lifecycle owner; idempotent per entry. */
  reportConnectionLoss(workspace, error, entry = this.sessions.get(workspace.id)) {
    if (this.disposed) return false
    if (workspace?.ephemeral === true) {
      // Probe/list/stat temporary connections never enter the supervisor.
      if (entry !== undefined && entry !== null) {
        entry.lossReported = true
        entry.status = 'closed'
        entry.client = null
        entry.sftp = null
      }
      return false
    }
    if (entry !== undefined && entry !== null) {
      // An entry removed by an intentional disconnect (workspace removal or a
      // credentials update) is stale: late socket events from it must not
      // start a reconnect window for the workspace's new target.
      if (this.sessions.get(workspace.id) !== entry) return false
      if (entry.lossReported === true) return false
      entry.lossReported = true
      entry.status = 'closed'
      entry.client = null
      entry.sftp = null
    }
    const mapped = mapSshError(error)
    this.logger.warn?.(`[remote-dialog] SSH connection lost for ${workspace.id}: ${mapped.message}`)
    try {
      this.onConnectionLost?.(workspace, mapped)
    } catch (callbackError) {
      this.logger.warn?.(`[remote-dialog] connection-lost handler failed: ${messageOf(callbackError)}`)
    }
    return true
  }

  /** Refuse work on a pool whose plugin instance was disposed (reloaded). */
  #assertActive() {
    if (this.disposed) {
      throw new RemoteWorkspaceError('plugin-reloaded', 'This remote workspace plugin instance was reloaded. Retry the request.', { status: 503 })
    }
  }

  /** Report whether ssh2 can construct a client in this host process. */
  runtimeStatus() {
    return sshRuntimeStatus()
  }

  /** Probe one connection and report remote facts. */
  async probe(credentials) {
    this.#assertActive()
    const startedAt = Date.now()
    const { client, fingerprint } = await this.openClient(credentials, this.store.settings)
    try {
      const facts = await inspectRemote(client)
      return {
        ...facts,
        fingerprint,
        latencyMs: Date.now() - startedAt,
      }
    } finally {
      client.end()
    }
  }

  /** Install the plugin's public key on one already-authenticated client. */
  async #installKeyOnClient(client, publicKey) {
    const key = String(publicKey).trim()
    if (!/^ssh-ed25519 [A-Za-z0-9+/=]+/u.test(key)) throw new RemoteWorkspaceError('bad-public-key', 'Public key is not an ssh-ed25519 key.')
    const command = [
      'mkdir -p ~/.ssh',
      'chmod 700 ~/.ssh',
      'touch ~/.ssh/authorized_keys',
      'chmod 600 ~/.ssh/authorized_keys',
      `grep -qxF ${shellQuote(key)} ~/.ssh/authorized_keys || printf '%s\\n' ${shellQuote(key)} >> ~/.ssh/authorized_keys`,
    ].join(' && ')
    const result = await execOnClient(client, command, { timeoutMs: 20000 })
    if (result.code !== 0) {
      throw new RemoteWorkspaceError('key-install-failed', `Cannot install the public key: ${result.stderr || result.stdout || 'unknown error'}`, { status: 502 })
    }
    return true
  }

  /** Append the plugin public key to the remote user's authorized_keys. */
  async installPublicKey(credentials, publicKey) {
    this.#assertActive()
    const { client } = await this.openClient(credentials, this.store.settings)
    try {
      return await this.#installKeyOnClient(client, publicKey)
    } finally {
      client.end()
    }
  }

  /**
   * Inspect the host and install the plugin public key over one authenticated
   * connection. The add/update flow used to open one SSH handshake just to
   * probe `/etc` facts and another one just to append the key; both now share
   * the connection, halving the bootstrap latency and the server's auth log.
   */
  async probeAndInstallPublicKey(credentials, publicKey) {
    this.#assertActive()
    const startedAt = Date.now()
    const { client, fingerprint } = await this.openClient(credentials, this.store.settings)
    try {
      const facts = await inspectRemote(client)
      await this.#installKeyOnClient(client, publicKey)
      return { ...facts, fingerprint, latencyMs: Date.now() - startedAt }
    } finally {
      client.end()
    }
  }

  /** Get or create one live session for a workspace. */
  async ensure(workspace, options = {}) {
    this.#assertActive()
    const existing = this.sessions.get(workspace.id)
    if (existing?.status === 'connected' && existing.client !== undefined) return existing
    if (existing?.connectPromise !== null && existing?.connectPromise !== undefined) {
      await existing.connectPromise
      return this.sessions.get(workspace.id) ?? existing
    }
    const entry = existing && typeof existing === 'object'
      ? existing
      : { client: null, sftp: null, status: 'connecting', connectPromise: null, fingerprint: '' }
    this.sessions.set(workspace.id, entry)
    entry.status = 'connecting'
    entry.connectPromise = this.#open(workspace, entry, options)
    try {
      await entry.connectPromise
      return entry
    } catch (error) {
      const mapped = mapSshError(error)
      const current = this.sessions.get(workspace.id) === entry && entry.intentionalClose !== true
      if (current && isConnectionFailureCode(mapped.code)) this.reportConnectionLoss(workspace, mapped, entry)
      throw mapped
    } finally {
      entry.connectPromise = null
    }
  }

  /** Open a workspace connection. */
  async #open(workspace, entry, options = {}) {
    // A new connection may target a different host (after an edit) or a remote
    // whose directories changed while disconnected: re-validate directories.
    this.directories.delete(String(workspace.id))
    const credentials = {
      host: workspace.host,
      port: workspace.port,
      username: workspace.username,
      authType: workspace.authType,
      privateKeyPath: workspace.keyPath,
      password: workspace.password,
      passphrase: workspace.passphrase,
      expectedFingerprint: workspace.hostFingerprint,
    }
    entry.lossReported = false
    entry.intentionalClose = false
    const clientOptions = options.connectTimeoutMs === undefined
      ? this.store.settings
      : { ...this.store.settings, connectTimeoutMs: options.connectTimeoutMs }
    const { client, fingerprint } = await this.openClient(credentials, clientOptions)
    // The entry may have been disconnected or replaced while the handshake was
    // in flight (workspace removal, credentials edit, managed reconnect).
    // Never publish that stale client into the pool: close it and fail the
    // attempt instead of leaking a connection the caller can no longer reach.
    const superseded = entry.intentionalClose === true || this.sessions.get(workspace.id) !== entry
    if (this.disposed || superseded) {
      try {
        client.end()
        client.destroy()
      } catch {
        // ignore cleanup failures
      }
      if (this.disposed) {
        throw new RemoteWorkspaceError('plugin-reloaded', 'This remote workspace plugin instance was reloaded. Retry the request.', { status: 503 })
      }
      throw new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection attempt was superseded by a reconnect.', { status: 502 })
    }
    entry.client = client
    entry.status = 'connected'
    entry.fingerprint = fingerprint
    // Generation guard: a late close from a replaced client must not mark the
    // new connection closed.
    client.on('close', () => {
      if (entry.client !== client) return
      entry.client = null
      entry.sftp = null
      if (entry.intentionalClose === true) {
        entry.status = 'closed'
        return
      }
      this.reportConnectionLoss(workspace, new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection was closed.', { status: 502 }), entry)
    })
    client.on('error', error => {
      this.logger.warn?.(`[remote-dialog] SSH error for ${workspace.id}: ${messageOf(error)}`)
      if (entry.client !== client || entry.intentionalClose === true || this.disposed) return
      if (error?.fatal === true || error?.level === 'protocol' || error?.level === 'client-socket') {
        this.reportConnectionLoss(workspace, error, entry)
      }
    })
    const connectedAt = new Date().toISOString()
    if (workspace.ephemeral !== true) {
      const patch = workspace.hostFingerprint === ''
        ? { hostFingerprint: fingerprint, lastConnectedAt: connectedAt }
        : { lastConnectedAt: connectedAt }
      await this.store.update(workspace.id, patch).catch(() => {})
    }
    if (workspace.hostFingerprint === '') workspace.hostFingerprint = fingerprint
    if (workspace.ephemeral !== true) {
      try {
        this.onConnected?.(workspace)
      } catch (callbackError) {
        this.logger.warn?.(`[remote-dialog] connection-restored handler failed: ${messageOf(callbackError)}`)
      }
    }
    return entry
  }

  /** Drop one pooled connection (intentional: never reported as a connection loss). */
  disconnect(id) {
    this.directories.delete(String(id))
    const entry = this.sessions.get(String(id))
    if (entry === undefined) return
    this.sessions.delete(String(id))
    entry.intentionalClose = true
    entry.status = 'closed'
    try {
      entry.client?.end()
    } catch {
      // ignore
    }
    try {
      entry.client?.destroy()
    } catch {
      // ignore
    }
  }

  /** Close every pooled connection; safe to call twice (plugin reload cleanup). */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    const ids = [...this.sessions.keys()]
    for (const id of ids) this.disconnect(id)
    this.sessions.clear()
    this.directories.clear()
    if (ids.length > 0) this.logger.info?.(`[remote-dialog] closed ${ids.length} pooled SSH connection(s)`)
  }

  /** Get the SFTP subsystem for one workspace. */
  async sftpFor(workspace) {
    const entry = await this.ensure(workspace)
    if (entry.sftp !== null) return { entry, sftp: entry.sftp }
    if (entry.client === null) throw new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection is not available.', { status: 502 })
    if (entry.sftpPromise === undefined) {
      // Concurrent callers (parallel imports, tool + mention) must share one
      // SFTP subsystem open instead of launching one each.
      entry.sftpPromise = new Promise((resolve, reject) => {
        entry.client.sftp((error, sftp) => {
          entry.sftpPromise = undefined
          if (error) {
            reject(mapSshError(error, 'sftp'))
            return
          }
          entry.sftp = sftp
          sftp.on('close', () => {
            if (entry.sftp === sftp) entry.sftp = null
          })
          sftp.on('error', error => {
            this.logger.warn?.(`[remote-dialog] SFTP error for ${workspace.id}: ${messageOf(error)}`)
            if (entry.sftp === sftp) entry.sftp = null
          })
          resolve()
        })
      })
    }
    await entry.sftpPromise
    if (entry.sftp === null) throw new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection is not available.', { status: 502 })
    return { entry, sftp: entry.sftp }
  }

  /** Run `fn(sftp, entry)` with one channel-level retry; a dead transport rejects immediately. */
  async withSftp(workspace, fn) {
    let lastError
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let entry
      try {
        const opened = await this.sftpFor(workspace)
        entry = opened.entry
        const sftp = opened.sftp
        const client = entry.client
        return await new Promise((resolve, reject) => {
          let done = false
          function cleanup() {
            client?.removeListener('close', onClose)
            client?.removeListener('error', onError)
          }
          function onClose() {
            if (done) return
            done = true
            cleanup()
            reject(connectionLostError())
          }
          function onError(error) {
            if (done) return
            done = true
            cleanup()
            reject(error instanceof Error && error.connectionLost === true ? error : connectionLostError())
          }
          client?.once('close', onClose)
          client?.once('error', onError)
          Promise.resolve()
            .then(() => fn(sftp, entry))
            .then(value => {
              if (done) return
              done = true
              cleanup()
              resolve(value)
            }, error => {
              if (done) return
              done = true
              cleanup()
              reject(error)
            })
        })
      } catch (error) {
        lastError = error
        const mapped = mapSshError(error, 'sftp')
        if (mapped.code === 'ssh-disconnected') {
          // When `sftpFor`/`ensure` threw, it already reported the loss with
          // its own entry; only a session that failed after it was opened is
          // reported here.
          if (entry !== undefined) this.reportConnectionLoss(workspace, mapped, entry)
          throw mapped
        }
        if (mapped.code !== 'sftp-failed' && mapped.code !== 'sftp-error') throw mapped
        this.disconnect(workspace.id)
        await sleep(250)
      }
    }
    throw mapSshError(lastError, 'sftp')
  }

  /** Execute one command on a workspace. */
  async exec(workspace, command, options = {}) {
    const entry = await this.ensure(workspace)
    if (entry.client === null) throw new RemoteWorkspaceError('ssh-disconnected', 'The SSH connection is not available.', { status: 502 })
    try {
      return await execOnClient(entry.client, command, {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs ?? this.store.settings.commandTimeoutMs,
        maxBytes: options.maxBytes ?? this.store.settings.maxReadBytes,
      })
    } catch (error) {
      const mapped = mapSshError(error)
      if (mapped.connectionLost === true || mapped.code === 'ssh-disconnected') {
        this.reportConnectionLoss(workspace, mapped, entry)
      }
      throw mapped
    }
  }

  /** List one remote directory. */
  async list(workspace, remotePath) {
    return this.withSftp(workspace, async sftp => {
      const entries = await call(sftp, 'readdir', remotePath)
      return entries.map(entry => ({
        name: entry.filename,
        path: posixJoin(remotePath, entry.filename),
        type: entry.attrs?.isDirectory?.() ? 'directory' : entry.attrs?.isSymbolicLink?.() ? 'symlink' : 'file',
        size: Number(entry.attrs?.size ?? 0),
        mode: Number(entry.attrs?.mode ?? 0),
        mtime: Number(entry.attrs?.mtime ?? 0) * 1000,
      })).sort((left, right) => {
        if (left.type === 'directory' && right.type !== 'directory') return -1
        if (left.type !== 'directory' && right.type === 'directory') return 1
        return left.name.localeCompare(right.name)
      })
    })
  }

  /** Stat one remote path. */
  async stat(workspace, remotePath) {
    return this.withSftp(workspace, async sftp => {
      const attrs = await call(sftp, 'stat', remotePath)
      return {
        path: remotePath,
        type: attrs.isDirectory?.() ? 'directory' : attrs.isSymbolicLink?.() ? 'symlink' : 'file',
        size: Number(attrs.size ?? 0),
        mode: Number(attrs.mode ?? 0),
        mtime: Number(attrs.mtime ?? 0) * 1000,
      }
    })
  }

  /** Read one remote file. */
  async readFile(workspace, remotePath, maxBytes = this.store.settings.maxReadBytes) {
    return this.withSftp(workspace, async sftp => {
      const attrs = await call(sftp, 'stat', remotePath)
      if (attrs.isDirectory?.()) throw new RemoteWorkspaceError('not-a-file', 'The remote path is a directory.', { status: 400 })
      if (Number(attrs.size ?? 0) > maxBytes) throw new RemoteWorkspaceError('file-too-large', `The remote file exceeds ${maxBytes} bytes.`, { status: 413 })
      return await call(sftp, 'readFile', remotePath)
    })
  }

  /** Write bytes to one remote file, creating parent directories. */
  async writeFile(workspace, remotePath, data, options = {}) {
    const directory = path.posix.dirname(remotePath)
    await this.mkdirp(workspace, directory)
    try {
      return await this.withSftp(workspace, async sftp => {
        await call(sftp, 'writeFile', remotePath, data, options)
        return true
      })
    } catch (error) {
      // A cached directory can have been removed remotely since it was created.
      // Forget the cache, recreate the parent and retry the write once.
      if (!(error instanceof RemoteWorkspaceError) || error.code !== 'not-found') throw error
      this.directories.delete(String(workspace.id))
      await this.mkdirp(workspace, directory)
      return await this.withSftp(workspace, async sftp => {
        await call(sftp, 'writeFile', remotePath, data, options)
        return true
      })
    }
  }

  /** Create a remote directory recursively. */
  async mkdirp(workspace, remotePath) {
    const normalized = normalizePosix(remotePath)
    if (normalized === '/' || normalized === '.') return
    const id = String(workspace.id)
    let created = this.directories.get(id)
    if (created === undefined) {
      created = new Set()
      this.directories.set(id, created)
    }
    const parts = normalized.split('/').filter(Boolean)
    const prefixes = []
    let current = normalized.startsWith('/') ? '' : '.'
    for (const part of parts) {
      current = current === '' ? `/${part}` : current === '.' ? part : `${current}/${part}`
      prefixes.push(current)
    }
    if (!created.has(normalized)) {
      // Common case: the whole target already exists (for example the `.dsh`
      // tree after a reconnect). One stat avoids a failed mkdir + stat for
      // every ancestor directory.
      let existing = null
      try {
        existing = await this.stat(workspace, normalized)
      } catch (error) {
        // Only a missing target means "create it below"; a dead transport or
        // permission failure must propagate instead of spawning one attempt
        // per path segment.
        if (error?.code !== 'not-found') throw error
      }
      if (existing?.type === 'directory') {
        for (const prefix of prefixes) created.add(prefix)
        return
      }
    }
    for (const current of prefixes) {
      if (created.has(current)) continue
      try {
        await this.withSftp(workspace, async sftp => {
          await call(sftp, 'mkdir', current, { mode: 0o755 })
        })
        created.add(current)
      } catch (error) {
        const mapped = mapSshError(error, 'sftp')
        if (mapped.code === 'already-exists' || mapped.code === 'sftp-error' || mapped.code === 'sftp-failure') {
          // Existing directory or race; verify below.
          const info = await this.stat(workspace, current).catch(() => null)
          if (info?.type === 'directory') {
            created.add(current)
            continue
          }
        }
        if (mapped.code !== 'already-exists') throw mapped
      }
    }
  }

  /** Remove a remote file or directory. */
  async remove(workspace, remotePath, options = {}) {
    const info = await this.stat(workspace, remotePath)
    const removed = await this.withSftp(workspace, async sftp => {
      if (info.type === 'directory') {
        if (options.recursive !== true) {
          const entries = await call(sftp, 'readdir', remotePath).catch(() => [])
          if (entries.length > 0) throw new RemoteWorkspaceError('directory-not-empty', 'The remote directory is not empty.', { status: 409 })
        }
        await call(sftp, 'rmdir', remotePath)
      } else {
        await call(sftp, 'unlink', remotePath)
      }
      return true
    })
    // The removed path (and anything below it) is no longer a known directory.
    this.directories.delete(String(workspace.id))
    return removed
  }

  /** Rename or move one remote path. */
  async rename(workspace, from, to) {
    await this.mkdirp(workspace, path.posix.dirname(to))
    const renamed = await this.withSftp(workspace, async sftp => {
      await call(sftp, 'rename', from, to)
      return true
    })
    this.directories.delete(String(workspace.id))
    return renamed
  }

  /** Read one remote file into a local file. */
  async download(workspace, remotePath, localPath) {
    const data = await this.readFile(workspace, remotePath, 64 * 1024 * 1024)
    await fs.mkdir(path.dirname(localPath), { recursive: true })
    await fs.writeFile(localPath, data)
    return { localPath, bytes: data.length }
  }

  /** Upload one local file to a remote path. */
  async upload(workspace, localPath, remotePath) {
    const data = await fs.readFile(localPath)
    await this.writeFile(workspace, remotePath, data)
    return { remotePath, bytes: data.length }
  }
}
