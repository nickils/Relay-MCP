// The Harness ships eight languages (see @deepseek-ai/dsh-client-locale): en,
// zh, ja, es, fr, de, ru, pt. A plugin that registers only some of them silently
// falls back to English for everybody else, so this pins the full set and the
// key-for-key shape the locale service requires (en and zh are its baselines).
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { test } from 'node:test'
import vm from 'node:vm'

const SHIPPED = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh']
const root = new URL('../', import.meta.url)

/** Load the browser bundle's factory and read the dictionaries it registers. */
async function clientLocales() {
  const source = await readFile(new URL('client.js', root), 'utf8')
  let handoff
  const sandbox = {
    window: { __ModuleLoader__: { load: (options) => { handoff = options } } },
    console,
  }
  vm.runInNewContext(source, sandbox)
  assert.ok(handoff, 'client.js must call __ModuleLoader__.load')
  const react = new Proxy({}, { get: () => () => null })
  const exports = handoff.factory((name) => (name === 'react' ? react : {}))
  return exports.locales
}

test('the client registers every language the Harness ships', async () => {
  const locales = await clientLocales()
  assert.deepEqual(Object.keys(locales).sort(), SHIPPED)
})

test('every client dictionary has the same keys, all filled in', async () => {
  const locales = await clientLocales()
  const expected = Object.keys(locales.en).sort()
  for (const [code, dictionary] of Object.entries(locales)) {
    assert.deepEqual(Object.keys(dictionary).sort(), expected, `${code} is missing or has extra keys`)
    for (const [key, value] of Object.entries(dictionary)) {
      assert.equal(typeof value, 'string', `${code}.${key} must be a string`)
      assert.ok(value.trim() !== '', `${code}.${key} is empty`)
      assert.doesNotMatch(value, /[\u200B\uFEFF]/, `${code}.${key} carries a zero-width space or BOM`)
    }
  }
})

test('the host locale files cover the same languages and keys', async () => {
  const files = (await readdir(new URL('locale/', root))).filter((name) => name.endsWith('.json'))
  assert.deepEqual(files.map((name) => name.replace(/\.json$/, '')).sort(), SHIPPED)

  const parsed = {}
  for (const code of SHIPPED) {
    parsed[code] = JSON.parse(await readFile(new URL(`locale/${code}.json`, root), 'utf8'))
  }
  const expected = Object.keys(parsed.en.meta).sort()
  for (const [code, doc] of Object.entries(parsed)) {
    assert.deepEqual(Object.keys(doc.meta).sort(), expected, `locale/${code}.json has a different shape`)
    assert.ok(doc.meta.title.trim() !== '' && doc.meta.description.trim() !== '')
    assert.doesNotMatch(JSON.stringify(doc), /[\u200B\uFEFF]/, `locale/${code}.json carries a zero-width space or BOM`)
  }
})
