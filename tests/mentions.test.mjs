/**
 * Regression tests for the remote @ completion semantics.
 *
 * These mirror the shipped local file search: a query with a slash lists one
 * directory (filtered by the fragment after the last slash), a slashless query
 * searches the workspace, candidate paths stay relative to the workspace root,
 * and a picked directory keeps drilling into the next level.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MENTION_EXCLUDED_DIRECTORIES,
  MENTION_MAX_RESULTS,
  listingBlocked,
  mentionCandidate,
  mentionableEntry,
  planMentionQuery,
  rankMentionCandidates,
  visibleForSearch,
  visibleInListing,
} from '../lib/mentions.js'

const ROOT = '/root/RobotChatSystem'

test('an empty query lists the workspace root', () => {
  const plan = planMentionQuery('', ROOT)
  assert.deepEqual(plan, { mode: 'list', display: '', fragment: '', directory: ROOT, blocked: false })
})

test('a trailing slash lists that directory, so drilling keeps working', () => {
  const plan = planMentionQuery('source_codes/', ROOT)
  assert.equal(plan.mode, 'list')
  assert.equal(plan.display, 'source_codes/')
  assert.equal(plan.fragment, '')
  assert.equal(plan.directory, `${ROOT}/source_codes`)
  assert.equal(listingBlocked(plan), false)
})

test('a nested path lists the deepest directory behind the fragment', () => {
  const plan = planMentionQuery('src/util/helpers', ROOT)
  assert.equal(plan.mode, 'list')
  assert.equal(plan.display, 'src/util/')
  assert.equal(plan.fragment, 'helpers')
  assert.equal(plan.directory, `${ROOT}/src/util`)
})

test('a slashless query searches the workspace tree', () => {
  assert.deepEqual(planMentionQuery('main', ROOT), { mode: 'search', query: 'main' })
})

test('backslashes normalize to the slash grammar', () => {
  const plan = planMentionQuery('src\\ma', ROOT)
  assert.equal(plan.mode, 'list')
  assert.equal(plan.display, 'src/')
  assert.equal(plan.fragment, 'ma')
  assert.equal(plan.directory, `${ROOT}/src`)
})

test('absolute spellings inside the workspace become relative display paths', () => {
  const plan = planMentionQuery('/root/RobotChatSystem/source_codes/', ROOT)
  assert.equal(plan.mode, 'list')
  assert.equal(plan.display, 'source_codes/')
  assert.equal(plan.directory, `${ROOT}/source_codes`)
  assert.equal(listingBlocked(plan), false)
})

test('the absolute workspace root itself lists the root', () => {
  const plan = planMentionQuery('/root/RobotChatSystem/', ROOT)
  assert.equal(plan.mode, 'list')
  assert.equal(plan.display, '')
  assert.equal(plan.directory, ROOT)
  assert.equal(listingBlocked(plan), false)
})

test('absolute paths outside the workspace are refused like the local source', () => {
  const plan = planMentionQuery('/root/other/', ROOT)
  assert.equal(plan.mode, 'list')
  assert.equal(listingBlocked(plan), true)
})

test('parent traversal and excluded directories are refused', () => {
  assert.equal(listingBlocked(planMentionQuery('../etc/', ROOT)), true)
  assert.equal(listingBlocked(planMentionQuery('node_modules/', ROOT)), true)
  assert.equal(listingBlocked(planMentionQuery('src/node_modules/', ROOT)), true)
  assert.equal(listingBlocked(planMentionQuery('src/.git/', ROOT)), true)
})

test('every shipped excluded directory is refused', () => {
  for (const name of MENTION_EXCLUDED_DIRECTORIES) {
    assert.equal(listingBlocked(planMentionQuery(`${name}/`, ROOT)), true, name)
  }
})

test('listing entries become relative candidate paths', () => {
  assert.deepEqual(mentionCandidate('source_codes/', { name: 'main.py', type: 'file' }), {
    path: 'source_codes/main.py',
    kind: 'file',
  })
  assert.deepEqual(mentionCandidate('', { name: 'configs', type: 'directory' }), {
    path: 'configs',
    kind: 'directory',
  })
})

test('hidden entries stay hidden unless the fragment asks for them', () => {
  assert.equal(visibleInListing('.musa_shim', ''), false)
  assert.equal(visibleInListing('.musa_shim', '.mus'), true)
  assert.equal(visibleInListing('configs', ''), true)
})

test('excluded directories are not offered in a listing', () => {
  assert.equal(mentionableEntry({ name: 'node_modules', type: 'directory' }, ''), false)
  assert.equal(mentionableEntry({ name: 'dist', type: 'directory' }, ''), false)
  assert.equal(mentionableEntry({ name: 'src', type: 'directory' }, ''), true)
  assert.equal(mentionableEntry({ name: 'node_modules', type: 'file' }, ''), true)
  assert.equal(mentionableEntry({ name: '.git', type: 'directory' }, ''), false)
})

test('global search hides dot paths unless the query opts in', () => {
  assert.equal(visibleForSearch('src/main.ts', 'main'), true)
  assert.equal(visibleForSearch('.config/app.json', 'config'), false)
  assert.equal(visibleForSearch('src/.hidden/app.ts', 'hidden'), false)
  assert.equal(visibleForSearch('.config/app.json', '.config'), true)
  assert.equal(visibleForSearch('src/.hidden/app.ts', 'src/.hidden'), true)
})

test('ranking follows the shipped tiers: exact name, prefix, substring, then path', () => {
  const candidates = [
    { path: 'other/source', kind: 'file' },
    { path: 'source_codes/main.py', kind: 'file' },
    { path: 'source_codes', kind: 'directory' },
    { path: 'src/source.ts', kind: 'file' },
  ]
  const ranked = rankMentionCandidates(candidates, 'source')
  assert.deepEqual(ranked.map(candidate => candidate.path), [
    'other/source',
    'source_codes',
    'src/source.ts',
    'source_codes/main.py',
  ])
})

test('ranking ranks directory rows ahead of files at equal match strength', () => {
  const ranked = rankMentionCandidates([
    { path: 'src', kind: 'file' },
    { path: 'src', kind: 'directory' },
  ], 'src')
  assert.equal(ranked[0].kind, 'directory')
})

test('ranking caps results at the shipped local default', () => {
  const many = Array.from({ length: 40 }, (_, index) => ({ path: `file-${String(index).padStart(2, '0')}.ts`, kind: 'file' }))
  const ranked = rankMentionCandidates(many, 'file-')
  assert.equal(ranked.length, MENTION_MAX_RESULTS)
  assert.equal(MENTION_MAX_RESULTS, 20)
})

test('ranking accepts a custom limit and subsequence matches', () => {
  const ranked = rankMentionCandidates([
    { path: 'a/main.ts', kind: 'file' },
    { path: 'src/module/index.ts', kind: 'file' },
    { path: 'README.md', kind: 'file' },
  ], 'mts', 2)
  assert.equal(ranked.length, 2)
  assert.ok(ranked.some(candidate => candidate.path === 'a/main.ts'))
})
