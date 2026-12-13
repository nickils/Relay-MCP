// Two fields are copies of the package name, and both fail silently when they
// drift: a bundle patch row resolves its module by `name`, and the browser half
// registers itself under an id the loader compares with the package name. The
// rename from `relay-mcp` broke both; this pins them to package.json.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8')
const manifest = JSON.parse(await read('package.json'))

test('the client bundle registers under the package name', async () => {
  const source = await read('client.js')
  const match = /__ModuleLoader__\.load\(\{[\s\S]{0,400}?\bid:\s*'([^']+)'/.exec(source)
  assert.ok(match, 'client.js must register a module with an inline id')
  assert.equal(match[1], manifest.name)
})

test('the bundle patch inserts a row named after the package', async () => {
  const patch = await read('cordis.patch.yml')
  const match = /-\s+insert:\s*\n\s+-\s+id:\s*(\S+)\s*\n\s+name:\s*(\S+)/.exec(patch)
  assert.ok(match, 'cordis.patch.yml must insert one row')
  assert.equal(match[2], manifest.name)
})

test('the package declares the Harness line it was verified on', () => {
  assert.equal(manifest.engines.dsh, '^0.3.0-rc.1')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
})
