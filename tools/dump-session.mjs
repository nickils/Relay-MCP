// Print the events of a persisted Session log (zstd JSONL).
// The log appends one zstd frame per flush. Node's decoder stops at the first
// frame end, so split on the zstd magic and decode every frame.
// Usage: node tools/dump-session.mjs <path to session.v4.jsonl.zstd>
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { homedir } from 'node:os'
import { join } from 'node:path'

const file = process.argv[2]
  ?? join(homedir(), '.dsh', 'sessions', '--C-Users-', 'relay-main')
if (!file.endsWith('.zstd')) {
  console.error('usage: dump-session.mjs <session.v4.jsonl.zstd>')
  process.exit(2)
}

const bytes = readFileSync(file)
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const starts = []
for (let at = bytes.indexOf(MAGIC); at !== -1; at = bytes.indexOf(MAGIC, at + 4)) starts.push(at)
const frames = starts.map((start, index) => bytes.subarray(start, starts[index + 1] ?? bytes.length))
const raw = frames.map((frame) => zstdDecompressSync(frame).toString('utf8')).join('')

const lines = raw.split('\n').filter(Boolean)
let count = 0
for (const line of lines) {
  const event = JSON.parse(line)
  if (event.type === undefined) continue
  count += 1
  const data = event.data ?? {}
  const detail = data.name
    ?? data.message?.content?.map((block) => block.name ?? block.type).join(',')
    ?? data.message?.source?.callId
    ?? data.reason?.kind
    ?? ''
  console.log(String(event.seq).padStart(3), event.type.padEnd(20), String(detail).slice(0, 70))
}
console.log(`-- ${count} event(s)`)
