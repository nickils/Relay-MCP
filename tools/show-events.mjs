// Print full event bodies of a persisted Session log (zstd JSONL), optionally a
// seq range. dump-session.mjs names the events; this shows what they carried.
// Usage: node tools/show-events.mjs <session.v4.jsonl.zstd> [fromSeq] [toSeq] [maxChars]
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const [file, from, to, max] = process.argv.slice(2)
if (!file?.endsWith('.zstd')) {
  console.error('usage: show-events.mjs <session.v4.jsonl.zstd> [fromSeq] [toSeq] [maxChars]')
  process.exit(2)
}
const limit = Number(max ?? 1200)
const first = from === undefined ? -Infinity : Number(from)
const last = to === undefined ? Infinity : Number(to)

const bytes = readFileSync(file)
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const starts = []
for (let at = bytes.indexOf(MAGIC); at !== -1; at = bytes.indexOf(MAGIC, at + 4)) starts.push(at)
const raw = starts
  .map((start, index) => zstdDecompressSync(bytes.subarray(start, starts[index + 1] ?? bytes.length)).toString('utf8'))
  .join('')

for (const line of raw.split('\n').filter(Boolean)) {
  const event = JSON.parse(line)
  if (event.type === undefined || event.seq < first || event.seq > last) continue
  const body = JSON.stringify(event.data ?? {})
  console.log(`--- ${event.seq} ${event.type}`)
  console.log(body.length > limit ? `${body.slice(0, limit)}… (${body.length} chars)` : body)
}
