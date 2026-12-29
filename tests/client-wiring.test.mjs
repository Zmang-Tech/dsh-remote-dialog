/**
 * Client wiring tests: the browser half must register both composer-dock
 * entries (the remote badge and the connection notice), the @ mention source,
 * and both locale dictionaries without one conflict unpacking the others.
 *
 * client.js is a browser module (`window.__ModuleLoader__.load`), so these tests
 * evaluate it in a vm sandbox with a tiny React and slot stubs.
 *
 * DSH 0.4.0-rc.1 surface covered here:
 * - the three Workspace picker directory-flow holes are shadowed at priority
 *   -100; the fourth hole (workspace.dialogs.directoryFlow, the Edit workspace
 *   dialog's "Add folder") is deliberately not occupied;
 * - session-scoped composer dock entries receive sessionId directly;
 * - the @ source matches the InputTriggerSource contract (candidates/header/
 *   onPick/openReference/codec);
 * - the manifest's dsh.client.inject list carries the moved
 *   @deepseek-ai/dsh-client-input-trigger service package;
 * - the browser module registers its factory under the package name.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const SOURCE = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const COMPOSER = 'conversation.composer.dock'
const DIRECTORY_FLOWS = [
  'sidebar.workspaces.directoryFlow',
  'conversation.hero.workspace.directoryFlow',
  'workspace.picker.directoryFlow',
]
const DIALOGS_FLOW = 'workspace.dialogs.directoryFlow'
/** Packages the browser half needs in dsh.client.inject for DSH 0.4. */
const REQUIRED_CLIENT_INJECT = [
  '@deepseek-ai/dsh-client-input-trigger',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-ui-input-trigger',
  '@deepseek-ai/dsh-client-ui-sidebar',
  '@deepseek-ai/dsh-client-ui-workspace',
]

/** Convert a VM-realm value to a plain value so strict deep equality checks structure, not realm prototypes. */
const plain = value => JSON.parse(JSON.stringify(value))

function loadDefinition() {
  let definition
  const warnings = []
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    console: {
      warn: (...args) => warnings.push(args.map(String).join(' ')),
      error: () => {},
      log: () => {},
    },
    fetch: async () => { throw new Error('client wiring must not fetch during registration') },
    encodeURIComponent, decodeURIComponent,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'dsh-remote-dialog/client.js' })
  return { definition, warnings, sandbox }
}

function reactStub() {
  return {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: initial => ({ current: initial }),
    useCallback: fn => fn,
  }
}

function createContext({ failId } = {}) {
  const records = { effects: [], injected: [], registrations: [], sources: [], locales: [], disposed: [] }
  const disposers = []
  const ctx = {
    effect(fn, label) {
      records.effects.push(label)
      const returned = fn()
      if (typeof returned === 'function') disposers.push(returned)
      else if (returned && typeof returned.dispose === 'function') disposers.push(() => returned.dispose())
      return returned
    },
    locale: {
      register(namespace, dictionaries) {
        records.locales.push({ namespace, dictionaries })
        return () => {}
      },
      bind(namespace) {
        return key => `${namespace}:${key}`
      },
    },
    slots: {
      inject(hole, callback) {
        records.injected.push(hole)
        return callback()
      },
      register(definition, renderer) {
        // Only fail the requested composer conflict; an absent failId must not
        // turn every id-less directory-flow registration into a conflict.
        if (failId !== undefined && definition.id === failId) throw new Error(`slot conflict: ${definition.id}`)
        records.registrations.push({ definition, renderer })
        return () => { records.disposed.push(definition.id ?? definition.name) }
      },
    },
    inputTriggers: {
      registerSource(source) {
        records.sources.push(source)
        return () => {}
      },
    },
  }
  return { ctx, records, disposers }
}

