/**
 * Client wiring tests: the browser half must register both composer-dock
 * entries (the remote badge and the connection notice), the @ mention source,
 * and both locale dictionaries without one conflict unpacking the others.
 *
 * client.js is a browser module (`window.__ModuleLoader__.load`), so these tests
 * evaluate it in a vm sandbox with a tiny React and slot stubs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const SOURCE = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const COMPOSER = 'conversation.composer.dock'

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
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'dsh-remote-dialog/client.js' })
  return { definition, warnings }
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
        if (definition.id === failId) throw new Error(`slot conflict: ${definition.id}`)
        records.registrations.push({ definition, renderer })
        return () => { records.disposed.push(definition.id) }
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
  const { definition, warnings } = loadDefinition()
  const plugin = definition.factory(name => {
    if (name === 'react') return reactStub()
    throw new Error(`unexpected require: ${name}`)
  })
  const { ctx, records, disposers } = createContext(options)
  plugin.apply(ctx)
  return { definition, plugin, records, disposers, warnings }
}

test('the client module registers the badge, the connection notice and the @ source', () => {
  const { definition, plugin, records } = applyPlugin()
  assert.equal(definition.id, 'dsh-remote-dialog')
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'inputTriggers'])
  assert.ok(records.injected.includes(COMPOSER))
  for (const hole of ['sidebar.workspaces.directoryFlow', 'conversation.hero.workspace.directoryFlow', 'workspace.picker.directoryFlow']) {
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
  const badgeElement = badge.renderer({ session: { sessionId: 's1' } })
  assert.equal(badgeElement.type.name, 'RemoteSessionBadge')
  assert.equal(badgeElement.props.sessionId, 's1')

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

test('a conflicting composer registration does not drop the other entry or the @ source', () => {
  const { records, warnings } = applyPlugin({ failId: 'remote-dialog-connection' })
  assert.equal(records.registrations.some(entry => entry.definition.id === 'remote-dialog-badge'), true)
  assert.equal(records.registrations.some(entry => entry.definition.id === 'remote-dialog-connection'), false)
  assert.equal(records.sources.length, 1)
  assert.ok(warnings.some(line => line.includes('cannot register remote-dialog-connection')))
})

test('disposing the plugin effects releases every composer registration', () => {
  const { records, disposers } = applyPlugin()
  assert.ok(disposers.length >= 2)
  for (const dispose of disposers) dispose()
  assert.deepEqual(records.disposed.sort(), ['remote-dialog-badge', 'remote-dialog-connection'])
})
