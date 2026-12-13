import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createProfileHarness } from '../relay-harness.mjs'

describe('resume contract', () => {
  it('passes an options object with resumeSessionId, not a bare id', async () => {
    const resumed = []
    const agent = { async runMaintenance(op) { return op(new AbortController().signal) } }
    const ctx = {
      agents: {
        get: () => undefined,
        async resume(options) { resumed.push(options); return { agent } },
        withInitiator: (_a, op) => op(),
      },
      agentPresets: { async resolve() { return { id: 'standard' } }, async mount() {} },
      tools: { getAll: () => [], execute: async () => ({ results: [] }) },
    }
    await createProfileHarness(ctx, { profileId: 'work', cwd: 'C:\\w' }).listTools()
    assert.equal(resumed.length, 1)
    assert.equal(resumed[0].resumeSessionId, 'relay-work')
    assert.equal(typeof resumed[0].setup, 'function')
  })
})