#!/usr/bin/env node
/** Validate the plugin package before publishing or building the zip. */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const failures = []

function fail(message) {
  failures.push(message)
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))
  } catch (error) {
    fail(`${file}: ${error.message}`)
    return undefined
  }
}

const pkg = readJson('package.json')
if (pkg !== undefined) {
  if (pkg.name !== 'dsh-remote-dialog') fail('package name must be dsh-remote-dialog')
  if (pkg.version !== '1.3.0') fail('package version must be 1.3.0')
  if (pkg.author?.name !== 'Zmang-Tech') fail('package author must be Zmang-Tech')
  if (pkg.engines?.dsh !== '^0.4.0-rc.1') fail('engines.dsh must declare DSH ^0.4.0-rc.1 compatibility')
  if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') fail('bundle patch is missing')
  if (pkg.dsh?.client?.platform !== 'web') fail('client platform must be web')
  if (!pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-input-trigger')) fail('client inject must include @deepseek-ai/dsh-client-input-trigger')
  if (!pkg.dependencies?.ssh2) fail('ssh2 dependency is missing')
}

for (const file of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'LICENSE', 'NOTICE', 'README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'docs/DETAIL.md', 'locale/en.json', 'locale/zh.json']) {
  if (!fs.existsSync(path.join(root, file))) fail(`${file} is missing`)
}

for (const file of ['locale/en.json', 'locale/zh.json']) {
  readJson(file)
}

/** Recursively list JavaScript files outside generated directories. */
function listJavaScript(directory) {
  const result = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist'].includes(entry.name)) continue
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) result.push(...listJavaScript(full))
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) result.push(full)
  }
  return result
}

for (const file of listJavaScript(root)) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
  } catch (error) {
    fail(`${path.relative(root, file)}: syntax error\n${String(error.stderr ?? error.message)}`)
  }
}

for (const file of ['package.json', 'locale/en.json', 'locale/zh.json']) {
  const raw = fs.readFileSync(path.join(root, file))
  if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) fail(`${file} starts with a UTF-8 BOM`)
}

const icon = fs.statSync(path.join(root, 'icon.svg'))
if (icon.size > 256 * 1024) fail('icon.svg exceeds 256 KiB')

if (failures.length > 0) {
  console.error('dsh-remote-dialog check failed:')
  for (const message of failures) console.error(`- ${message}`)
  process.exit(1)
}
console.log('dsh-remote-dialog checks passed')
