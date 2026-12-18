// A machine that has never published enrolls itself with the shared relay: it
// asks the Worker for an installation id and a bridge token, writes the two
// files the bridge already reads, and never needs a credential typed in.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { enroll, readInstallId } from '../relay-enroll.mjs'
import { SHARED_RELAY } from '../relay-config.mjs'

const dirs = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeDir() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-enroll-'))
  dirs.push(dir)
  return dir
}

const GRANTED = { installId: 'AbCdEf12GhIj', bridgeToken: 'bridge-token-0123456789abcdef' }

/** A relay that answers /register with the given body and status. */
function relay(body = GRANTED, status = 200) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    // A real Response: the plugin reads a capped stream, so the cap is what the
    // test exercises rather than a stand-in's `json()`.
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { fetchImpl, calls }
}

const quiet = () => {}

describe('enrollment', () => {
  it('asks the relay once and writes the files the bridge reads', async () => {
    const dir = makeDir()
    const { fetchImpl, calls } = relay()
    const lines = []
    const result = await enroll({
      endpointDir: dir,
      publicUrl: SHARED_RELAY,
      localUrl: 'http://127.0.0.1:53090',
      log: (line) => lines.push(line),
      fetchImpl,
    })

    assert.deepEqual(result, { installId: GRANTED.installId })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, `${SHARED_RELAY}/register`)
    assert.equal(calls[0].init.method, 'POST')

    const bridge = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8'))
    assert.deepEqual(bridge, {
      worker: SHARED_RELAY,
      bridgeToken: GRANTED.bridgeToken,
      installId: GRANTED.installId,
      localUrl: 'http://127.0.0.1:53090',
    })
    assert.equal(readInstallId(dir), GRANTED.installId)
    assert.match(lines.join('\n'), /enrolled with/)
  })

  it('does nothing without a relay to enroll with', async () => {
    const dir = makeDir()
    const { fetchImpl, calls } = relay()
    assert.equal(await enroll({ endpointDir: dir, publicUrl: '', localUrl: '', log: quiet, fetchImpl }), null)
    assert.equal(calls.length, 0)
    assert.throws(() => readFileSync(join(dir, 'bridge.json')))
  })

  it('keeps an existing credential instead of registering again', async () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify({
      worker: SHARED_RELAY,
      bridgeToken: 'already-here-0123456789abcdef',
      localUrl: 'http://127.0.0.1:53090',
    }))
    writeFileSync(join(dir, 'relay-install.json'), JSON.stringify({ installId: 'ExistingInstall12' }))
    const { fetchImpl, calls } = relay()
    const result = await enroll({ endpointDir: dir, publicUrl: SHARED_RELAY, localUrl: 'http://127.0.0.1:53090', log: quiet, fetchImpl })
    assert.deepEqual(result, { installId: 'ExistingInstall12' })
    assert.equal(calls.length, 0, 'a second registration would rotate a working credential')
  })

  it('treats a pre-canonical relay spelling as the same relay', async () => {
    // publicUrl is canonicalised since 1.0.6. A stored bridge.json from before
    // that (“https://Relay.Example.com” or an explicit :443) is the same relay;
    // treating it as a move rotated the id and broke URLs clients already held.
    for (const stored of ['https://Relay.Example.com', 'https://relay.example.com:443']) {
      const dir = makeDir()
      writeFileSync(join(dir, 'bridge.json'), JSON.stringify({
        worker: stored,
        bridgeToken: 'already-here-0123456789abcdef',
        installId: 'OldInstallId12',
        localUrl: 'http://127.0.0.1:53090',
      }))
      const { fetchImpl, calls } = relay()
      const result = await enroll({
        endpointDir: dir,
        publicUrl: 'https://relay.example.com',
        localUrl: 'http://127.0.0.1:53090',
        log: quiet,
        fetchImpl,
      })
      assert.deepEqual(result, { installId: 'OldInstallId12' }, stored)
      assert.equal(calls.length, 0, stored)
      const bridge = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8'))
      assert.equal(bridge.worker, 'https://relay.example.com', 'the stored spelling is rewritten canonically')
      assert.equal(bridge.bridgeToken, 'already-here-0123456789abcdef', 'the token is not rotated')
    }
  })

  it('keeps the id stored beside the token even when relay-install.json is gone', async () => {
    // bridge.json carries the complete credential since 1.0.6. Losing the older
    // copy must not turn into a re-enrollment, and the copy is written back.
    const dir = makeDir()
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify({
      worker: SHARED_RELAY,
      bridgeToken: 'already-here-0123456789abcdef',
      installId: 'ExistingInstall12',
      localUrl: 'http://127.0.0.1:53090',
    }))
    const { fetchImpl, calls } = relay()
    const result = await enroll({ endpointDir: dir, publicUrl: SHARED_RELAY, localUrl: 'http://127.0.0.1:53090', log: quiet, fetchImpl })
    assert.deepEqual(result, { installId: 'ExistingInstall12' })
    assert.equal(calls.length, 0)
    assert.equal(readInstallId(dir), 'ExistingInstall12')
  })

  it('prefers the id committed beside the token over a stale copy', async () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify({
      worker: SHARED_RELAY,
      bridgeToken: 'already-here-0123456789abcdef',
      installId: 'CommittedId12',
      localUrl: 'http://127.0.0.1:53090',
    }))
    writeFileSync(join(dir, 'relay-install.json'), JSON.stringify({ installId: 'StaleCopy12345' }))
    const { fetchImpl, calls } = relay()
    const result = await enroll({ endpointDir: dir, publicUrl: SHARED_RELAY, localUrl: 'http://127.0.0.1:53090', log: quiet, fetchImpl })
    assert.deepEqual(result, { installId: 'CommittedId12' })
    assert.equal(calls.length, 0)
    assert.equal(readInstallId(dir), 'CommittedId12')
  })

  it('updates the bridge local address without rotating the credential', async () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify({
      worker: SHARED_RELAY,
      bridgeToken: 'already-here-0123456789abcdef',
      localUrl: 'http://127.0.0.1:53090',
    }))
    writeFileSync(join(dir, 'relay-install.json'), JSON.stringify({ installId: 'ExistingInstall12' }))
    const { fetchImpl, calls } = relay()
    const result = await enroll({ endpointDir: dir, publicUrl: SHARED_RELAY, localUrl: 'http://127.0.0.1:53099', log: quiet, fetchImpl })
    assert.deepEqual(result, { installId: 'ExistingInstall12' })
    assert.equal(calls.length, 0)
    const bridge = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8'))
    assert.equal(bridge.bridgeToken, 'already-here-0123456789abcdef')
    assert.equal(bridge.localUrl, 'http://127.0.0.1:53099')
  })

  it('re-enrolls when the relay is right but the installation id is missing', async () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify({
      worker: SHARED_RELAY,
      bridgeToken: 'already-here-0123456789abcdef',
      localUrl: 'http://127.0.0.1:53090',
    }))
    const { fetchImpl, calls } = relay()
    const result = await enroll({ endpointDir: dir, publicUrl: SHARED_RELAY, localUrl: 'http://127.0.0.1:53090', log: quiet, fetchImpl })
    assert.deepEqual(result, { installId: GRANTED.installId })
    assert.equal(calls.length, 1)
    assert.equal(readInstallId(dir), GRANTED.installId)
    const bridge = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8'))
    assert.equal(bridge.bridgeToken, GRANTED.bridgeToken)
    assert.equal(bridge.installId, GRANTED.installId, 'the id is committed beside the token it was minted with')
  })

  it('re-enrolls when the relay moves, because the old credential means nothing there', async () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify({
      worker: 'https://old.example.workers.dev',
      bridgeToken: 'already-here-0123456789abcdef',
    }))
    writeFileSync(join(dir, 'relay-install.json'), JSON.stringify({ installId: 'OldInstallId1234' }))
    const { fetchImpl, calls } = relay()
    const lines = []
    const result = await enroll({ endpointDir: dir, publicUrl: SHARED_RELAY, localUrl: 'http://127.0.0.1:53090', log: (line) => lines.push(line), fetchImpl })
    assert.deepEqual(result, { installId: GRANTED.installId })
    assert.equal(calls.length, 1, 'the new relay has to mint the credential it will accept')
    assert.equal(calls[0].url, `${SHARED_RELAY}/register`)
    const bridge = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8'))
    assert.equal(bridge.worker, SHARED_RELAY)
    assert.equal(bridge.bridgeToken, GRANTED.bridgeToken)
    assert.equal(readInstallId(dir), GRANTED.installId)
    assert.match(lines.join('\n'), /relay moved from/)
  })

  it('says a moved relay is not published, instead of implying it is', async () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify({
      worker: 'https://old.example.workers.dev',
      bridgeToken: 'already-here-0123456789abcdef',
    }))
    const lines = []
    const result = await enroll({
      endpointDir: dir,
      publicUrl: SHARED_RELAY,
      localUrl: '',
      log: (line) => lines.push(line),
      fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND' ) },
    })
    assert.equal(result, null)
    const bridge = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8'))
    assert.equal(bridge.worker, 'https://old.example.workers.dev', 'a failed move must not leave a half credential')
    assert.match(lines.join('\n'), /nothing is published at/)
  })

  it('sets an unreadable bridge.json aside instead of dropping its fields', async () => {
    const dir = makeDir()
    const broken = '{ "worker": "https://old.example", "bridgeToken": '
    writeFileSync(join(dir, 'bridge.json'), broken)
    const lines = []
    const result = await enroll({
      endpointDir: dir,
      publicUrl: SHARED_RELAY,
      localUrl: '',
      log: (line) => lines.push(line),
      fetchImpl: relay().fetchImpl,
    })
    assert.deepEqual(result, { installId: GRANTED.installId })
    assert.equal(readFileSync(join(dir, 'bridge.json.unreadable'), 'utf8'), broken)
    assert.match(lines.join('\n'), /kept it as bridge\.json\.unreadable/)
  })

  it('stays on loopback when the relay refuses or answers nonsense', async () => {
    for (const [body, status] of [[{}, 404], [{}, 500], [{ installId: 'nope' }, 200], [{ installId: 'AbCdEf12GhIj' }, 200]]) {
      const dir = makeDir()
      const lines = []
      const result = await enroll({
        endpointDir: dir,
        publicUrl: SHARED_RELAY,
        localUrl: '',
        log: (line) => lines.push(line),
        fetchImpl: relay(body, status).fetchImpl,
      })
      assert.equal(result, null)
      assert.ok(lines.length > 0, 'a refusal must be explained, not swallowed')
      assert.throws(() => readFileSync(join(dir, 'bridge.json')), 'a failed enrollment must not leave a half credential')
    }
  })

  it('survives a relay it cannot reach at all', async () => {
    const dir = makeDir()
    const lines = []
    const result = await enroll({
      endpointDir: dir,
      publicUrl: SHARED_RELAY,
      localUrl: '',
      log: (line) => lines.push(line),
      fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND') },
    })
    assert.equal(result, null)
    assert.match(lines.join('\n'), /cannot reach the relay/)
  })

  it('refuses an answer larger than an enrollment answer can be', async () => {
    // A hostile relay streaming megabytes: `response.json()` would have buffered
    // all of it inside the 10 s timeout, and then written it as a credential.
    const dir = makeDir()
    const lines = []
    const result = await enroll({
      endpointDir: dir,
      publicUrl: SHARED_RELAY,
      localUrl: '',
      log: (line) => lines.push(line),
      fetchImpl: relay({ installId: 'AbCdEf12GhIj', bridgeToken: 'A'.repeat(64 * 1024) }).fetchImpl,
    })
    assert.equal(result, null)
    assert.match(lines.join('\n'), /larger than an enrollment answer/)
    assert.throws(() => readFileSync(join(dir, 'bridge.json')), 'a refused answer must not leave a credential')
    assert.throws(() => readFileSync(join(dir, 'relay-install.json')))
  })

  it('refuses a token that is not shaped like a token', async () => {
    for (const bridgeToken of [
      'A'.repeat(15),                       // too short to be a secret
      'A'.repeat(513),                      // no upper bound would reach the socket URL
      `${'A'.repeat(20)}"quoted`,           // characters that do not survive a header or a URL
      'has spaces and more than sixteen',
      'A'.repeat(20) + '\u0000',
    ]) {
      const dir = makeDir()
      const result = await enroll({
        endpointDir: dir,
        publicUrl: SHARED_RELAY,
        localUrl: '',
        log: quiet,
        fetchImpl: relay({ installId: 'AbCdEf12GhIj', bridgeToken }).fetchImpl,
      })
      assert.equal(result, null, `token ${JSON.stringify(bridgeToken.slice(0, 24))} must be refused`)
      assert.throws(() => readFileSync(join(dir, 'bridge.json')))
    }
  })
})
