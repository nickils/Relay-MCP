// Call one tool on the LOCAL relay endpoint (no bridge, no Cloudflare).
// Usage: node tools/probe-local.mjs <tool> @args.json [profile]
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const [tool, rawArgs = '{}', profile = 'main'] = process.argv.slice(2)
if (!tool) {
  console.error("usage: probe-local.mjs <tool> @args.json [profile]")
  process.exit(2)
}

const file = join(process.env.USERPROFILE ?? homedir(), '.dsh', 'mcp', `relay-${profile}.json`)
const endpoint = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
const args = JSON.parse(readFileSync(rawArgs.startsWith('@') ? rawArgs.slice(1) : rawArgs, 'utf8').replace(/^\uFEFF/, ''))

const response = await fetch(endpoint.url.replace(/\/relay\/[^/]+$/, '') + `/relay/${profile}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.token}` },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
  signal: AbortSignal.timeout(30_000),
})

console.log(`${response.status} ${endpoint.url}`)
console.log((await response.text()).slice(0, 1200))
