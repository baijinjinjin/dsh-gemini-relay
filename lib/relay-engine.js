import { randomUUID } from 'node:crypto'
import { wrapRelayPrompt } from './protocol.js'

const TERMINAL_STATES = new Set(['replied', 'timeout', 'failed'])

/**
 * 中继核心状态机与 FIFO 串行调度引擎。
 * 状态流转：queued -> sending -> waiting -> replied | timeout | failed
 */
export class RelayEngine {
  constructor({
    store,
    sessionAdapter,
    deliver,
    cancelDeliver = null,
    defaultTimeoutMs = 120_000,
    logger = console,
  }) {
    this.store = store
    this.sessionAdapter = sessionAdapter
    this.deliver = deliver
    this.cancelDeliver = typeof cancelDeliver === 'function' ? cancelDeliver : null
    this.defaultTimeoutMs = defaultTimeoutMs
    this.logger = logger
    this.queue = []
    this.draining = false
    this.timers = new Map()
  }

  dispose() {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.queue.length = 0
  }

  /**
   * 绑定或更新 1:1 会话映射。
   */
  bindMapping(sessionId, geminiConversationUrl) {
    return this.store.upsertMapping(sessionId, { geminiConversationUrl })
  }

  /**
   * 入队转发一条消息（支持 messageId 去重与 FIFO 串行投递）。
   */
  async enqueue({ sessionId, text, messageId, timeoutMs, jobId, skipSessionAppend = false, attachments = [] }) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw new Error('sessionId is required')
    }
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error('text must be a non-empty string')
    }

    const mapping = this.store.getMapping(sessionId)
    if (messageId && mapping?.lastForwardedMessageId === messageId && mapping?.activeJobId) {
      const existing = this.store.getJob(mapping.activeJobId)
      if (existing) return { duplicate: true, job: existing }
    }

    const id = jobId || `job-${randomUUID()}`
    const now = Date.now()
    const rawSettings = this.store.state?.settings
    const defaultJobTimeout = Number.isFinite(rawSettings?.timeoutMs) && rawSettings.timeoutMs > 0
      ? rawSettings.timeoutMs
      : this.defaultTimeoutMs
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultJobTimeout

    const safeAttachments = Array.isArray(attachments)
      ? attachments
          .filter((a) => a && typeof a.path === 'string' && a.path.trim() !== '')
          .map((a) => ({
            type: a.type === 'image' ? 'image' : 'file',
            path: a.path.trim(),
            mimeType: typeof a.mimeType === 'string' ? a.mimeType : '',
            name: typeof a.name === 'string' ? a.name : '',
          }))
      : []

    const job = this.store.setJob(id, {
      jobId: id,
      dshSessionId: sessionId,
      messageId: messageId ?? null,
      status: 'queued',
      sourceText: text,
      attachments: safeAttachments,
      createdAt: now,
      updatedAt: now,
      timeoutMs: effectiveTimeoutMs,
      repliedAt: null,
      replySource: null,
      error: null,
      transport: null,
      skipSessionAppend: Boolean(skipSessionAppend),
    })

    this.store.upsertMapping(sessionId, {
      lastForwardedMessageId: messageId ?? mapping?.lastForwardedMessageId ?? null,
      activeJobId: id,
    })

    this.queue.push(id)
    // 异步串行消费队列，不阻塞调用方拿到 jobId
    void this.drain()

    return { duplicate: false, job }
  }

  async drain() {
    if (this.draining) return
    this.draining = true
    try {
      while (this.queue.length > 0) {
        const jobId = this.queue.shift()
        await this.processJob(jobId)
      }
    } finally {
      this.draining = false
    }
  }

  async processJob(jobId) {
    const job = this.store.getJob(jobId)
    if (!job || TERMINAL_STATES.has(job.status)) return

    this.store.patchJob(jobId, { status: 'sending' })
    const settings = this.store.getSettings?.() ?? {}
    const shouldWrap = settings.wrapPrompt !== false && settings.replyMode !== 'uia'
    const wrappedText = shouldWrap
      ? wrapRelayPrompt({
          sessionId: job.dshSessionId,
          jobId: job.jobId,
          text: job.sourceText,
        })
      : job.sourceText
    const mapping = this.store.getMapping(job.dshSessionId)

    try {
      const result = await this.deliver({
        jobId: job.jobId,
        sessionId: job.dshSessionId,
        text: wrappedText,
        rawText: job.sourceText,
        attachments: Array.isArray(job.attachments) ? job.attachments : [],
        geminiConversationUrl: mapping?.geminiConversationUrl ?? settings.defaultGeminiUrl ?? null,
        timeoutMs: job.timeoutMs,
      })

      // 投递期间可能已收到 MCP 快速回写
      const current = this.store.getJob(jobId)
      if (!current || TERMINAL_STATES.has(current.status)) return

      const patch = {
        status: 'waiting',
        sentAt: Date.now(),
        transport: result?.transport ?? null,
      }
      if (result?.geminiConversationUrl) {
        this.store.upsertMapping(job.dshSessionId, {
          geminiConversationUrl: result.geminiConversationUrl,
        })
      }
      this.store.patchJob(jobId, patch)
      this.armTimeout(jobId, job.timeoutMs)
    } catch (error) {
      const current = this.store.getJob(jobId)
      if (!current || TERMINAL_STATES.has(current.status)) return
      this.store.patchJob(jobId, {
        status: 'failed',
        error: String(error?.message ?? error),
      })
      this.clearTimeout(jobId)
    }
  }

  armTimeout(jobId, timeoutMs) {
    this.clearTimeout(jobId)
    const timer = setTimeout(() => {
      this.timers.delete(jobId)
      const current = this.store.getJob(jobId)
      if (!current || TERMINAL_STATES.has(current.status)) return
      this.store.patchJob(jobId, {
        status: 'timeout',
        error: `timeout after ${timeoutMs}ms waiting for Gemini reply`,
      })
    }, timeoutMs)
    timer.unref?.()
    this.timers.set(jobId, timer)
  }

  clearTimeout(jobId) {
    const timer = this.timers.get(jobId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(jobId)
    }
  }

  /**
   * 取消尚未终态的任务（从排队队列移除、清定时器并标记为 failed）。
   */
  cancel(jobId, reason = 'aborted by caller') {
    const qIdx = this.queue.indexOf(jobId)
    if (qIdx >= 0) this.queue.splice(qIdx, 1)
    this.clearTimeout(jobId)

    const current = this.store.getJob(jobId)
    if (!current || TERMINAL_STATES.has(current.status)) {
      return { ok: false, status: current?.status ?? null }
    }

    const updated = this.store.patchJob(jobId, {
      status: 'failed',
      error: String(reason),
    })

    const mapping = this.store.getMapping(current.dshSessionId)
    if (mapping?.activeJobId === jobId) {
      this.store.upsertMapping(current.dshSessionId, { activeJobId: null })
    }
    if (this.cancelDeliver) {
      Promise.resolve(this.cancelDeliver(jobId)).catch(() => {})
    }
    return { ok: true, jobId, status: updated?.status ?? 'failed' }
  }

  /**
   * 幂等回写 assistant 消息（主通道 MCP 与兜底通道 UIA/CDP 共用）。
   */
  async reply({ sessionId, text, jobId, source = 'mcp' }) {
    if (!sessionId || typeof sessionId !== 'string') {
      return { ok: false, status: 400, error: 'sessionId is required' }
    }
    if (!jobId || typeof jobId !== 'string') {
      return { ok: false, status: 400, error: 'jobId is required' }
    }
    if (typeof text !== 'string') {
      return { ok: false, status: 400, error: 'text must be a string' }
    }

    const settings = this.store.getSettings?.() ?? {}
    if (source !== 'manual') {
      if (settings.replyMode === 'mcp' && source === 'uia') {
        return { ok: true, ignored: true, reason: 'replyMode=mcp', jobId }
      }
      if (settings.replyMode === 'uia' && source === 'mcp') {
        return { ok: true, ignored: true, reason: 'replyMode=uia', jobId }
      }
    }

    let job = this.store.getJob(jobId)
    if (job && job.dshSessionId !== sessionId) {
      return { ok: false, status: 409, error: 'jobId belongs to a different sessionId' }
    }

    const canOverrideWithMcp =
      job && job.status === 'replied' && source === 'mcp' && job.replySource === 'uia'
    if (job && TERMINAL_STATES.has(job.status) && !canOverrideWithMcp) {
      return { ok: true, duplicate: true, jobId, status: job.status }
    }

    // Milestone 1 兼容：手动冒烟脚本可直接调用 relay_reply 写回未入队的新 jobId
    if (!job) {
      const now = Date.now()
      job = this.store.setJob(jobId, {
        jobId,
        dshSessionId: sessionId,
        messageId: null,
        status: 'waiting',
        sourceText: null,
        createdAt: now,
        updatedAt: now,
        timeoutMs: this.defaultTimeoutMs,
        repliedAt: null,
        replySource: null,
        error: null,
        transport: 'manual',
      })
    }

    this.clearTimeout(jobId)

    const writeResult = job.skipSessionAppend
      ? { messageId: `llm-stream-${jobId}` }
      : await this.sessionAdapter.appendAssistantMessage({
          sessionId,
          text,
          jobId,
          source,
        })

    const updated = this.store.patchJob(jobId, {
      status: 'replied',
      repliedAt: Date.now(),
      replySource: source,
      replyText: text,
      replyLength: text.length,
      replyMessageId: writeResult?.messageId ?? null,
    })

    const mapping = this.store.getMapping(sessionId)
    if (mapping?.activeJobId === jobId) {
      this.store.upsertMapping(sessionId, { activeJobId: null })
    }

    return {
      ok: true,
      duplicate: false,
      jobId,
      status: updated.status,
      messageId: writeResult?.messageId ?? null,
      source,
    }
  }

  /**
   * 为指定中继任务附加已落盘图片元数据（按 sha256 幂等去重）。
   */
  attachImage({ sessionId, jobId, image }) {
    if (!sessionId || typeof sessionId !== 'string') {
      return { ok: false, status: 400, error: 'sessionId is required' }
    }
    if (!jobId || typeof jobId !== 'string') {
      return { ok: false, status: 400, error: 'jobId is required' }
    }
    if (!image || typeof image !== 'object') {
      return { ok: false, status: 400, error: 'image metadata is required' }
    }

    let job = this.store.getJob(jobId)
    if (job && job.dshSessionId !== sessionId) {
      return { ok: false, status: 409, error: 'jobId belongs to a different sessionId' }
    }

    if (!job) {
      const now = Date.now()
      job = this.store.setJob(jobId, {
        jobId,
        dshSessionId: sessionId,
        messageId: null,
        status: 'waiting',
        sourceText: null,
        createdAt: now,
        updatedAt: now,
        timeoutMs: this.defaultTimeoutMs,
        repliedAt: null,
        replySource: null,
        error: null,
        transport: 'ext',
        images: [],
      })
    }

    const existing = Array.isArray(job.images) ? [...job.images] : []
    if (image.sha256 && existing.some((item) => item && item.sha256 === image.sha256)) {
      return { ok: true, duplicate: true, jobId, sessionId, images: existing, job }
    }

    existing.push({ ...image, attachedAt: Date.now() })
    const updated = this.store.patchJob(jobId, { images: existing })
    return {
      ok: true,
      duplicate: false,
      jobId,
      sessionId,
      images: updated?.images ?? existing,
      job: updated ?? job,
    }
  }

  /**
   * 查询单个任务状态（供 relay_status 与 HTTP GET /jobs/:id）。
   */
  getStatus(jobId) {
    const job = this.store.getJob(jobId)
    if (!job) return { ok: false, status: 404, error: `job not found: ${jobId}` }
    const now = Date.now()
    const elapsedMs = (job.repliedAt ?? now) - job.createdAt
    return {
      ok: true,
      jobId: job.jobId,
      sessionId: job.dshSessionId,
      status: job.status,
      replied: job.status === 'replied',
      replySource: job.replySource,
      replyText: job.replyText ?? null,
      images: Array.isArray(job.images) ? job.images : [],
      transport: job.transport,
      elapsedMs,
      timeoutMs: job.timeoutMs,
      error: job.error,
      createdAt: job.createdAt,
      sentAt: job.sentAt ?? null,
      repliedAt: job.repliedAt,
    }
  }
}
