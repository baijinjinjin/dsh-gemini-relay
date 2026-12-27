import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const DEFAULT_STATE_PATH = join(homedir(), '.dsh', 'gemini-relay', 'state.json')
export const MAX_JOBS = 200
const TERMINAL_JOB_STATES = new Set(['replied', 'timeout', 'failed'])

export function defaultSettings() {
  return {
    defaultGeminiUrl: 'https://gemini.google.com/app',
    replyMode: 'both',
    timeoutMs: 120_000,
    wrapPrompt: true,
  }
}

export function normalizeSettings(raw) {
  const base = defaultSettings()
  if (!raw || typeof raw !== 'object') return base
  const replyMode = raw.replyMode === 'mcp' || raw.replyMode === 'uia' || raw.replyMode === 'both'
    ? raw.replyMode
    : base.replyMode
  const timeoutRaw = Number(raw.timeoutMs)
  const timeoutMs = Number.isFinite(timeoutRaw)
    ? Math.min(600_000, Math.max(15_000, Math.round(timeoutRaw)))
    : base.timeoutMs
  const defaultGeminiUrl = typeof raw.defaultGeminiUrl === 'string' && raw.defaultGeminiUrl.trim() !== ''
    ? raw.defaultGeminiUrl.trim()
    : base.defaultGeminiUrl
  const wrapPrompt = typeof raw.wrapPrompt === 'boolean' ? raw.wrapPrompt : base.wrapPrompt
  return { defaultGeminiUrl, replyMode, timeoutMs, wrapPrompt }
}

export function emptyState() {
  return {
    version: 1,
    settings: {},
    mappings: {},
    jobs: {},
  }
}

/**
 * 持久化 ~/.dsh/gemini-relay/state.json（原子写：先写 .tmp 再 rename）。
 */
export class StateStore {
  constructor(filePath = process.env.DSH_GEMINI_RELAY_STATE || DEFAULT_STATE_PATH) {
    this.filePath = filePath
    this.state = emptyState()
    this.load()
  }

  load() {
    if (!existsSync(this.filePath)) {
      this.state = emptyState()
      return this.state
    }
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        this.state = {
          version: 1,
          settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {},
          mappings: parsed.mappings && typeof parsed.mappings === 'object' ? parsed.mappings : {},
          jobs: parsed.jobs && typeof parsed.jobs === 'object' ? parsed.jobs : {},
        }
      }
    } catch {
      // 损坏时不阻塞启动，保留空状态等待覆盖写入
      this.state = emptyState()
    }
    return this.state
  }

  save() {
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true })
    const tmp = `${this.filePath}.tmp`
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8')
    renameSync(tmp, this.filePath)
  }

  getSettings() {
    return normalizeSettings(this.state.settings)
  }

  updateSettings(patch) {
    const next = normalizeSettings({ ...this.getSettings(), ...(patch && typeof patch === 'object' ? patch : {}) })
    this.state.settings = next
    this.save()
    return next
  }

  getMapping(sessionId) {
    return this.state.mappings[sessionId]
  }

  upsertMapping(sessionId, patch) {
    const prev = this.state.mappings[sessionId] ?? {}
    const next = { ...prev, ...patch, updatedAt: Date.now() }
    this.state.mappings[sessionId] = next
    this.save()
    return next
  }

  listMappings() {
    return { ...this.state.mappings }
  }

  getJob(jobId) {
    return this.state.jobs[jobId]
  }

  setJob(jobId, record) {
    this.state.jobs[jobId] = record
    this.pruneJobs(MAX_JOBS)
    this.save()
    return record
  }

  pruneJobs(maxJobs = MAX_JOBS) {
    const entries = Object.entries(this.state.jobs)
    if (entries.length <= maxJobs) return 0
    const terminal = entries
      .filter(([, j]) => j && TERMINAL_JOB_STATES.has(j.status))
      .sort((a, b) => (a[1].updatedAt ?? a[1].createdAt ?? 0) - (b[1].updatedAt ?? b[1].createdAt ?? 0))
    let removed = 0
    let excess = entries.length - maxJobs
    for (const [id] of terminal) {
      if (excess <= 0) break
      delete this.state.jobs[id]
      removed++
      excess--
    }
    return removed
  }

  patchJob(jobId, patch) {
    const prev = this.state.jobs[jobId]
    if (!prev) return undefined
    const next = { ...prev, ...patch, updatedAt: Date.now() }
    this.state.jobs[jobId] = next
    this.save()
    return next
  }

  listJobs(sessionId) {
    const all = Object.values(this.state.jobs)
    if (!sessionId) return all
    return all.filter((j) => j && j.dshSessionId === sessionId)
  }

  clearJobs(sessionId) {
    let removed = 0
    if (!sessionId) {
      removed = Object.keys(this.state.jobs).length
      this.state.jobs = {}
      for (const sid of Object.keys(this.state.mappings)) {
        if (this.state.mappings[sid]?.activeJobId) {
          this.state.mappings[sid] = { ...this.state.mappings[sid], activeJobId: null, updatedAt: Date.now() }
        }
      }
    } else {
      for (const [id, job] of Object.entries(this.state.jobs)) {
        if (job && job.dshSessionId === sessionId) {
          delete this.state.jobs[id]
          removed++
        }
      }
      if (this.state.mappings[sessionId]?.activeJobId) {
        this.state.mappings[sessionId] = { ...this.state.mappings[sessionId], activeJobId: null, updatedAt: Date.now() }
      }
    }
    if (removed > 0) this.save()
    return removed
  }
}
