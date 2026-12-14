#!/usr/bin/env node
/**
 * Rewrite the package identity to the registry name that is actually available.
 *
 * The requested name `dsh-remote-workspace` is owned by an unrelated npm
 * package. This script is used only by the release workflow after tests and the
 * zip build, so the checked-in source and the delivered zip keep the requested
 * package name while the published tarball resolves from its own name.
 *
 * CI environment file writes are ordinary files; do not run this on a machine
 * whose endpoint-protection software encrypts Node-written sources intended for
 * the DSH Host runtime.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const fallback = process.env.NPM_PACKAGE_NAME?.trim() || 'dsh-remote-workspace-zmang'

const manifestPath = path.join(root, 'package.json')
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
manifest.name = fallback
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

const patchPath = path.join(root, 'cordis.patch.yml')
const patch = fs.readFileSync(patchPath, 'utf8')
fs.writeFileSync(patchPath, patch.replace(/name: dsh-remote-workspace\b/u, `name: ${fallback}`))

const clientPath = path.join(root, 'client.js')
const client = fs.readFileSync(clientPath, 'utf8')
fs.writeFileSync(clientPath, client.replace("id: 'dsh-remote-workspace'", `id: '${fallback}'`))

console.log(`prepared fallback npm package: ${fallback}`)
