import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { StateStore } from '../lib/state-store.js'
import { RelayEngine } from '../lib/relay-engine.js'
import { wrapRelayPrompt, parseRelayHeader } from '../lib/protocol.js'
import { buildRelayTools } from '../lib/tools.js'

function makeHarness(deliverImpl, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-test-'))
  const statePath = join(dir, 'state.json')
  const store = new StateStore(statePath)
  const written = []
  const sessionAdapter = {
    async appendAssistantMessage(msg) {
      written.push(msg)
      return { messageId: `msg-${msg.jobId}`, persistedVia: 'mock' }
    },
  }
  const engine = new RelayEngine({
    store,
    sessionAdapter,
    deliver: deliverImpl,
    defaultTimeoutMs: opts.timeoutMs ?? 500,
  })
  return {
    dir,
    store,
    written,
    engine,
    cleanup() {
      engine.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('wrapRelayPrompt and parseRelayHeader round-trip', () => {
  const wrapped = wrapRelayPrompt({
    sessionId: 'session-1',
    jobId: 'job-42',
    text: '你好 Gemini',
  })
  const parsed = parseRelayHeader(wrapped)
  assert.equal(parsed.sessionId, 'session-1')
  assert.equal(parsed.jobId, 'job-42')
  assert.ok(parsed.body.startsWith('你好 Gemini'))
})

test('relay_reply is idempotent and never double-writes assistant message', async () => {
  const h = makeHarness(async () => ({ transport: 'mock' }))
  try {
    const first = await h.engine.reply({
      sessionId: 'session-a',
      jobId: 'job-1',
      text: '第一次回复',
      source: 'mcp',
    })
    const second = await h.engine.reply({
      sessionId: 'session-a',
      jobId: 'job-1',
      text: '重复回复',
      source: 'uia',
    })
    assert.equal(first.ok, true)
    assert.equal(first.duplicate, false)
    assert.equal(second.ok, true)
    assert.equal(second.duplicate, true)
    assert.equal(h.written.length, 1)
    assert.equal(h.written[0].text, '第一次回复')
  } finally {
    h.cleanup()
  }
})

test('FIFO queue delivers two consecutive jobs strictly in order', async () => {
  const order = []
  let active = 0
  let maxConcurrent = 0
  const h = makeHarness(async (payload) => {
    active += 1
    maxConcurrent = Math.max(maxConcurrent, active)
    order.push(`start:${payload.jobId}`)
    await new Promise((r) => setTimeout(r, payload.jobId === 'job-1' ? 40 : 10))
    order.push(`end:${payload.jobId}`)
    active -= 1
    return { transport: 'cdp' }
  })
  try {
    await h.engine.enqueue({ sessionId: 's1', text: 'first', jobId: 'job-1', messageId: 'm1' })
    await h.engine.enqueue({ sessionId: 's1', text: 'second', jobId: 'job-2', messageId: 'm2' })
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(maxConcurrent, 1)
    assert.deepEqual(order, ['start:job-1', 'end:job-1', 'start:job-2', 'end:job-2'])
    assert.equal(h.engine.getStatus('job-1').status, 'waiting')
    assert.equal(h.engine.getStatus('job-2').status, 'waiting')
  } finally {
    h.cleanup()
  }
})

test('waiting job converges to timeout when Gemini does not reply', async () => {
  const h = makeHarness(async () => ({ transport: 'uia' }), { timeoutMs: 60 })
  try {
    await h.engine.enqueue({ sessionId: 's1', text: 'hello', jobId: 'job-timeout' })
    await new Promise((r) => setTimeout(r, 130))
    const status = h.engine.getStatus('job-timeout')
    assert.equal(status.status, 'timeout')
    assert.equal(status.replied, false)
    assert.match(status.error, /timeout/i)
  } finally {
    h.cleanup()
  }
})

test('duplicate messageId for same session is skipped', async () => {
  let count = 0
  const h = makeHarness(async () => {
    count += 1
    return { transport: 'mock' }
  })
  try {
    const a = await h.engine.enqueue({ sessionId: 's1', text: 'hi', messageId: 'msg-dup' })
    const b = await h.engine.enqueue({ sessionId: 's1', text: 'hi', messageId: 'msg-dup' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(a.duplicate, false)
    assert.equal(b.duplicate, true)
    assert.equal(a.job.jobId, b.job.jobId)
    assert.equal(count, 1)
  } finally {
    h.cleanup()
  }
})

test('attachImage deduplicates by sha256 and rejects session mismatch with 409', async () => {
  const h = makeHarness(async () => ({ transport: 'mock' }))
  try {
    await h.engine.enqueue({ sessionId: 's1', text: 'draw a cat', jobId: 'job-img' })
    const img = {
      fileName: 'gemini-relay-job-img-deadbeef.png',
      filePath: '/tmp/gemini-relay-job-img-deadbeef.png',
      markdownRef: 'gemini-relay-job-img-deadbeef.png',
      inWorkspace: true,
      mimeType: 'image/png',
      bytes: 1024,
      width: 512,
      height: 512,
      sha256: 'deadbeefdeadbeef',
      source: 'gemini-image-bridge',
      emitted: false,
    }
    const first = h.engine.attachImage({ sessionId: 's1', jobId: 'job-img', image: img })
    const second = h.engine.attachImage({ sessionId: 's1', jobId: 'job-img', image: img })
    const conflict = h.engine.attachImage({ sessionId: 's2', jobId: 'job-img', image: img })
    assert.equal(first.ok, true)
    assert.equal(first.duplicate, false)
    assert.equal(second.ok, true)
    assert.equal(second.duplicate, true)
    assert.equal(conflict.ok, false)
    assert.equal(conflict.status, 409)
    const status = h.engine.getStatus('job-img')
    assert.equal(status.images.length, 1)
    assert.equal(status.images[0].sha256, 'deadbeefdeadbeef')
  } finally {
    h.cleanup()
  }
})

test('buildRelayTools exposes relay_send_image only when requestMediaCapture is provided', () => {
  const h = makeHarness(async () => ({ transport: 'mock' }))
  try {
    const withoutMedia = buildRelayTools(h.engine).map((t) => t.name)
    assert.deepEqual(withoutMedia, ['relay_reply', 'relay_status', 'relay_send'])
    const withMedia = buildRelayTools(h.engine, {
      requestMediaCapture: async () => ({ ok: true }),
    }).map((t) => t.name)
    assert.deepEqual(withMedia, ['relay_reply', 'relay_status', 'relay_send', 'relay_send_image'])
  } finally {
    h.cleanup()
  }
})
