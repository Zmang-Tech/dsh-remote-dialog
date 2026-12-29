/**
 * Host tool guard tests for DSH 0.4: local file/shell tools exposed by 0.4
 * (read_image, str_replace_editor, terminal_*, document_*) must be refused in a
 * remote Session with a corrective message and a well-formed ToolErrorInfo.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

function makeHarness(services) {
  const disposers = []
  const guards = []
  const sections = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get(name) { return services[name] },
    effect(fn) {
      const result = fn()
      if (typeof result === 'function') disposers.push(result)
      return result
    },
    inject(names, callback) {
      const child = { ...ctx }
      for (const name of names) {
        if (name === 'tools') {
          child.tools = {
            register: () => () => {},
            guard: guard => { guards.push(guard); return () => {} },
          }
        } else if (name === 'systemPrompt') {
          child.systemPrompt = {
            section: section => { sections.push(section); return () => {} },
            getSectionOrder: () => 0,
          }
        } else if (services[name] !== undefined) {
          child[name] = services[name]
        } else {
          return () => {}
        }
      }
      callback(child)
      return () => {}
    },
    on() { return () => {} },
    connection: { fetch: { register: () => () => {} } },
  }
  return {
    ctx, guards, sections,
    dispose() {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* ignore */ }
      }
    },
  }
}

test('the local tool guard covers DSH 0.4 host-only tools and reports structured info', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rd-guard-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  })
  const localPath = path.join(home, 'remote-dialog', 'workspaces', 'rw_guard')
  await fs.mkdir(localPath, { recursive: true })
  await fs.writeFile(path.join(home, 'remote-dialog', 'workspaces.json'), JSON.stringify({
    version: 1,
    settings: {},
    workspaces: [{
      id: 'rw_guard', host: '127.0.0.1', port: 1, username: 'root', authType: 'privateKey',
      remotePath: '/srv/app', localPath, keyPath: 'C:/keys/id_ed25519', hostFingerprint: '',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }],
  }))
  const remoteSession = { id: 'session-remote', header: { cwd: localPath } }
  const localSession = { id: 'session-local', header: { cwd: path.join(home, 'local') } }
  const sessions = new Map([[remoteSession.id, remoteSession], [localSession.id, localSession]])
  const services = {
    agents: { list: () => [] },
    sessions: { get: id => sessions.get(id), list: () => [...sessions.values()] },
    dshHomePath: (...segments) => path.join(home, ...segments),
  }
  const harness = makeHarness(services)
  await apply(harness.ctx)
  try {
    assert.equal(harness.guards.length, 1)
    const guard = harness.guards[0]
    const denied = [
      'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh',
      'read_image', 'str_replace_editor',
      'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
      'document_render', 'document_convert', 'document_recalculate',
    ]
    for (const name of denied) {
      const denial = guard({ name, agent: { id: remoteSession.id } })
      assert.ok(denial, `${name} is denied in a remote Session`)
      assert.match(denial.reason, /remote_workspace/)
      assert.deepEqual(denial.info, { name: 'RemoteWorkspaceLocalToolDisabledError', code: 'REMOTE_WORKSPACE_LOCAL_TOOL_DISABLED' })
    }
    for (const name of ['remote_workspace', 'web_search', 'subagent', 'question']) {
      assert.equal(guard({ name, agent: { id: remoteSession.id } }), undefined, `${name} stays allowed`)
    }
    for (const name of ['read_image', 'terminal_open', 'document_render']) {
      assert.equal(guard({ name, agent: { id: localSession.id } }), undefined, `${name} is allowed for a local Session`)
    }
    assert.equal(guard({ name: 'read_image' }), undefined, 'no agent leaves the call to the tool registry')
    assert.equal(harness.sections.length, 1)
    assert.match(harness.sections[0].text({ session: remoteSession }), /read_image/)
    assert.equal(harness.sections[0].text({ session: localSession }), '')
  } finally {
    harness.dispose()
  }
})
