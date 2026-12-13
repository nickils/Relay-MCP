// Find which archive file contains a literal string.
// Usage: node tools/asar-grep.mjs "text to find" [max-bytes-per-file]
import { openSync, readSync, closeSync } from 'node:fs'

const ASAR = 'C:\\Users\\Администратор\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar'
const needle = Buffer.from(process.argv[2] ?? '')
const limit = Number(process.argv[3] ?? 4_000_000)
if (needle.length === 0) {
  console.error('usage: asar-grep.mjs "text" [max-bytes-per-file]')
  process.exit(2)
}

const fd = openSync(ASAR, 'r')
const head = Buffer.alloc(16)
readSync(fd, head, 0, 16, 0)
const headerSize = head.readUInt32LE(12)
const headerBuf = Buffer.alloc(headerSize)
readSync(fd, headerBuf, 0, headerSize, 16)
const header = JSON.parse(headerBuf.toString('utf8'))
const dataOffset = 16 + headerSize

const hits = []
function walk(dir, prefix) {
  for (const [name, entry] of Object.entries(dir)) {
    const path = `${prefix}/${name}`
    if (entry.files) { walk(entry.files, path); continue }
    const offset = Number(entry.offset)
    if (entry.unpacked || !Number.isFinite(offset) || !entry.size) continue
    const size = Math.min(entry.size, limit)
    const data = Buffer.alloc(size)
    readSync(fd, data, 0, size, dataOffset + offset)
    if (data.includes(needle)) hits.push({ path, size: entry.size })
  }
}

walk(header.files, '')
closeSync(fd)
for (const hit of hits) console.log(`${hit.path}\t${hit.size}`)
console.log(`-- ${hits.length} file(s)`)