function applyPlugin(options = {}) {
  const { definition, warnings, sandbox } = loadDefinition()
  const plugin = definition.factory(name => {
    if (name === 'react') return reactStub()
    throw new Error(`unexpected require: ${name}`)
  })
  const { ctx, records, disposers } = createContext(options)
  plugin.apply(ctx)
  return { definition, plugin, records, disposers, warnings, ctx, sandbox }
}

test('the client module registers the badge, the connection notice and the @ source', () => {
  const { definition, plugin, records } = applyPlugin()
  assert.equal(definition.id, 'dsh-remote-dialog')
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'inputTriggers'])
  assert.ok(records.injected.includes(COMPOSER))
  for (const hole of DIRECTORY_FLOWS) {
    assert.ok(records.injected.includes(hole), `directory flow hole ${hole}`)
  }
  assert.equal(records.locales.length, 1)
  assert.equal(records.locales[0].namespace, 'remoteDialog')
  assert.deepEqual(Object.keys(records.locales[0].dictionaries).sort(), ['en', 'zh'])
  const zh = records.locales[0].dictionaries.zh
  const en = records.locales[0].dictionaries.en
  assert.equal(zh.reconnectRequired, '远程连接已断开，请重新链接')
  assert.equal(zh.reconnect, '重新链接')
  assert.match(zh.reconnecting, /正在重新连接/)
  assert.equal(en.reconnectRequired, 'Remote connection lost. Please reconnect.')
  assert.equal(en.reconnect, 'Reconnect')

  const badge = records.registrations.find(entry => entry.definition.id === 'remote-dialog-badge')
  assert.ok(badge, 'badge registered')
  assert.equal(badge.definition.name, COMPOSER)
  assert.equal(badge.definition.order, 40)
  // 0.4 session-scoped slots deliver sessionId directly as a standard prop.
  const badgeElement = badge.renderer({ sessionId: 's1' })
  assert.equal(badgeElement.type.name, 'RemoteSessionBadge')
  assert.equal(badgeElement.props.sessionId, 's1')
  // The legacy nested session fallback stays harmless when both are present.
  assert.equal(badge.renderer({ sessionId: 'direct', session: { sessionId: 'nested' } }).props.sessionId, 'direct')
  assert.equal(badge.renderer({ session: { sessionId: 's1b' } }).props.sessionId, 's1b')

  const notice = records.registrations.find(entry => entry.definition.id === 'remote-dialog-connection')
  assert.ok(notice, 'connection notice registered')
  assert.equal(notice.definition.name, COMPOSER)
  assert.equal(notice.definition.order, 30)
  const noticeElement = notice.renderer({ session: { sessionId: 's2' } })
  assert.equal(noticeElement.type.name, 'RemoteConnectionNotice')
  assert.equal(noticeElement.props.sessionId, 's2')
  assert.equal(typeof noticeElement.props.t, 'function')
  assert.equal(noticeElement.props.t('reconnect'), 'remoteDialog:reconnect')
  assert.equal(notice.renderer({ sessionId: 's3' }).props.sessionId, 's3')

  assert.equal(records.sources.length, 1)
  assert.equal(records.sources[0].trigger, '@')
  assert.equal(typeof records.sources[0].candidates, 'function')
  assert.equal(typeof records.sources[0].onPick, 'function')
})

