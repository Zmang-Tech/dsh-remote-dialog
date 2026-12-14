#!/usr/bin/env node
/** Build dist/dsh-remote-dialog-v<version>.zip without external tools. */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const outputDirectory = path.join(root, 'dist')
const outputFile = path.join(outputDirectory, `${pkg.name}-v${pkg.version}.zip`)
const EXCLUDED = new Set(['node_modules', '.git', 'dist'])
const INCLUDE_DOT_DIRECTORIES = new Set(['.github'])

/** Normalize a filesystem path to a ZIP entry path. */
function entryPath(full) {
  return path.relative(root, full).split(path.sep).join('/')
}

/** Recursively collect package files. */
function collect(directory, result) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (EXCLUDED.has(entry.name)) continue
    if (entry.name.startsWith('.') && !INCLUDE_DOT_DIRECTORIES.has(entry.name) && entry.name !== '.gitignore') continue
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) collect(full, result)
    else if (entry.isFile()) result.push(full)
  }
  return result
}

// CRC-32 table.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

/** Compute a ZIP CRC-32. */
function crc32(buffer) {
  let value = 0xffffffff
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

/** Convert a JS date into DOS time and date fields. */
function dosTime(date) {
  const year = Math.max(1980, date.getFullYear())
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, date: day }
}

const files = collect(root, []).sort((left, right) => entryPath(left).localeCompare(entryPath(right)))
const now = new Date()
const localChunks = []
const centralChunks = []
let offset = 0

for (const full of files) {
  const name = entryPath(full)
  const raw = fs.readFileSync(full)
  const compressed = zlib.deflateRawSync(raw, { level: 9 })
  const useDeflate = compressed.length < raw.length
  const data = useDeflate ? compressed : raw
  const method = useDeflate ? 8 : 0
  const checksum = crc32(raw)
  const { time, date } = dosTime(now)
  const nameBytes = Buffer.from(name, 'utf8')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0x0800, 6)
  local.writeUInt16LE(method, 8)
  local.writeUInt16LE(time, 10)
  local.writeUInt16LE(date, 12)
  local.writeUInt32LE(checksum, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(raw.length, 22)
  local.writeUInt16LE(nameBytes.length, 26)
  local.writeUInt16LE(0, 28)
  localChunks.push(local, nameBytes, data)

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x0800, 8)
  central.writeUInt16LE(method, 10)
  central.writeUInt16LE(time, 12)
  central.writeUInt16LE(date, 14)
  central.writeUInt32LE(checksum, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(raw.length, 24)
  central.writeUInt16LE(nameBytes.length, 28)
  central.writeUInt16LE(0, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt16LE(0, 36)
  central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
  central.writeUInt32LE(offset, 42)
  centralChunks.push(central, nameBytes)
  offset += local.length + nameBytes.length + data.length
}

const central = Buffer.concat(centralChunks)
const eocd = Buffer.alloc(22)
eocd.writeUInt32LE(0x06054b50, 0)
eocd.writeUInt16LE(0, 4)
eocd.writeUInt16LE(0, 6)
eocd.writeUInt16LE(files.length, 8)
eocd.writeUInt16LE(files.length, 10)
eocd.writeUInt32LE(central.length, 12)
eocd.writeUInt32LE(offset, 16)
eocd.writeUInt16LE(0, 20)

fs.mkdirSync(outputDirectory, { recursive: true })
fs.writeFileSync(outputFile, Buffer.concat([...localChunks, central, eocd]))
const size = fs.statSync(outputFile).size
console.log(`built ${path.relative(root, outputFile)} (${files.length} files, ${size} bytes)`)
