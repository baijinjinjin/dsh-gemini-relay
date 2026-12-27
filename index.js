/**
 * dsh-gemini-relay — DSH ↔ Gemini Desktop 双向中继插件（v1.0）。
 *
 * 原则：
 * - 不修改 DSH 核心代码；
 * - 独立无模型中继会话（agentPreset: "gemini-relay"）；
 * - relay_reply 仅写入 assistant 事件并推送前端，绝不触发本地模型二次推理。
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { StateStore } from './lib/state-store.js'
import { RelayEngine } from './lib/relay-engine.js'
import { createSessionAdapter } from './lib/session-adapter.js'
import { buildRelayTools } from './lib/tools.js'
import { checkLocalAuth } from './lib/auth.js'
import { createGeminiDesktopAdapter, PROVIDER_ID } from './lib/llm-adapter.js'

export const name = 'dsh-gemini-relay'
export const inject = []

const DEFAULT_DRIVER_URL = process.env.RELAY_DRIVER_URL || 'http://127.0.0.1:8795'
const DEFAULT_DRIVER_ENTRY =
  process.env.RELAY_DRIVER_ENTRY || 'D:\\DSH\\DSH111\\gemini\\packages\\desktop-driver\\src\\index.js'
const DEFAULT_GATEWAY_URL = process.env.RELAY_GATEWAY_URL || 'http://127.0.0.1:8791'
const DEFAULT_GATEWAY_TASK = process.env.RELAY_GATEWAY_TASK || 'DSH MCP Gateway'
const DEFAULT_GATEWAY_ENTRY =
  process.env.RELAY_GATEWAY_ENTRY || 'C:\\Users\\Administrator\\.dsh\\gateway\\dsh-mcp-gateway.mjs'
const DEFAULT_CALLBACK_PORT = Number(process.env.RELAY_PLUGIN_PORT || 8796)
const DEFAULT_TIMEOUT_MS = Number(process.env.RELAY_JOB_TIMEOUT_MS || 120_000)
const MAX_BODY_BYTES = 2 * 1024 * 1024

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) {
      const err = new Error('request body too large')
      err.status = 413
      throw err
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text)
}

/**
 * 向本机 desktop-driver 发送投递请求（127.0.0.1）。
 */
function createHttpDeliver(driverUrl, sharedToken) {
  const endpoint = `${String(driverUrl).replace(/\/+$/, '')}/deliver`
  return async (payload) => {
    const headers = { 'content-type': 'application/json' }
    if (sharedToken) headers.authorization = `Bearer ${sharedToken}`
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })
    const text = await res.text()
    let data = {}
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = { raw: text }
    }
    if (!res.ok) {
      throw new Error(`desktop-driver HTTP ${res.status}: ${data.error || text.slice(0, 200)}`)
    }
    return data
  }
}

function createHttpCancel(driverUrl, sharedToken) {
  const endpoint = `${String(driverUrl).replace(/\/+$/, '')}/cancel`
  return async (jobId) => {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 1500)
    try {
      const headers = { 'content-type': 'application/json' }
      if (sharedToken) headers.authorization = `Bearer ${sharedToken}`
      await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jobId }),
        signal: ac.signal,
      })
    } catch {
      // best-effort cancel when driver is offline
    } finally {
      clearTimeout(timer)
    }
  }
}

