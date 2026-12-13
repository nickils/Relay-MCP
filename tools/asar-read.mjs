// Minimal read-only extractor for the installed Harness app.asar.
// Usage: node tools/asar-read.mjs <path-in-archive> [out-file]
//        node tools/asar-read.mjs --list <dir-in-archive>
import { writeFileSync, openSync, readSync, closeSync } from 'node:fs'

const ASAR = 'C:\\Users\\Администратор\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar'

function readHeader(path) {
  const fd = openSync(path, 'r')
  const head = Buffer.alloc(16)
  readSync(fd, head, 0, 16, 0)
  const jsonSize = head.readUInt32LE(12)
  const buf = Buffer.alloc(jsonSize)
  let read = 0
  while (read < jsonSize) {
    const n = readSync(fd, buf, read, jsonSize - read, 16 + read)
    if (n <= 0) break
    read += n
  }
  closeSync(fd)
  return { header: JSON.parse(buf.toString('utf8')), dataOffset: 16 + jsonSize }
}

function lookup(header, relPath) {
  const parts = relPath.split('/').filter(Boolean)
  let dir = header.files
  let entry
  for (const part of parts) {
    if (!dir || !dir[part]) return undefined
    entry = dir[part]
    // Directory entries are wrapped as { files: {...} }; descend into the wrapper.
    dir = entry.files ?? entry
  }
  return entry
}

function readEntry(entry, dataOffset) {
  const fd = openSync(ASAR, 'r')
  const buf = Buffer.alloc(entry.size)
  readSync(fd, buf, 0, entry.size, dataOffset + Number(entry.offset))
  closeSync(fd)
  return buf
}

const [first, second] = process.argv.slice(2)
if (!first) {
  console.error('usage: asar-read.mjs <path-in-archive> [out] | --list <dir-in-archive>')
  process.exit(2)
}
const { header, dataOffset } = readHeader(ASAR)
const target = first === '--list' ? second ?? '' : first
const entry = lookup(header, target)
if (!entry) { console.error(`not found: ${target}`); process.exit(1) }

if (first === '--list') {
  const files = entry.files ?? entry
  for (const [name, child] of Object.entries(files)) {
    console.log(`${child.files ? 'dir ' : 'file'}\t${String(child.size ?? '').padStart(9)}\t${name}`)
  }
} else {
  if (entry.files) { console.error(`is a directory: ${target}`); process.exit(1) }
  const buf = readEntry(entry, dataOffset)
  if (second) { writeFileSync(second, buf); console.log(`wrote ${buf.length} bytes to ${second}`) }
  else process.stdout.write(buf)
}
