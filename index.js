/**
 * dsh-gemini-relay — DSH ↔ Gemini Desktop 双向中继插件（v1.1）。
 *
 * 原则：
 * - 不修改 DSH 核心代码；
 * - 独立无模型中继会话（agentPreset: "gemini-relay"）；
 * - relay_reply 仅写入 assistant 事件并推送前端，绝不触发本地模型二次推理。
 */

import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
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
const MAX_MEDIA_BODY_BYTES = 16 * 1024 * 1024
const PNG_SIGNATURE_HEX = '89504e470d0a1a0a'
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,'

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
  const mediaCommands = []
  const mediaCommandWaiters = new Set()
  const pendingMediaResolvers = new Map()

  function resolvePendingMedia(commandId, result) {
    if (!commandId) return false
    const pending = pendingMediaResolvers.get(commandId)
    if (!pending) return false
    clearTimeout(pending.timer)
    pendingMediaResolvers.delete(commandId)
    pending.resolve(result)
    return true
  }

  function dispatchMediaCommand(command) {
    for (const waiter of mediaCommandWaiters) {
      mediaCommandWaiters.delete(waiter)
      waiter(command)
      return true
    }
    mediaCommands.push(command)
    if (mediaCommands.length > 50) mediaCommands.shift()
    return false
  }

  function requestMediaCapture({
    sessionId,
    jobId,
    imageIndex = -1,
    tabUrlContains = '',
    timeoutMs = 20_000,
  } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    const jid = typeof jobId === 'string' ? jobId.trim() : ''
    if (!sid || !jid) {
      return Promise.resolve({ ok: false, status: 400, error: 'sessionId and jobId are required' })
    }
    const existingJob = store.getJob(jid)
    if (existingJob && existingJob.dshSessionId !== sid) {
      return Promise.resolve({ ok: false, status: 409, error: 'jobId belongs to a different sessionId' })
    }
    const effectiveTimeout = Number.isFinite(timeoutMs)
      ? Math.min(120_000, Math.max(3_000, Math.round(timeoutMs)))
      : 20_000
    const commandId = `mcmd-${crypto.randomUUID()}`
    const command = {
      commandId,
      sessionId: sid,
      jobId: jid,
      imageIndex: Number.isInteger(imageIndex) ? imageIndex : -1,
      tabUrlContains: typeof tabUrlContains === 'string' ? tabUrlContains.trim() : '',
      createdAt: Date.now(),
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingMediaResolvers.delete(commandId)
        const idx = mediaCommands.findIndex((c) => c.commandId === commandId)
        if (idx >= 0) mediaCommands.splice(idx, 1)
        resolve({
          ok: false,
          status: 504,
          commandId,
          error: `timeout after ${effectiveTimeout}ms waiting for Gemini Image Bridge extension`,
        })
      }, effectiveTimeout)
      timer.unref?.()
      pendingMediaResolvers.set(commandId, { resolve, timer })
      dispatchMediaCommand(command)
    })
  }

  const tools = buildRelayTools(engine, { requestMediaCapture })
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
    ctx.effect(() => () => {
      engine.dispose()
      for (const pending of pendingMediaResolvers.values()) clearTimeout(pending.timer)
      pendingMediaResolvers.clear()
      for (const waiter of mediaCommandWaiters) {
        try { waiter(null) } catch {}
      }
      mediaCommandWaiters.clear()
      mediaCommands.length = 0
    }, 'dsh-gemini-relay: engine timers')
  }

  // 注册 4 个轻量工具到 DSH tools 服务（若存在）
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

  function resolveSessionCwd(sessionId) {
    try {
      const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : undefined
      if (!sessions || !sessionId) return null
      const list = typeof sessions.list === 'function' ? sessions.list() : undefined
      const candidates = [
        typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined,
        sessions.byId?.[sessionId],
        Array.isArray(list) ? list.find((entry) => entry?.id === sessionId) : undefined,
        list?.byId?.[sessionId],
        typeof sessions.getSnapshot === 'function' ? sessions.getSnapshot()?.byId?.[sessionId] : undefined,
      ]
      for (const candidate of candidates) {
        const dir = candidate?.header?.cwd ?? candidate?.cwd ?? candidate?.workingDirectory
        if (typeof dir === 'string' && dir.trim() !== '' && path.isAbsolute(dir)) {
          return dir.trim()
        }
      }
      const fromFn = typeof sessions.cwd === 'function' ? sessions.cwd(sessionId) : undefined
      if (typeof fromFn === 'string' && fromFn.trim() !== '' && path.isAbsolute(fromFn)) {
        return fromFn.trim()
      }
    } catch {}
    return null
  }

  function safeFileToken(raw, fallback = 'img') {
    const cleaned = String(raw || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
    return cleaned || fallback
  }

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
          version: '1.1.2',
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

      if (suffix === 'media-command' && method === 'GET') {
        const waitRaw = Number(url.searchParams.get('waitMs') || 25_000)
        const waitMs = Number.isFinite(waitRaw) ? Math.min(55_000, Math.max(1_000, Math.round(waitRaw))) : 25_000
        if (mediaCommands.length > 0) {
          const command = mediaCommands.shift()
          return sendJson(res, 200, { ok: true, command })
        }
        return await new Promise((resolve) => {
          let settled = false
          const finish = (command) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            mediaCommandWaiters.delete(finish)
            sendJson(res, 200, { ok: true, command })
            resolve()
          }
          const timer = setTimeout(() => finish(null), waitMs)
          timer.unref?.()
          mediaCommandWaiters.add(finish)
          req.on('close', () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            mediaCommandWaiters.delete(finish)
            resolve()
          })
        })
      }

      if (suffix === 'media-command-error' && method === 'POST') {
        const body = await readJsonBody(req)
        const commandId = typeof body.commandId === 'string' ? body.commandId.trim() : ''
        const error = typeof body.error === 'string' && body.error.trim() ? body.error.trim() : 'capture failed'
        const resolved = resolvePendingMedia(commandId, {
          ok: false,
          status: 502,
          commandId,
          error,
        })
        return sendJson(res, 200, { ok: true, resolved, commandId })
      }

      if (suffix === 'media-request' && method === 'POST') {
        const body = await readJsonBody(req)
        const result = await requestMediaCapture({
          sessionId: body.sessionId,
          jobId: body.jobId,
          imageIndex: Number.isInteger(body.imageIndex) ? body.imageIndex : -1,
          tabUrlContains: typeof body.tabUrlContains === 'string' ? body.tabUrlContains.trim() : '',
          timeoutMs: Number.isFinite(body.timeoutMs) ? body.timeoutMs : 20_000,
        })
        return sendJson(res, result.ok ? 200 : result.status || 500, result)
      }

      if (suffix === 'media' && method === 'POST') {
        const body = await readJsonBody(req, MAX_MEDIA_BODY_BYTES)
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
        if (!sessionId || !jobId) {
          return sendJson(res, 400, { ok: false, error: 'sessionId and jobId are required' })
        }
        const existingJob = store.getJob(jobId)
        if (existingJob && existingJob.dshSessionId !== sessionId) {
          return sendJson(res, 409, { ok: false, error: 'jobId belongs to a different sessionId' })
        }

        const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl.trim() : ''
        if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
          return sendJson(res, 400, { ok: false, error: 'dataUrl must start with data:image/png;base64,' })
        }
        const buf = Buffer.from(dataUrl.slice(PNG_DATA_URL_PREFIX.length), 'base64')
        if (buf.length < 24) {
          return sendJson(res, 400, { ok: false, error: 'decoded PNG buffer is too small' })
        }
        const sigHex = buf.subarray(0, 8).toString('hex')
        if (sigHex !== PNG_SIGNATURE_HEX) {
          return sendJson(res, 400, { ok: false, error: `invalid PNG signature: ${sigHex}` })
        }
        const width = buf.readUInt32BE(16)
        const height = buf.readUInt32BE(20)
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex')

        const sessionCwd = resolveSessionCwd(sessionId)
        const inWorkspace = Boolean(sessionCwd)
        const outDir = sessionCwd || path.join(os.homedir(), '.dsh', 'gemini-relay', 'media')
        fs.mkdirSync(outDir, { recursive: true })
        const fileName = `gemini-relay-${safeFileToken(jobId, 'job')}-${sha256.slice(0, 8)}.png`
        const outPath = path.join(outDir, fileName)
        let reusedExisting = false
        try {
          fs.writeFileSync(outPath, buf, { flag: 'wx' })
        } catch (err) {
          if (err && err.code === 'EEXIST') {
            reusedExisting = true
          } else {
            throw err
          }
        }

        const imageMeta = {
          fileName,
          filePath: outPath,
          markdownRef: fileName,
          inWorkspace,
          mimeType: 'image/png',
          bytes: buf.length,
          width,
          height,
          sha256,
          source: 'gemini-image-bridge',
          emitted: false,
        }

        const attached = engine.attachImage({ sessionId, jobId, image: imageMeta })
        if (!attached.ok) {
          return sendJson(res, attached.status || 400, attached)
        }

        // 若文本回复已经先一步完成（且本张图尚未发出），补发一条纯 Markdown 图片消息
        let appendedLate = false
        const currentJob = store.getJob(jobId)
        if (!attached.duplicate && currentJob?.status === 'replied') {
          const md = `![生成图像](${fileName})`
          await sessionAdapter.appendAssistantMessage({
            sessionId,
            text: md,
            jobId: `${jobId}-img-${sha256.slice(0, 8)}`,
            source: 'ext',
          })
          const imgs = Array.isArray(currentJob.images) ? currentJob.images : []
          store.patchJob(jobId, {
            images: imgs.map((item) => (item?.sha256 === sha256 ? { ...item, emitted: true } : item)),
          })
          appendedLate = true
        }

        const responsePayload = {
          ok: true,
          duplicate: Boolean(attached.duplicate),
          reusedExisting,
          appendedLate,
          inWorkspace,
          sessionId,
          jobId,
          file: outPath,
          fileName,
          markdownRef: fileName,
          bytes: buf.length,
          width,
          height,
          sha256,
        }
        const commandId = typeof body.commandId === 'string' ? body.commandId.trim() : ''
        if (commandId) {
          resolvePendingMedia(commandId, { ...responsePayload, commandId })
        }
        return sendJson(res, 200, responsePayload)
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