test('0.4 directory-flow wiring occupies the three workspace picker holes at priority -100', () => {
  const { records, ctx } = applyPlugin()
  const flows = records.registrations.filter(entry => entry.definition.name.endsWith('.directoryFlow'))
  assert.deepEqual(flows.map(entry => entry.definition.name), DIRECTORY_FLOWS)
  for (const entry of flows) {
    // The shipped dsh-host-directory-picker-auto occupant registers at the
    // default priority 0; a lower number shadows it (lowest priority renders).
    assert.equal(entry.definition.priority, -100, `${entry.definition.name} shadows the shipped local picker`)
  }
  // The Edit workspace dialog's fourth hole appends a local folder to a
  // workspace environment instead of creating a workspace, so it must stay
  // with the shipped local picker.
  assert.equal(records.injected.includes(DIALOGS_FLOW), false)
  assert.equal(records.registrations.some(entry => entry.definition.name === DIALOGS_FLOW), false)

  const ownerProps = {
    open: true,
    busy: false,
    onPicked: () => {},
    onCancel: () => {},
    onError: () => {},
  }
  for (const entry of flows) {
    const element = entry.renderer(ownerProps)
    assert.equal(element.type.name, 'RemoteWorkspaceFlow')
    assert.equal(element.props.open, true)
    assert.equal(element.props.busy, false)
    assert.equal(element.props.onPicked, ownerProps.onPicked)
    assert.equal(element.props.onCancel, ownerProps.onCancel)
    assert.equal(element.props.onError, ownerProps.onError)
    assert.equal(typeof element.props.t, 'function')
    assert.equal(element.props.ctx, ctx)
  }
})

test('0.4 @ source matches the InputTriggerSource contract', async () => {
  const { records } = applyPlugin()
  const source = records.sources[0]
  assert.equal(source.trigger, '@')
  assert.equal(source.name, 'remote-dialog')
  assert.equal(source.order, 20)
  assert.equal(source.showGroupTitle, false)
  for (const key of ['candidates', 'header', 'onPick', 'openReference']) {
    assert.equal(typeof source[key], 'function', `${key} is a function`)
  }
  assert.equal(typeof source.codec.clipboardText, 'function')
  assert.equal(typeof source.codec.serialize, 'function')
  assert.equal(source.codec.clipboardText('@/w/a.js'), '@/w/a.js')
  assert.equal(await source.codec.serialize('@/w/a.js', new AbortController().signal), '@/w/a.js')
  assert.equal(source.openReference({ sessionId: 's1' }, { ref: '@/w/a.js', appearance: 'file' }), false)

  // header(session, { query, quoted, drilled }) -> crumbs | undefined.
  assert.equal(source.header({ sessionId: 's1' }, { query: 'src/lib/', quoted: false, drilled: false }), undefined)
  assert.equal(source.header({ sessionId: 's1' }, { query: 'lib', quoted: false, drilled: true }), undefined)
  const crumbs = source.header({ sessionId: 's1' }, { query: 'src/lib/', quoted: false, drilled: true })
  assert.deepEqual(plain(crumbs), [
    { label: 'remoteDialog:crumbRoot', value: JSON.stringify({ path: '', kind: 'directory', root: '' }) },
    { label: 'src', value: JSON.stringify({ path: 'src/', kind: 'directory', root: '' }) },
    { label: 'lib', value: JSON.stringify({ path: 'src/lib/', kind: 'directory', root: '' }), current: true },
  ])

  const pickSource = (value, action = 'pick') => source.onPick({ candidate: { value: JSON.stringify(value) }, action })
  assert.deepEqual(plain(pickSource({ path: 'src/a.js', kind: 'file', root: '/w' })), {
    insert: {
      source: 'remote-dialog',
      ref: '@/w/src/a.js',
      label: 'a.js',
      appearance: 'file',
      clipboardText: '@/w/src/a.js',
    },
  })
  assert.deepEqual(plain(pickSource({ path: 'src', kind: 'directory', root: '/w' })), {
    insert: {
      source: 'remote-dialog',
      ref: '@/w/src/',
      label: 'src/',
      appearance: 'folder',
      clipboardText: '@/w/src/',
    },
  })
  // A directory drill keeps the menu open with a continued in-place query.
  assert.deepEqual(plain(pickSource({ path: 'src/lib', kind: 'directory', root: '/w' }, 'drill')), {
    text: '@src/lib/',
    continue: true,
  })
  assert.deepEqual(plain(pickSource({ path: '', kind: 'directory', root: '/w' }, 'drill')), {
    text: '@',
    continue: true,
  })
  assert.equal(pickSource({ path: '', kind: 'file', root: '/w' }, 'pick'), undefined)
  assert.equal(source.onPick({ candidate: { value: '{' }, action: 'pick' }), undefined)
})

