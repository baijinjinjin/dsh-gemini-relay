/**
 * dsh-gemini-relay — DSH ctx.llm 自定义模型适配器。
 *
 * 将本地 Gemini Desktop 中继通道注册为 DSH 原生 provider: `gemini-desktop`，
 * 使任意 DSH 原生会话（建议搭配 flash-pure 纯对话预设）均可直接与 Gemini Desktop 对话，
 * 同时保留现有的独立侧栏面板与 127.0.0.1:8796 回调入口。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

export const PROVIDER_ID = 'gemini-desktop'
export const MODEL_ID = 'gemini-desktop-relay'

const MEDIA_LOG = path.join(os.homedir(), '.dsh', 'gemini-relay', 'adapter-media.log')
const MEDIA_TMP_DIR = path.join(os.tmpdir(), 'dsh-gemini-relay-media')

const MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
const EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.dxf': 'application/dxf',
}
const AT_QUOTED_PATH_RE = /@"([^"\r\n]+)"/g
const AT_UNQUOTED_WIN_PATH_RE = /(^|[\s(])@([A-Za-z]:\\[^\s"'<>|]+)/g

function extractAtMentionAttachments(text, existing = []) {
  if (!text) return []
  const seen = new Set(
    existing
      .map((a) => (a && typeof a.path === 'string' ? path.resolve(a.path).toLowerCase() : ''))
      .filter(Boolean),
  )
  const found = []
  const tryAdd = (rawCandidate) => {
    const candidate = String(rawCandidate || '').trim()
    if (!candidate) return
    let resolved
    try {
      resolved = path.resolve(candidate)
    } catch {
      return
    }
    const key = resolved.toLowerCase()
    if (seen.has(key)) return
    let stat
    try {
      if (!fs.existsSync(resolved)) return
      stat = fs.statSync(resolved)
      if (!stat.isFile()) return
    } catch {
      return
    }
    seen.add(key)
    const ext = path.extname(resolved).toLowerCase()
    const type = IMAGE_EXTS.has(ext) ? 'image' : 'file'
    const mimeType = EXT_MIME[ext] || ''
    const name = path.basename(resolved)
    logMediaShape({
      source: 'at-mention',
      type,
      ext,
      mimeType,
      name,
      bytes: stat.size,
      resolvedExists: true,
    })
    found.push({ type, path: resolved, mimeType, name })
  }

  AT_QUOTED_PATH_RE.lastIndex = 0
  let m
  while ((m = AT_QUOTED_PATH_RE.exec(text)) !== null) {
    tryAdd(m[1])
  }
  AT_UNQUOTED_WIN_PATH_RE.lastIndex = 0
  while ((m = AT_UNQUOTED_WIN_PATH_RE.exec(text)) !== null) {
    tryAdd(m[2])
  }
  return found
}

function logMediaShape(entry) {
  try {
    fs.mkdirSync(path.dirname(MEDIA_LOG), { recursive: true })
    fs.appendFileSync(MEDIA_LOG, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8')
  } catch {}
}

function saveBase64ToTemp(base64Str, mimeType = 'image/png', name = '') {
  const clean = String(base64Str || '').replace(/^data:[^;]+;base64,/i, '').trim()
  if (!clean) return null
  fs.mkdirSync(MEDIA_TMP_DIR, { recursive: true })
  const ext = MIME_EXT[String(mimeType || '').toLowerCase()] || path.extname(String(name || '')) || '.png'
  const filePath = path.join(MEDIA_TMP_DIR, `relay-${Date.now()}-${randomUUID().slice(0, 8)}${ext}`)
  fs.writeFileSync(filePath, Buffer.from(clean, 'base64'))
  return filePath
}

function extractAttachmentFromBlock(block, resolvers = {}) {
  if (!block || typeof block !== 'object' || block.type === 'text') return null
  const attRef = block.attachment && typeof block.attachment === 'object' ? block.attachment : null
  const mimeType =
    attRef?.mediaType ||
    attRef?.mimeType ||
    block.mimeType ||
    block.mediaType ||
    block.source?.media_type ||
    block.source?.mimeType ||
    ''
  const name =
    (typeof attRef?.name === 'string' && attRef.name) ||
    (typeof block.name === 'string' && block.name) ||
    (typeof block.filename === 'string' && block.filename) ||
    ''
  const type = block.type === 'image' || String(mimeType).startsWith('image/') ? 'image' : 'file'

  // 0) Official DSH durable attachment ref: { type: 'image'|'file', attachment: { attachmentId, mediaType, ... } }
  let resolvedRefPath = null
  if (attRef) {
    try {
      const fn = type === 'image' ? resolvers.resolveAttachmentPath : resolvers.resolveFileAttachmentPath
      const candidate = typeof fn === 'function' ? fn(attRef) : null
      if (typeof candidate === 'string' && candidate.trim() !== '') {
        resolvedRefPath = candidate.trim()
      }
    } catch {}
  }

  // Record non-sensitive block shape for live DSH diagnostics
  logMediaShape({
    blockType: block.type,
    keys: Object.keys(block),
    attachmentKeys: attRef ? Object.keys(attRef) : null,
    mimeType: String(mimeType || ''),
    name,
    hasData: Boolean(block.data || block.source?.data),
    hasUrl: typeof block.url === 'string' ? (block.url.startsWith('data:') ? 'data-uri' : block.url.slice(0, 60)) : false,
    hasPath: Boolean(block.path || block.filePath),
    resolvedRefExists: resolvedRefPath ? fs.existsSync(resolvedRefPath) : false,
  })

  if (resolvedRefPath && fs.existsSync(resolvedRefPath)) {
    let finalPath = resolvedRefPath
    const ext = path.extname(resolvedRefPath)
    if (!ext && type === 'image') {
      const targetExt = MIME_EXT[String(mimeType || '').toLowerCase()] || path.extname(String(name || '')) || '.png'
      try {
        fs.mkdirSync(MEDIA_TMP_DIR, { recursive: true })
        const copyPath = path.join(MEDIA_TMP_DIR, `${path.basename(resolvedRefPath)}${targetExt}`)
        if (!fs.existsSync(copyPath)) {
          fs.copyFileSync(resolvedRefPath, copyPath)
        }
        finalPath = copyPath
      } catch {}
    }
    return { type, path: finalPath, mimeType: String(mimeType || ''), name: name || path.basename(finalPath) }
  }

  // 1) Local path
  const rawPath = typeof block.path === 'string' ? block.path : (typeof block.filePath === 'string' ? block.filePath : '')
  if (rawPath && fs.existsSync(rawPath)) {
    return { type, path: rawPath, mimeType: String(mimeType || ''), name: name || path.basename(rawPath) }
  }

  // 2) file:// URL
  if (typeof block.url === 'string' && block.url.startsWith('file://')) {
    try {
      const fp = fileURLToPath(block.url)
      if (fs.existsSync(fp)) {
        return { type, path: fp, mimeType: String(mimeType || ''), name: name || path.basename(fp) }
      }
    } catch {}
  }

  // 3) Inline base64 data or data: URI
  const dataUri = typeof block.url === 'string' && block.url.startsWith('data:') ? block.url : ''
  const dataUriMime = dataUri ? (/^data:([^;]+);base64,/i.exec(dataUri)?.[1] || mimeType || 'image/png') : mimeType
  const b64 = typeof block.data === 'string'
    ? block.data
    : (typeof block.source?.data === 'string' ? block.source.data : dataUri)
  if (b64) {
    try {
      const saved = saveBase64ToTemp(b64, dataUriMime || 'image/png', name)
      if (saved) {
        return { type, path: saved, mimeType: String(dataUriMime || 'image/png'), name: name || path.basename(saved) }
      }
    } catch {}
  }

  return null
}

const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi
const TITLE_GEN_RE = /^(Generate|Update) the session title from this JSON (?:array|object)[^:\n]*:\s*([\s\S]+)$/i
const RELAY_ECHO_RE = /^\s*\[DSH_RELAY\s+/i

function stripSystemReminders(raw) {
  return String(raw ?? '').replace(SYSTEM_REMINDER_RE, '').trim()
}

function messageContentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function extractLastUserPayload(messages, resolvers = {}) {
  if (!Array.isArray(messages)) return { text: '', attachments: [], unresolvedMedia: false }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || msg.role !== 'user') continue
    const cleaned = stripSystemReminders(messageContentToText(msg.content))
    const attachments = []
    let sawMediaBlock = false
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block && typeof block === 'object' && block.type !== 'text') sawMediaBlock = true
        const att = extractAttachmentFromBlock(block, resolvers)
        if (att) attachments.push(att)
      }
    }
    if (cleaned) {
      const mentionAtts = extractAtMentionAttachments(cleaned, attachments)
      if (mentionAtts.length > 0) attachments.push(...mentionAtts)
    }
    if (cleaned || attachments.length > 0) {
      return { text: cleaned || '请查看附件。', attachments, unresolvedMedia: sawMediaBlock && attachments.length === 0 }
    }
    if (sawMediaBlock) {
      // Do NOT fall back to an older user turn when the latest turn is a media-only message we couldn't resolve
      return { text: '', attachments: [], unresolvedMedia: true }
    }
  }
  return { text: '', attachments: [], unresolvedMedia: false }
}

function extractLastUserText(messages) {
  return extractLastUserPayload(messages).text
}

function buildLocalSessionTitle(promptText) {
  const m = TITLE_GEN_RE.exec(promptText)
  if (!m) return null
  try {
    const parsed = JSON.parse(m[2].trim())
    const list = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.messages) ? parsed.messages : [])
    for (const item of list) {
      const candidate = stripSystemReminders(item?.text ?? '')
      if (!candidate || RELAY_ECHO_RE.test(candidate)) continue
      const singleLine = candidate.replace(/\s+/g, ' ').trim()
      if (singleLine) return singleLine.slice(0, 24)
    }
    if (typeof parsed?.currentTitle === 'string' && parsed.currentTitle.trim()) {
      return parsed.currentTitle.trim().slice(0, 24)
    }
  } catch {
    // fallback below
  }
  return 'Gemini 对话'
}

function waitAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function createGeminiDesktopAdapter({
  engine,
  store,
  defaultTimeoutMs = 120_000,
  resolveAttachmentPath = null,
  resolveFileAttachmentPath = null,
}) {
  const resolvers = { resolveAttachmentPath, resolveFileAttachmentPath }
  const modelMeta = {
    provider: PROVIDER_ID,
    id: MODEL_ID,
    name: 'Gemini Desktop (中继)',
    contextWindow: 1_000_000,
    maxTokens: 65_536,
    inputModalities: ['text', 'image'],
  }

  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: 'Gemini Desktop (中继)' }
    },

    providerRetryPolicy() {
      return undefined
    },

    imageRequestPricing() {
      return undefined
    },

    imageRequestTarget(_provider, _model, image) {
      return {
        width: image.width,
        height: image.height,
        maxImageBytes: image.bytes,
        imageTargetBytes: image.bytes,
      }
    },

    async listModels(provider) {
      return [{
        provider: provider || PROVIDER_ID,
        id: MODEL_ID,
        name: 'Gemini Desktop (中继)',
        contextWindow: modelMeta.contextWindow,
        maxTokens: modelMeta.maxTokens,
        inputModalities: modelMeta.inputModalities,
      }]
    },

    async resolveModel(provider, model) {
      return {
        provider,
        id: model || MODEL_ID,
        name: 'Gemini Desktop (中继)',
        contextWindow: modelMeta.contextWindow,
        maxTokens: modelMeta.maxTokens,
        inputModalities: modelMeta.inputModalities,
      }
    },

    async prepareCall(provider, model, signal) {
      return {
        model: await adapter.resolveModel(provider, model, signal),
        stream: (options) => adapter.stream(options),
      }
    },

    async *stream(options) {
      const signal = options?.signal
      if (signal?.aborted) {
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'request aborted' } },
        }
        return
      }

      const { text, attachments, unresolvedMedia } = extractLastUserPayload(options?.messages, resolvers)
      if (!text && attachments.length === 0) {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: unresolvedMedia ? 'UNRESOLVED_ATTACHMENT' : 'INVALID_REQUEST',
              message: unresolvedMedia
                ? 'attachment block could not be resolved to a local file path'
                : 'no user text found in messages',
            },
          },
        }
        return
      }

      // 拦截 DSH 会话标题生成/更新请求，本地直接秒回，避免双倍排队并污染 Gemini 对话
      const localTitle = buildLocalSessionTitle(text)
      if (localTitle !== null) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: localTitle }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: localTitle } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }

      // 熔断防递归：拒绝把自身中继封包再次投递回 Gemini Desktop
      if (RELAY_ECHO_RE.test(text)) {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'RELAY_ECHO_BLOCKED', message: 'blocked recursive [DSH_RELAY] echo message' } },
        }
        return
      }

      const sessionId =
        (typeof options?.sessionId === 'string' && options.sessionId.trim()) ||
        (typeof options?.metadata?.sessionId === 'string' && options.metadata.sessionId.trim()) ||
        'llm-gemini-desktop'

      let enqueued
      try {
        enqueued = await engine.enqueue({
          sessionId,
          text,
          attachments,
          timeoutMs: defaultTimeoutMs,
          skipSessionAppend: true,
        })
      } catch (err) {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { code: 'RELAY_ENQUEUE_FAILED', message: String(err?.message ?? err) },
          },
        }
        return
      }

      const jobId = enqueued.job.jobId
      const settings = store.getSettings?.() ?? {}
      const effectiveTimeoutMs = Number.isFinite(settings.timeoutMs) && settings.timeoutMs > 0
        ? settings.timeoutMs
        : defaultTimeoutMs
      const deadline = Date.now() + effectiveTimeoutMs + 5000
      const mcpGraceMs = Number.isFinite(settings.mcpGraceMs) ? settings.mcpGraceMs : 3500
      let uiaRepliedAt = 0

      while (Date.now() < deadline) {
        if (signal?.aborted) {
          engine.cancel?.(jobId, 'aborted by user')
          yield {
            type: 'finish',
            reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'request aborted while waiting for Gemini reply' } },
          }
          return
        }

        const job = store.getJob(jobId)
        if (job && job.status === 'replied') {
          const isUiaInBothMode = job.replySource === 'uia' && (settings.replyMode ?? 'both') === 'both'
          if (isUiaInBothMode && mcpGraceMs > 0) {
            if (!uiaRepliedAt) uiaRepliedAt = Date.now()
            if (Date.now() - uiaRepliedAt < mcpGraceMs) {
              await waitAbortable(200, signal)
              continue
            }
          }
          let replyText = typeof job.replyText === 'string' ? job.replyText : ''
          const jobImages = Array.isArray(job.images) ? job.images : []
          const imageRefs = []
          for (const img of jobImages) {
            const ref = typeof img?.markdownRef === 'string' ? img.markdownRef.trim() : ''
            if (!ref || img.emitted) continue
            const escapedRef = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            const mdImgRe = new RegExp(`!\\[[^\\]]*\\]\\([^)]*${escapedRef}[^)]*\\)`)
            if (!mdImgRe.test(replyText)) {
              imageRefs.push(`![生成图像](${ref})`)
            }
          }
          if (imageRefs.length > 0) {
            replyText = replyText
              ? `${replyText}\n\n${imageRefs.join('\n\n')}`
              : imageRefs.join('\n\n')
            store.patchJob?.(jobId, {
              images: jobImages.map((img) => ({ ...img, emitted: true })),
            })
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          if (replyText) {
            yield { type: 'text-delta', index: 0, text: replyText }
          }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: replyText } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }

        if (job && (job.status === 'failed' || job.status === 'timeout')) {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: job.status === 'timeout' ? 'RELAY_TIMEOUT' : 'RELAY_FAILED',
                message: job.error || `relay job ${job.status}`,
              },
            },
          }
          return
        }

        await waitAbortable(250, signal)
      }

      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { code: 'RELAY_TIMEOUT', message: `timed out waiting for job ${jobId}` },
        },
      }
    },
  }

  return adapter
}
