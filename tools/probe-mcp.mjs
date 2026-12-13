// Minimal MCP stdio probe: initialize -> tools/list, print the listing, exit.
// Usage: node tools/probe-mcp.mjs <command> [args...]
import { spawn } from 'node:child_process'

const [command, ...args] = process.argv.slice(2)
if (!command) { console.error('usage: probe-mcp.mjs <command> [args...]'); process.exit(2) }

const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
let buffer = ''
let stderr = ''
const pending = new Map()
let nextId = 1

const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`)
const request = (method, params) => {
  const id = nextId++
  send({ jsonrpc: '2.0', id, method, params })
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    setTimeout(() => { if (pending.delete(id)) reject(new Error(`timeout waiting for ${method}`)) }, 120_000)
  })
}

child.stdout.on('data', chunk => {
  buffer += chunk.toString('utf8')
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try { message = JSON.parse(line) } catch { console.log(`[non-json stdout] ${line}`); continue }
    const waiter = message.id !== undefined ? pending.get(message.id) : undefined
    if (!waiter) { console.log(`[notification] ${line.slice(0, 300)}`); continue }
    pending.delete(message.id)
    if (message.error) waiter.reject(new Error(`${message.error.code}: ${message.error.message}`))
    else waiter.resolve(message.result)
  }
})
child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })

const finish = (code) => {
  try { child.kill() } catch {}
  if (stderr.trim()) console.log(`--- server stderr ---\n${stderr.trim().slice(0, 4000)}`)
  process.exit(code)
}

try {
  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'relay-probe', version: '0.0.0' },
  })
  console.log(`server: ${init.serverInfo?.name} ${init.serverInfo?.version}`)
  console.log(`protocol: ${init.protocolVersion}`)
  if (init.instructions) console.log(`instructions: ${String(init.instructions).slice(0, 400)}`)
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const listed = await request('tools/list', {})
  console.log(`\ntools (${listed.tools?.length ?? 0}):`)
  for (const tool of listed.tools ?? []) {
    console.log(`- ${tool.name}: ${String(tool.description ?? '').slice(0, 160)}`)
    const props = tool.inputSchema?.properties
    if (props) console.log(`    args: ${Object.keys(props).join(', ')}`)
  }
  if (process.env.MCP_CALL_NAME) {
    const name = process.env.MCP_CALL_NAME
    const callArgs = JSON.parse(process.env.MCP_CALL_ARGS ?? '{}')
    console.log(`\ncalling ${name} ${JSON.stringify(callArgs).slice(0, 300)} ...`)
    const result = await request('tools/call', { name, arguments: callArgs })
    console.log(`isError: ${result.isError ?? false}`)
    for (const block of result.content ?? []) {
      if (block.type === 'text') console.log(block.text.slice(0, 2000))
      else console.log(`[${block.type} block]`)
    }
  }
  finish(0)
} catch (error) {
  console.error(`probe failed: ${error instanceof Error ? error.message : String(error)}`)
  finish(1)
}