test('0.4 @ candidates use the session projection and drilled request shape', async () => {
  const { records, sandbox } = applyPlugin()
  const source = records.sources[0]
  const calls = []
  sandbox.fetch = async (url, init) => {
    calls.push({ url, init })
    return {
      json: async () => ({
        ok: true,
        value: {
          workspace: { root: '/w' },
          items: [
            { path: 'src', kind: 'directory' },
            { path: 'src/a.js', kind: 'file' },
          ],
        },
      }),
    }
  }
  const signal = new AbortController().signal
  const request = { query: 'sr', quoted: false, position: 'inline', drilled: false, signal }
  const rows = await source.candidates({ sessionId: 's1' }, request)
  assert.equal(calls.length, 1)
  assert.match(calls[0].url, /\/api\/remote-dialog\/mentions\?sessionId=s1&q=sr$/)
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.signal, signal)
  assert.equal(calls[0].init.headers.accept, 'application/json')
  assert.deepEqual(plain(rows), [
    {
      name: 'src/',
      icon: 'folder',
      section: 'remoteDialog:files',
      value: JSON.stringify({ path: 'src', kind: 'directory', root: '/w' }),
      drill: true,
    },
    {
      name: 'a.js',
      description: 'src',
      icon: 'file',
      section: 'remoteDialog:files',
      value: JSON.stringify({ path: 'src/a.js', kind: 'file', root: '/w' }),
    },
  ])

  // A drilled query that already names a directory drops the duplicate parent description.
  const drilled = await source.candidates({ sessionId: 's1' }, { ...request, query: 'src/', drilled: true })
  assert.equal(drilled.length, 2)
  assert.equal('description' in drilled[1], false)

  sandbox.fetch = async () => ({ json: async () => ({ ok: false, error: { code: 'nope' } }) })
  assert.deepEqual(plain(await source.candidates({ sessionId: 's1' }, request)), [])
})

test('0.4 module format and required dsh.client.inject list match package.json', () => {
  const { definition } = loadDefinition()
  // The module loader registers the browser factory under the package name.
  assert.equal(definition.id, PKG.name)
  assert.equal(PKG.name, 'dsh-remote-dialog')
  assert.equal(PKG.dsh.client.platform, 'web')
  // DSH 0.4 moved ctx.inputTriggers from dsh-client-ui-input-trigger to
  // dsh-client-input-trigger; the menu package and the other services stay listed.
  assert.deepEqual([...PKG.dsh.client.inject].sort(), REQUIRED_CLIENT_INJECT)
  assert.ok(PKG.dsh.client.inject.includes('@deepseek-ai/dsh-client-input-trigger'))
  assert.ok(PKG.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-input-trigger'))
})

test('a conflicting composer registration does not drop the other entry, flows or the @ source', () => {
  const { records, warnings } = applyPlugin({ failId: 'remote-dialog-connection' })
  assert.equal(records.registrations.some(entry => entry.definition.id === 'remote-dialog-badge'), true)
  assert.equal(records.registrations.some(entry => entry.definition.id === 'remote-dialog-connection'), false)
  for (const hole of DIRECTORY_FLOWS) {
    assert.equal(records.registrations.some(entry => entry.definition.name === hole), true, `${hole} still registered`)
  }
  assert.equal(records.sources.length, 1)
  assert.ok(warnings.some(line => line.includes('cannot register remote-dialog-connection')))
})

test('disposing the plugin effects releases the flow, composer, locale and @ source registrations', () => {
  const { records, disposers } = applyPlugin()
  assert.ok(disposers.length >= 2)
  for (const dispose of disposers) dispose()
  assert.deepEqual([...records.disposed].sort(), [...DIRECTORY_FLOWS, 'remote-dialog-badge', 'remote-dialog-connection'].sort())
})