export function apply(ctx, config = {}) {
  const driverUrl = config.driverUrl || DEFAULT_DRIVER_URL
  const driverEntry = config.driverEntry || DEFAULT_DRIVER_ENTRY
  const gatewayUrl = config.gatewayUrl || DEFAULT_GATEWAY_URL
  const gatewayTask = config.gatewayTask || DEFAULT_GATEWAY_TASK
  const gatewayEntry = config.gatewayEntry || DEFAULT_GATEWAY_ENTRY
  const sharedToken = config.sharedToken || process.env.RELAY_SHARED_TOKEN || ''
  const defaultTimeoutMs = Number(config.timeoutMs || DEFAULT_TIMEOUT_MS)
  const store = new StateStore(config.statePath)
  const sessionAdapter = createSessionAdapter(ctx)
  const engine = new RelayEngine({
    store,
    sessionAdapter,
    deliver: createHttpDeliver(driverUrl, sharedToken),
    cancelDeliver: createHttpCancel(driverUrl, sharedToken),
    defaultTimeoutMs,
  })
  const tools = buildRelayTools(engine)
  let driverChild = null

  async function probeDriverHealth(timeoutMs = 1000) {
    const endpoint = `${String(driverUrl).replace(/\/+$/, '')}/health`
    const headers = {}
    if (sharedToken) headers.authorization = `Bearer ${sharedToken}`
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const res = await fetch(endpoint, { headers, signal: ac.signal })
      if (!res.ok) {
        return { running: false, managed: Boolean(driverChild && !driverChild.killed), pid: driverChild?.pid ?? null, entry: driverEntry, error: `HTTP ${res.status}` }
      }
      const data = await res.json().catch(() => ({}))
      return {
        running: true,
        managed: Boolean(driverChild && !driverChild.killed),
        pid: driverChild?.pid ?? null,
        cdpAvailable: Boolean(data.cdpAvailable),
        fallback: data.fallback ?? null,
        entry: driverEntry,
      }
    } catch {
      return {
        running: false,
        managed: Boolean(driverChild && !driverChild.killed),
        pid: driverChild?.pid ?? null,
        cdpAvailable: false,
        fallback: null,
        entry: driverEntry,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async function startDriver() {
    const current = await probeDriverHealth(800)
    if (current.running) return { ok: true, alreadyRunning: true, driver: current }
    if (!fs.existsSync(driverEntry)) {
      return { ok: false, status: 404, error: `desktop-driver entry not found: ${driverEntry}` }
    }
    const driverCwd = path.dirname(path.dirname(driverEntry))
    const child = spawn(process.execPath, [driverEntry], {
      cwd: driverCwd,
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    })
    driverChild = child
    child.on('exit', () => {
      if (driverChild === child) driverChild = null
    })
    child.unref?.()

    const deadline = Date.now() + 4500
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250))
      const health = await probeDriverHealth(600)
      if (health.running) return { ok: true, alreadyRunning: false, driver: health }
    }
    return { ok: false, status: 504, error: 'desktop-driver started but /health did not respond within 4.5s', driver: await probeDriverHealth(600) }
  }

  function findListeningPidByPort(port) {
    return new Promise((resolve) => {
      if (process.platform !== 'win32') return resolve(null)
      execFile('netstat', ['-ano'], { windowsHide: true }, (err, stdout) => {
        if (err || !stdout) return resolve(null)
        const re = new RegExp(`127\\.0\\.0\\.1:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`, 'i')
        const m = re.exec(stdout)
        resolve(m ? Number(m[1]) : null)
      })
    })
  }

  async function stopDriver() {
    if (driverChild && !driverChild.killed && driverChild.pid) {
      const pid = driverChild.pid
      try { process.kill(pid) } catch {}
      driverChild = null
      await new Promise((r) => setTimeout(r, 400))
      return { ok: true, stoppedPid: pid, driver: await probeDriverHealth(600) }
    }
    let port = 8795
    try { port = Number(new URL(driverUrl).port || 8795) } catch {}
    const pid = await findListeningPidByPort(port)
    if (pid) {
      try { process.kill(pid) } catch {}
      await new Promise((r) => setTimeout(r, 400))
      return { ok: true, stoppedPid: pid, driver: await probeDriverHealth(600) }
    }
    return { ok: true, alreadyStopped: true, driver: await probeDriverHealth(600) }
  }

  async function probeGatewayHealth(timeoutMs = 800) {
    const endpoint = `${String(gatewayUrl).replace(/\/+$/, '')}/healthz`
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const res = await fetch(endpoint, { signal: ac.signal })
      return { running: res.ok, url: gatewayUrl, task: gatewayTask }
    } catch {
      return { running: false, url: gatewayUrl, task: gatewayTask }
    } finally {
      clearTimeout(timer)
    }
  }

  function runSchtasksRun(taskName) {
    return new Promise((resolve) => {
      if (process.platform !== 'win32') return resolve(false)
      execFile('schtasks', ['/run', '/tn', taskName], { windowsHide: true }, (err) => {
        resolve(!err)
      })
    })
  }

  async function startGateway() {
    const current = await probeGatewayHealth(700)
    if (current.running) return { ok: true, alreadyRunning: true, gateway: current }

    const taskStarted = await runSchtasksRun(gatewayTask)
    const deadline1 = Date.now() + (taskStarted ? 3500 : 0)
    while (Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 250))
      const health = await probeGatewayHealth(600)
      if (health.running) return { ok: true, via: 'schtasks', gateway: health }
    }

    if (fs.existsSync(gatewayEntry)) {
      const child = spawn(process.execPath, [gatewayEntry, 'serve'], {
        cwd: path.dirname(gatewayEntry),
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      })
      child.unref?.()
      const deadline2 = Date.now() + 4000
      while (Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 250))
        const health = await probeGatewayHealth(600)
        if (health.running) return { ok: true, via: 'spawn', gateway: health }
      }
    }

    return { ok: false, status: 504, error: 'gateway did not become healthy on /healthz', gateway: await probeGatewayHealth(600) }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => engine.dispose(), 'dsh-gemini-relay: engine timers')
  }

  // 注册 3 个轻量工具到 DSH tools 服务（若存在）
  ctx.inject(['tools'], (scoped) => {
    const registry = scoped?.tools
    if (!registry || typeof registry.register !== 'function') return
    for (const tool of tools) {
      scoped.effect(() => registry.register(tool), `dsh-gemini-relay: tool ${tool.name}`)
    }
  })

  // 注册 DSH 原生 ctx.llm 模型路由：provider = 'gemini-desktop'（保留独立面板与 8796 回调）
  ctx.inject(['llm'], (scoped) => {
    const llm = scoped?.llm
    if (!llm || typeof llm.registerAdapter !== 'function') return
    const resolveAttachmentPath = (ref) => {
      try {
        const svc = ctx.get?.('attachments')
        if (svc && typeof svc.imageHostPath === 'function') return svc.imageHostPath(ref)
      } catch {}
      return null
    }
    const resolveFileAttachmentPath = (ref) => {
      try {
        const svc = ctx.get?.('attachments')
        if (svc && typeof svc.fileHostPath === 'function') return svc.fileHostPath(ref)
      } catch {}
      return null
    }
    const adapter = createGeminiDesktopAdapter({
      engine,
      store,
      defaultTimeoutMs,
      resolveAttachmentPath,
      resolveFileAttachmentPath,
    })
    const handle = llm.registerAdapter([PROVIDER_ID], adapter)
    if (typeof scoped.effect === 'function') {
      scoped.effect(() => () => handle(), 'dsh-gemini-relay: llm adapter')
    }
  })

  // 挂载本机 HTTP API：/plugins/dsh-gemini-relay/*
  const handler = async (req, res) => {
    const auth = checkLocalAuth(req, sharedToken)
    if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error })

    const method = String(req.method || 'GET').toUpperCase()
    const url = new URL(`http://127.0.0.1${req.url || '/'}`)
    const suffix = url.pathname.replace(/^\/plugins\/dsh-gemini-relay\/?/, '')

    try {
      if (suffix === 'status' && method === 'GET') {
        const jobs = store.listJobs()
        const counts = jobs.reduce((acc, j) => {
          acc[j.status] = (acc[j.status] ?? 0) + 1
          return acc
        }, {})
        const [driver, gateway] = await Promise.all([
          probeDriverHealth(800),
          probeGatewayHealth(700),
        ])
        return sendJson(res, 200, {
          ok: true,
          plugin: name,
          version: '1.0.0',
          driverUrl,
          driver,
          gateway,
          statePath: store.filePath,
          counts,
          mappingCount: Object.keys(store.listMappings()).length,
          settings: store.getSettings(),
        })
      }

      if (suffix === 'settings' && method === 'GET') {
        return sendJson(res, 200, { ok: true, settings: store.getSettings() })
      }

      if (suffix === 'settings' && method === 'POST') {
        const body = await readJsonBody(req)
        const patch = {}
        if (typeof body.defaultGeminiUrl === 'string') patch.defaultGeminiUrl = body.defaultGeminiUrl
        if (typeof body.replyMode === 'string') patch.replyMode = body.replyMode
        if (body.timeoutMs !== undefined) patch.timeoutMs = Number(body.timeoutMs)
        if (typeof body.wrapPrompt === 'boolean') patch.wrapPrompt = body.wrapPrompt
        const settings = store.updateSettings(patch)
        return sendJson(res, 200, { ok: true, settings })
      }

      if (suffix === 'gateway/status' && method === 'GET') {
        const gateway = await probeGatewayHealth(700)
        return sendJson(res, 200, { ok: true, gateway })
      }

      if (suffix === 'gateway/start' && method === 'POST') {
        const result = await startGateway()
        return sendJson(res, result.ok ? 200 : result.status || 500, result)
      }

      if (suffix === 'driver/status' && method === 'GET') {
        const driver = await probeDriverHealth(800)
        return sendJson(res, 200, { ok: true, driverUrl, driver })
      }

      if (suffix === 'driver/start' && method === 'POST') {
        const result = await startDriver()
        return sendJson(res, result.ok ? 200 : result.status || 500, result)
      }

      if (suffix === 'driver/stop' && method === 'POST') {
        const result = await stopDriver()
        return sendJson(res, result.ok ? 200 : result.status || 500, result)
      }

      if (suffix === 'mappings' && method === 'GET') {
        return sendJson(res, 200, { ok: true, mappings: store.listMappings() })
      }

      if (suffix === 'mappings' && method === 'POST') {
        const body = await readJsonBody(req)
        if (!body.sessionId || !body.geminiConversationUrl) {
          return sendJson(res, 400, { ok: false, error: 'sessionId and geminiConversationUrl are required' })
        }
        const mapping = engine.bindMapping(body.sessionId, body.geminiConversationUrl)
        return sendJson(res, 200, { ok: true, sessionId: body.sessionId, mapping })
      }

      if (suffix === 'jobs' && method === 'GET') {
        const limitRaw = Number(url.searchParams.get('limit') || 500)
        const limit = Number.isFinite(limitRaw) ? Math.min(1000, Math.max(1, Math.trunc(limitRaw))) : 500
        const sessionId = (url.searchParams.get('sessionId') || '').trim() || undefined
        const allJobs = store.listJobs()
        const sessionSet = new Set(Object.keys(store.listMappings()))
        for (const j of allJobs) {
          if (j && j.dshSessionId) sessionSet.add(j.dshSessionId)
        }
        const jobs = (sessionId ? allJobs.filter((j) => j && j.dshSessionId === sessionId) : allJobs)
          .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
          .slice(-limit)
        return sendJson(res, 200, {
          ok: true,
          jobs,
          count: jobs.length,
          sessionId: sessionId ?? null,
          sessions: Array.from(sessionSet).sort(),
        })
      }

      if (suffix === 'jobs/clear' && method === 'POST') {
        const body = await readJsonBody(req)
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() !== ''
          ? body.sessionId.trim()
          : undefined
        const removed = store.clearJobs(sessionId)
        return sendJson(res, 200, { ok: true, removed, sessionId: sessionId ?? null })
      }

      if (suffix.startsWith('jobs/') && method === 'GET') {
        const jobId = decodeURIComponent(suffix.slice('jobs/'.length))
        const status = engine.getStatus(jobId)
        return sendJson(res, status.ok ? 200 : status.status || 404, status)
      }

      if (suffix === 'send' && method === 'POST') {
        const body = await readJsonBody(req)
        const result = await engine.enqueue({
          sessionId: body.sessionId,
          text: body.text,
          messageId: body.messageId,
          timeoutMs: body.timeoutMs,
          jobId: body.jobId,
        })
        return sendJson(res, 202, {
          ok: true,
          duplicate: result.duplicate,
          jobId: result.job.jobId,
          status: result.job.status,
          sessionId: result.job.dshSessionId,
        })
      }

      if (suffix === 'reply' && method === 'POST') {
        const body = await readJsonBody(req)
        const result = await engine.reply({
          sessionId: body.sessionId,
          jobId: body.jobId,
          text: body.text,
          source: body.source || 'mcp',
        })
        return sendJson(res, result.ok ? 200 : result.status || 400, result)
      }

      return sendJson(res, 404, { ok: false, error: `unknown route: ${suffix}` })
    } catch (error) {
      return sendJson(res, error?.status || 500, { ok: false, error: String(error?.message ?? error) })
    }
  }

  ctx.inject(['webServer'], (scoped) => {
    const server = scoped?.webServer
    if (!server || typeof server.register !== 'function') return
    if (typeof scoped.effect !== 'function') return
    scoped.effect(
      () =>
        server.register({
          kind: 'prefix',
          path: '/plugins/dsh-gemini-relay',
          auth: 'required',
          handler,
        }),
      'dsh-gemini-relay: web api',
    )
  })

  // 额外监听 127.0.0.1:8796 供 desktop-driver / 本机脚本直接回调（不受 DSH 随机 Web 端口与 Cookie 鉴权阻塞）
  const callbackPort = Number(config.callbackPort || DEFAULT_CALLBACK_PORT)
  if (Number.isFinite(callbackPort) && callbackPort > 0) {
    const localServer = http.createServer(handler)
    localServer.on('error', (err) => {
      console.warn(`[dsh-gemini-relay] callback server error on 127.0.0.1:${callbackPort}:`, err?.message || err)
    })
    localServer.listen(callbackPort, '127.0.0.1', () => {
      console.log(`[dsh-gemini-relay] callback listening on http://127.0.0.1:${callbackPort}/plugins/dsh-gemini-relay`)
    })
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        try { localServer.close() } catch {}
      }, 'dsh-gemini-relay: callback server')
    }
  }
}
