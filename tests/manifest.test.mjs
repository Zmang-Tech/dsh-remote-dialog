import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('manifest carries the requested identity and entry points', () => {
  assert.equal(pkg.name, 'dsh-remote-dialog')
  assert.equal(pkg.version, '1.3.0')
  assert.equal(pkg.author.name, 'Zmang-Tech')
  assert.equal(pkg.license, 'Apache-2.0')
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.1')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-input-trigger'), '0.4 input trigger service package is injected')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.ok(pkg.files.includes('lib'))
  assert.ok(pkg.files.includes('client.js'))
  assert.ok(pkg.files.includes('images'))
  assert.ok(pkg.files.includes('locale/*.json'))
  assert.equal(pkg.dependencies.ssh2, '^1.17.0')
})

test('declared package files exist', () => {
  for (const file of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'LICENSE', 'NOTICE', 'README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'docs/DETAIL.md']) {
    assert.equal(fs.existsSync(path.join(root, file)), true, `${file} is missing`)
  }
  const locales = fs.readdirSync(path.join(root, 'locale')).filter(file => file.endsWith('.json'))
  assert.ok(locales.includes('en.json'))
  assert.ok(locales.includes('zh.json'))
  for (const file of locales) {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'locale', file), 'utf8'))
    assert.equal(typeof data.meta.title, 'string')
    assert.equal(typeof data.meta.description, 'string')
    assert.equal(data.meta.detail, 'docs/DETAIL.md')
  }
})

test('icon stays within the plugin icon size budget', () => {
  const stats = fs.statSync(path.join(root, 'icon.svg'))
  assert.ok(stats.size > 0 && stats.size <= 256 * 1024)
  const body = fs.readFileSync(path.join(root, 'icon.svg'), 'utf8')
  assert.match(body, /<svg[\s>]/)
  assert.doesNotMatch(body, /<script/iu)
})

test('mandatory bilingual documentation is present', () => {
  const en = fs.readFileSync(path.join(root, 'README.md'), 'utf8')
  const zh = fs.readFileSync(path.join(root, 'README.zh-CN.md'), 'utf8')
  assert.match(en, /Remote workspace/)
  assert.match(zh, /远程工作区/)
})

test('documentation screenshots exist and are PNG images', () => {
  const screenshots = [
    'images/add-remote-dialog.png',
    'images/remote-mentions.png',
    'images/plugin-detail.png',
  ]
  for (const file of screenshots) {
    const raw = fs.readFileSync(path.join(root, file))
    assert.deepEqual([...raw.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${file} is not a PNG`)
    assert.ok(raw.length > 1000)
  }
})
