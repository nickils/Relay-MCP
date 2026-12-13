import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { projectResult } from '../relay-server.mjs'

describe('projectResult with Harness result shapes', () => {
  it('passes an MCP-compatible ToolExecutionResult through', () => {
    const harness = { isError: false, content: [{ type: 'text', text: 'ok' }] }
    assert.deepEqual(projectResult(harness), { content: [{ type: 'text', text: 'ok' }] })
  })
  it('keeps isError on a failed ToolExecutionResult', () => {
    const harness = { isError: true, content: [{ type: 'text', text: 'denied' }], error: { message: 'denied' } }
    assert.deepEqual(projectResult(harness), { content: [{ type: 'text', text: 'denied' }], isError: true })
  })
  it('prefers the structured error message over the whole object', () => {
    const harness = { isError: true, error: { message: 'missing description' } }
    assert.deepEqual(projectResult(harness), { content: [{ type: 'text', text: 'missing description' }], isError: true })
  })
})