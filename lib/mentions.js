/** Remote `@` completion semantics, mirroring the shipped local file search.
 *
 * The browser half formats rows and picks exactly like the local reference
 * source: a query with a slash lists one directory (path text before the last
 * slash) filtered by the fragment after it, while a slashless query ranks the
 * workspace index. Candidate paths stay relative to the remote workspace root
 * so mentions read like local ones (`@src/main.ts`, not `@/root/src/main.ts`).
 */

import { normalizePosix, posixJoin } from './util.js'

/** Maximum candidates returned for one query, matching the shipped default. */
export const MENTION_MAX_RESULTS = 20

/** Directory basenames never offered or traversed, matching the shipped search. */
export const MENTION_EXCLUDED_DIRECTORIES = [
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.gradle',
]

const excluded = new Set(MENTION_EXCLUDED_DIRECTORIES)

/** Normalize one query to the `/`-separated spelling the grammar produces. */
function normalizeQuery(raw) {
  return String(raw ?? '').replaceAll('\\', '/')
}

/** The workspace root without a trailing slash (except a root `/`). */
function normalizedRoot(workspaceRoot) {
  const root = normalizePosix(String(workspaceRoot ?? '/'))
  return root.length > 1 ? root.replace(/\/+$/u, '') : root
}

/**
 * Plan what one `@` query means.
 *
 * Mirrors the shipped local search: a query with a slash lists the directory
 * before its last slash, everything else is a workspace search. Absolute
 * spellings inside the remote workspace become relative display paths; paths
 * that climb out of the workspace are refused, exactly like the local source.
 * @param rawQuery - path text following `@` or `@"`.
 * @param workspaceRoot - the remote workspace root (absolute remote path).
 * @returns the listing plan or the search plan.
 */
export function planMentionQuery(rawQuery, workspaceRoot) {
  const query = normalizeQuery(rawQuery)
  const root = normalizedRoot(workspaceRoot)
  const rootPrefix = root === '/' ? '/' : `${root}/`
  if (query === '') {
    return { mode: 'list', display: '', fragment: '', directory: root, blocked: false }
  }
  const slash = query.lastIndexOf('/')
  if (slash < 0) return { mode: 'search', query }
  let display = query.slice(0, slash + 1)
  const fragment = query.slice(slash + 1)
  if (display.startsWith('/')) {
    if (display === rootPrefix) display = ''
    else if (display.startsWith(rootPrefix)) display = display.slice(rootPrefix.length)
    else return { mode: 'list', display, fragment, directory: null, blocked: true }
  }
  const segments = display.split('/').filter(segment => segment !== '')
  if (segments.includes('..')) return { mode: 'list', display, fragment, directory: null, blocked: true }
  const excludedSegment = segments.some(segment => excluded.has(segment))
  return {
    mode: 'list',
    display,
    fragment,
    directory: display === '' ? root : posixJoin(root, display),
    blocked: excludedSegment,
  }
}

/** Project one directory entry from a listing into a candidate path. */
export function mentionCandidate(displayDirectory, entry) {
  return { path: `${displayDirectory}${entry.name}`, kind: entry.type === 'directory' ? 'directory' : 'file' }
}

/** Whether a candidate survives the hidden-name policy of a directory listing. */
export function visibleInListing(name, fragment) {
  return !(name.startsWith('.') && !String(fragment).startsWith('.'))
}

/** Whether one listed entry is offered at all (hidden names and excluded directories dropped). */
export function mentionableEntry(entry, fragment) {
  if (!visibleInListing(entry.name, fragment)) return false
  return !(entry.type === 'directory' && excluded.has(entry.name))
}

/** Whether a candidate survives the hidden-segment policy of a global search. */
export function visibleForSearch(path, query) {
  if (query.startsWith('.') || query.includes('/.')) return true
  return !path.split('/').some(segment => segment.startsWith('.'))
}

/** Scalar score of one candidate against the fragment, `undefined` when it does not match. */
function scoreCandidate(candidate, query) {
  if (query === '') return 0
  const path = candidate.path.toLowerCase()
  const name = path.slice(path.lastIndexOf('/') + 1)
  const needle = query.toLowerCase()
  const directoryBonus = candidate.kind === 'directory' ? 25 : 0
  if (name === needle) return 1000 + directoryBonus
  if (name.startsWith(needle)) return 900 + directoryBonus
  if (name.includes(needle)) return 700 + directoryBonus
  if (path.includes(needle)) return 500 + directoryBonus
  const subsequence = subsequenceScore(path, needle)
  return subsequence === undefined ? undefined : 300 + subsequence + directoryBonus
}

/** Subsequence score used only after the substring tiers miss. */
function subsequenceScore(target, query) {
  let targetIndex = 0
  let gap = 0
  for (const character of query) {
    const found = target.indexOf(character, targetIndex)
    if (found < 0) return undefined
    gap += found - targetIndex
    targetIndex = found + 1
  }
  return Math.max(0, 100 - gap)
}

/** Directory rows rank before files at equal score. */
function kindRank(kind) {
  return kind === 'directory' ? 0 : 1
}

/** Deterministic text comparison, matching the shipped ordering. */
function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Rank candidates for one fragment and keep the best `limit`.
 * @param candidates - candidate paths to rank.
 * @param query - the fragment after the last slash, or the whole search query.
 * @param limit - maximum results.
 * @returns ranked candidates, best first.
 */
export function rankMentionCandidates(candidates, query, limit = MENTION_MAX_RESULTS) {
  const ranked = []
  for (const candidate of candidates) {
    const score = scoreCandidate(candidate, query)
    if (score !== undefined) ranked.push({ candidate, score })
  }
  ranked.sort((left, right) =>
    right.score - left.score
    || kindRank(left.candidate.kind) - kindRank(right.candidate.kind)
    || (query === '' ? 0 : left.candidate.path.length - right.candidate.path.length)
    || compareText(left.candidate.path, right.candidate.path),
  )
  return ranked.slice(0, limit).map(entry => entry.candidate)
}

/** Whether a directory listing should be skipped entirely (excluded segment). */
export function listingBlocked(plan) {
  return plan.blocked === true || plan.directory === null
}
