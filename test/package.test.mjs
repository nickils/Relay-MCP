// Two fields are copies of the package name, and both fail silently when they
// drift: a bundle patch row resolves its module by `name`, and the browser half
// registers itself under an id the loader compares with the package name. The
// rename from `relay-mcp` broke both; this pins them to package.json.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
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
  assert.equal(manifest.engines.dsh, '^0.3.0-rc.3')
  assert.deepEqual(manifest.dsh.compatibility.dshReleases, { '0.3.0-rc.3': 'compatible' })
  assert.equal(manifest.engines.node, '^24.22.3 || >=26.13.1', 'the Node range DSH itself requires')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
})

test('every exported and runtime file is present and shipped', () => {
  const exported = Object.values(manifest.exports)
  for (const target of exported) {
    if (target.includes('*')) continue
    const relative = target.replace(/^\.\//, '')
    assert.ok(existsSync(new URL(`../${relative}`, import.meta.url)), `${relative} is missing from the package`)
    if (relative !== 'package.json') assert.ok(manifest.files.includes(relative), `${relative} is not in files`)
  }
  assert.ok(manifest.files.includes('locale/*.json'))
  for (const file of [
    'cloudflare/bridge.mjs',
    'cloudflare/relay-core.js',
    'cloudflare/target.mjs',
    'cloudflare/worker.js',
    'cordis.patch.yml',
    'icon.svg',
  ]) {
    assert.ok(manifest.files.includes(file), `${file} must ship`)
    assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), `${file} is missing from the repository`)
  }
})
