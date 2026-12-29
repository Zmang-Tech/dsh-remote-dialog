/**
 * Detect and repair duplicate local session artefacts.
 *
 * DSH's JSONL session store lists every project directory and rejects a
 * session id that appears under two project keys, e.g.
 *
 *   duplicate JSONL session id "session-..." appears in multiple project directories
 *
 * `WorkspaceRegistry` initialises through that listing, so a duplicate left by
 * a remove + re-add (a new placeholder path plus the same remote `.dsh` logs)
 * makes the workspace services fail permanently: every local or remote
 * workspace create then answers `gateway/service-unavailable`.
 *
 * The helpers here never delete data: extra copies are moved to the plugin's
 * quarantine directory, and the original `workspace.json` is backed up before
 * duplicate session claims are removed from it.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { decodeSegment, encodeSegment, projectKey, writeJsonAtomic } from './util.js'

const SESSION_FILE = /^session\.v\d+\.jsonl(?:\.zstd)?$/u

/** Project key for a placeholder path; '' when the path cannot form one. */
export function projectOfWorkspacePath(value) {
  try {
    return projectKey(String(value ?? ''))
  } catch {
    return ''
  }
}

/** List one artefact directory per project for every locally stored session id. */
export async function scanSessionArtifacts(sessionsRoot) {
  const result = []
  let projects
  try {
    projects = await fs.readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return result
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const projectDir = path.join(sessionsRoot, project.name)
    let sessions
    try {
      sessions = await fs.readdir(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const sessionId = decodeSegment(session.name)
      if (sessionId === '' || encodeSegment(sessionId) !== session.name) continue
      const dir = path.join(projectDir, session.name)
      let files
      try {
        files = await fs.readdir(dir)
      } catch {
        continue
      }
      const artifacts = files.filter(name => SESSION_FILE.test(name))
      if (artifacts.length === 0) continue
      let mtimeMs = 0
      for (const file of artifacts) {
        try {
          mtimeMs = Math.max(mtimeMs, (await fs.stat(path.join(dir, file))).mtimeMs)
        } catch {
          // A vanished file just contributes no timestamp.
        }
      }
      result.push({ sessionId, project: project.name, dir, files: artifacts, mtimeMs })
    }
  }
  return result
}

/**
 * Resolve the main directory of one stored workspace record.
 *
 * Workspace domain version 3 keeps directories in the default environment
 * record (`resources[0].path`); the workspace record itself names no
 * directory. Older payloads stored `record.path` directly. A version 2
 * workspace.json can still be on disk when repair runs before the registry
 * migrates it, so both forms have to resolve.
 */
function workspaceDirectoryOf(record, environments) {
  if (record === null || typeof record !== 'object') return undefined
  const environmentId = record.defaultEnvironmentId
  if (typeof environmentId === 'string' && environmentId !== ''
    && environments !== null && typeof environments === 'object') {
    const environment = environments[environmentId]
    const resources = environment?.resources
    const main = Array.isArray(resources) ? resources[0] : undefined
    if (main !== null && typeof main === 'object' && typeof main.path === 'string' && main.path !== '') return main.path
  }
  return typeof record.path === 'string' && record.path !== '' ? record.path : undefined
}

/** Read `workspace.json` and index its session claims by session id. */
export async function readWorkspaceClaims(workspaceFile) {
  try {
    const raw = await fs.readFile(workspaceFile, 'utf8')
    const doc = JSON.parse(raw)
    const table = doc?.tables?.workspaces
    if (table === null || typeof table !== 'object' || Array.isArray(table)) {
      return { doc: undefined, claims: new Map() }
    }
    const environments = doc?.tables?.environments
    const claims = new Map()
    for (const [workspaceId, record] of Object.entries(table)) {
      const ids = Array.isArray(record?.sessionIds) ? record.sessionIds : []
      const workspacePath = workspaceDirectoryOf(record, environments)
      for (const sessionId of ids) {
        if (typeof sessionId !== 'string' || sessionId === '') continue
        const list = claims.get(sessionId) ?? []
        list.push({ workspaceId, path: workspacePath })
        claims.set(sessionId, list)
      }
    }
    return { doc, claims }
  } catch {
    return { doc: undefined, claims: new Map() }
  }
}

function duplicateArtifacts(artifacts) {
  const grouped = new Map()
  for (const artifact of artifacts) {
    const list = grouped.get(artifact.sessionId) ?? []
    list.push(artifact)
    grouped.set(artifact.sessionId, list)
  }
  return [...grouped.values()].filter(list => list.length > 1)
}

/** Summarize duplicate session artefacts and duplicate workspace claims. */
export async function scanSessionHealth({ sessionsRoot, workspaceFile }) {
  const artifacts = await scanSessionArtifacts(sessionsRoot)
  const duplicateGroups = duplicateArtifacts(artifacts)
  const { claims } = workspaceFile === undefined ? { claims: new Map() } : await readWorkspaceClaims(workspaceFile)
  const duplicateClaims = []
  for (const [sessionId, list] of claims) {
    if (list.length > 1) duplicateClaims.push({ sessionId, workspaces: list })
  }
  return {
    duplicateSessions: duplicateGroups.map(group => ({
      sessionId: group[0].sessionId,
      projects: group.map(item => item.project),
      directories: group.map(item => item.dir),
    })),
    duplicateClaims,
    healthy: duplicateGroups.length === 0 && duplicateClaims.length === 0,
  }
}

/** Move one directory into quarantine, copying across devices when rename fails. */
async function quarantineDirectory(source, destination) {
  await fs.mkdir(path.dirname(destination), { recursive: true })
  try {
    await fs.rename(source, destination)
  } catch {
    await fs.cp(source, destination, { recursive: true })
    await fs.rm(source, { recursive: true, force: true })
  }
}

/**
 * Quarantine duplicate session artefacts, keeping the copy that belongs to the
 * most relevant current workspace, and remove duplicate session claims from
 * `workspace.json`. Safe to call when healthy (it is then a no-op).
 *
 * @param {{
 *   sessionsRoot: string,
 *   workspaceFile?: string,
 *   quarantineRoot: string,
 *   preferredProjects?: string[],
 *   now?: number,
 * }} options
 */
export async function repairSessionConflicts(options) {
  const { sessionsRoot, workspaceFile } = options
  const now = options.now ?? Date.now()
  const fallbackQuarantine = path.join(path.dirname(sessionsRoot), 'remote-dialog', 'quarantine')
  const quarantineBase = path.join(options.quarantineRoot ?? fallbackQuarantine, new Date(now).toISOString().replace(/[:.]/gu, '-'))
  const artifacts = await scanSessionArtifacts(sessionsRoot)
  const duplicateGroups = duplicateArtifacts(artifacts)
  const workspaceInfo = workspaceFile === undefined
    ? { doc: undefined, claims: new Map() }
    : await readWorkspaceClaims(workspaceFile)

  const preferred = (options.preferredProjects ?? []).filter(item => typeof item === 'string' && item !== '')
  const rankOf = project => {
    const index = preferred.indexOf(project)
    return index < 0 ? Number.MAX_SAFE_INTEGER : index
  }

  const moved = []
  const kept = []
  const keptProject = new Map()
  for (const group of duplicateGroups) {
    const order = [...group].sort((left, right) => rankOf(left.project) - rankOf(right.project) || right.mtimeMs - left.mtimeMs)
    // A workspace claim is the strongest evidence of which copy is in use.
    // Without one, fall back to the most recently updated workspace's project.
    const claims = workspaceInfo.claims.get(group[0].sessionId) ?? []
    const keeper = (claims.length > 0
      ? order.find(artifact => claims.some(claim => projectOfWorkspacePath(claim.path) === artifact.project))
      : undefined) ?? order[0]
    keptProject.set(keeper.sessionId, keeper.project)
    kept.push({ sessionId: keeper.sessionId, project: keeper.project, directory: keeper.dir })
    for (const artifact of order) {
      if (artifact === keeper) continue
      const destination = path.join(quarantineBase, 'sessions', artifact.project, path.basename(artifact.dir))
      await quarantineDirectory(artifact.dir, destination)
      moved.push({ sessionId: artifact.sessionId, from: artifact.dir, to: destination })
    }
  }

  let claimsRepaired = 0
  let claimsBackup
  if (workspaceInfo.doc !== undefined && workspaceInfo.claims.size > 0) {
    const table = workspaceInfo.doc?.tables?.workspaces
    const removed = []
    for (const [sessionId, list] of workspaceInfo.claims) {
      if (list.length <= 1) continue
      const keeperProject = keptProject.get(sessionId)
      let winner = keeperProject === undefined
        ? undefined
        : list.find(claim => projectOfWorkspacePath(claim.path) === keeperProject)
      if (winner === undefined) {
        winner = [...list].sort((left, right) => rankOf(projectOfWorkspacePath(left.path)) - rankOf(projectOfWorkspacePath(right.path)))[0]
      }
      for (const claim of list) {
        if (claim.workspaceId === winner.workspaceId) continue
        const record = table?.[claim.workspaceId]
        if (record === undefined || !Array.isArray(record.sessionIds)) continue
        const before = record.sessionIds.length
        record.sessionIds = record.sessionIds.filter(id => id !== sessionId)
        if (record.sessionIds.length !== before) {
          removed.push({ sessionId, workspaceId: claim.workspaceId })
          claimsRepaired += 1
        }
      }
    }
    if (claimsRepaired > 0) {
      await fs.mkdir(quarantineBase, { recursive: true })
      claimsBackup = path.join(quarantineBase, 'workspace.json')
      await fs.copyFile(workspaceFile, claimsBackup)
      await writeJsonAtomic(workspaceFile, workspaceInfo.doc)
    }
  }

  const healthy = moved.length === 0 && claimsRepaired === 0
  return {
    repaired: !healthy,
    moved,
    kept,
    claimsRepaired,
    claimsBackup,
    quarantineDirectory: healthy ? undefined : quarantineBase,
    restartRequired: !healthy,
  }
}
