// Probe the deployed relay end to end.
// Usage: node tools/probe-relay.mjs <tool> '<json args>' [endpoint-file]
//        node tools/probe-relay.mjs <tool> @args.json
// Windows PowerShell drops quotes inside native arguments, so prefer the file form.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const [tool, rawArgs = '{}', endpointFile] = process.argv.slice(2)
if (!tool) {
  console.error("usage: node tools/probe-relay.mjs <tool> '<json args>' [endpoint file]")
  process.exit(2)
}

const file = endpointFile ?? join(process.env.USERPROFILE ?? homedir(), '.dsh', 'mcp', 'relay-main.json')
const endpoint = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
const publicUrl = process.env.RELAY_URL ?? 'https://mcp.relay-mcp.workers.dev/mcp'
const args = JSON.parse(readFileSync(rawArgs.startsWith('@') ? rawArgs.slice(1) : rawArgs, 'utf8').replace(/^\uFEFF/, ''))

const response = await fetch(publicUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.token}` },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
})

const text = (await response.text()).replace(/^\uFEFF/, '')
console.log(`${response.status} ${publicUrl}`)
console.log(text.slice(0, 2000))
