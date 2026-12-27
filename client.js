/**
 * dsh-gemini-relay — Client 半边（DSH 原生对话布局风格）。
 *
 * 结构对齐 DSH 原生对话界面：
 * 1. 单入口：左侧栏 sidebar.panellist「Gemini 中继」+ 主视图 main。
 * 2. 顶部极简栏：状态点、标题、会话摘要、右侧「映射设置」折叠抽屉与「刷新」。
 * 3. 中部可滚动消息流：user 气泡与 assistant 回复，带任务状态标签。
 * 4. 底部居中悬浮输入框：Enter 发送、Shift+Enter 换行，右下角「测试回写」与圆形发送按钮。
 */

window.__ModuleLoader__.load({
  id: 'dsh-gemini-relay',
  factory(require) {
    'use strict'

    let reactRuntime = null
    try {
      if (typeof require === 'function') reactRuntime = require('react')
    } catch {
      reactRuntime = null
    }

    function h() {
      if (!reactRuntime || typeof reactRuntime.createElement !== 'function') {
        throw new Error('dsh-gemini-relay: React runtime unavailable')
      }
      return reactRuntime.createElement.apply(reactRuntime, arguments)
    }

    const useState =
      reactRuntime && typeof reactRuntime.useState === 'function'
        ? reactRuntime.useState
        : function (init) { return [typeof init === 'function' ? init() : init, function () {}] }
    const useEffect =
      reactRuntime && typeof reactRuntime.useEffect === 'function'
        ? reactRuntime.useEffect
        : function () {}
    const useCallback =
      reactRuntime && typeof reactRuntime.useCallback === 'function'
        ? reactRuntime.useCallback
        : function (fn) { return fn }
    const useRef =
      reactRuntime && typeof reactRuntime.useRef === 'function'
        ? reactRuntime.useRef
        : function (v) { return { current: v } }

    const API_BASE = '/plugins/dsh-gemini-relay'
    const PANEL_ID = 'dsh-gemini-relay-panel'
    const STYLE_ID = 'dsh-gemini-relay-style'

    function ensureStyle() {
      if (typeof document === 'undefined') return
      let style = document.getElementById(STYLE_ID)
      if (!style) {
        style = document.createElement('style')
        style.id = STYLE_ID
        document.head.appendChild(style)
      }
      style.textContent = [
        '.dgr-shell{display:flex;flex-direction:column;height:100%;max-height:100vh;min-height:0;overflow:hidden;background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-text-primary,inherit);font-size:14px;box-sizing:border-box;}',
        '.dgr-topbar{flex:0 0 auto;height:48px;padding:0 16px;display:flex;align-items:center;justify-content:space-between;gap:12px;border-bottom:1px solid var(--dsw-alias-border-default,rgba(128,128,128,0.16));box-sizing:border-box;}',
        '.dgr-topbar-left{display:flex;align-items:center;gap:8px;min-width:0;}',
        '.dgr-topbar-title{font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '.dgr-status-dot{width:7px;height:7px;border-radius:999px;flex:0 0 auto;background:#9aa0a6;}',
        '.dgr-status-dot.ok{background:#34a853;}',
        '.dgr-status-dot.err{background:#ea4335;}',
        '.dgr-topbar-sub{font-size:12px;opacity:0.65;white-space:nowrap;}',
        '.dgr-session-select{height:24px;max-width:170px;border-radius:6px;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,0.26));background:transparent;color:inherit;font-size:11px;padding:0 6px;outline:none;cursor:pointer;}',
        '.dgr-inline-btn{height:18px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,0.32));background:transparent;color:inherit;font-size:10px;cursor:pointer;line-height:1;}',
        '.dgr-inline-btn:hover{background:var(--dsw-alias-bg-hover,rgba(128,128,128,0.1));}',
        '.dgr-topbar-right{display:flex;align-items:center;gap:6px;flex:0 0 auto;}',
        '.dgr-icon-btn{height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,0.22));background:transparent;color:inherit;font-size:12px;cursor:pointer;display:inline-flex;align-items:center;gap:4px;}',
        '.dgr-icon-btn:hover{background:var(--dsw-alias-bg-hover,rgba(128,128,128,0.08));}',
        '.dgr-icon-btn:disabled{opacity:0.5;cursor:not-allowed;}',
        '.dgr-icon-btn.active{background:var(--dsw-alias-bg-hover,rgba(128,128,128,0.12));border-color:var(--dsw-alias-border-strong,rgba(128,128,128,0.4));}',
        '.dgr-drawer{flex:0 0 auto;border-bottom:1px solid var(--dsw-alias-border-default,rgba(128,128,128,0.16));background:var(--dsw-alias-bg-surface,rgba(128,128,128,0.03));padding:12px 16px;box-sizing:border-box;}',
        '.dgr-drawer-inner{max-width:760px;margin:0 auto;display:grid;grid-template-columns:1fr 1.6fr auto;gap:8px;align-items:end;}',
        '.dgr-drawer-row2{max-width:760px;margin:10px auto 0;padding-top:10px;border-top:1px dashed var(--dsw-alias-border-default,rgba(128,128,128,0.2));display:grid;grid-template-columns:1.4fr 118px 88px auto auto;gap:8px;align-items:end;}',
        '.dgr-check{height:32px;display:inline-flex;align-items:center;gap:5px;font-size:12px;white-space:nowrap;cursor:pointer;user-select:none;}',
        '.dgr-field{display:flex;flex-direction:column;gap:4px;min-width:0;}',
        '.dgr-label{font-size:11px;opacity:0.68;}',
        '.dgr-input{width:100%;height:32px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,0.26));border-radius:8px;padding:0 10px;font-size:12px;background:var(--dsw-alias-bg-base,transparent);color:inherit;outline:none;}',
        '.dgr-input:focus{border-color:#4285f4;}',
        '.dgr-stream{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;padding:24px 16px 12px;box-sizing:border-box;}',
        '.dgr-stream-inner{max-width:760px;margin:0 auto;display:flex;flex-direction:column;gap:18px;}',
        '.dgr-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:8px;padding:72px 16px;opacity:0.75;}',
        '.dgr-empty-logo{width:38px;height:38px;border-radius:12px;background:rgba(66,133,244,0.14);color:#4285f4;display:flex;align-items:center;justify-content:center;font-size:18px;font-weight:700;}',
        '.dgr-empty-title{font-size:16px;font-weight:600;}',
        '.dgr-empty-sub{font-size:12px;opacity:0.75;max-width:420px;line-height:1.5;}',
        '.dgr-msg{display:flex;flex-direction:column;gap:4px;}',
        '.dgr-msg.user{align-items:flex-end;}',
        '.dgr-msg.assistant{align-items:flex-start;}',
        '.dgr-bubble{max-width:85%;padding:10px 14px;border-radius:16px;font-size:14px;line-height:1.55;white-space:pre-wrap;word-break:break-word;}',
        '.dgr-msg.user .dgr-bubble{background:var(--dsw-alias-bg-surface,rgba(128,128,128,0.12));border-bottom-right-radius:4px;}',
        '.dgr-msg.assistant .dgr-bubble{background:transparent;padding:4px 2px;max-width:100%;}',
        '.dgr-meta{font-size:11px;opacity:0.6;display:flex;align-items:center;gap:6px;padding:0 4px;}',
        '.dgr-tag{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:10px;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,0.28));}',
        '.dgr-tag.replied{border-color:rgba(52,168,83,0.45);color:#1e8e3e;}',
        '.dgr-tag.waiting,.dgr-tag.sending,.dgr-tag.queued{border-color:rgba(66,133,244,0.45);color:#1a73e8;}',
        '.dgr-tag.timeout,.dgr-tag.failed{border-color:rgba(234,67,53,0.45);color:#d93025;}',
        '.dgr-err-banner{max-width:760px;margin:8px auto 0;padding:7px 12px;border-radius:8px;font-size:12px;border:1px solid rgba(234,67,53,0.4);background:rgba(234,67,53,0.06);color:#d93025;width:calc(100% - 32px);box-sizing:border-box;}',
        '.dgr-composer-wrap{flex:0 0 auto;padding:8px 16px 16px;box-sizing:border-box;}',
        '.dgr-composer{max-width:760px;margin:0 auto;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,0.28));border-radius:16px;background:var(--dsw-alias-bg-surface,rgba(128,128,128,0.04));padding:10px 12px 8px;display:flex;flex-direction:column;gap:8px;box-sizing:border-box;}',
        '.dgr-composer:focus-within{border-color:rgba(66,133,244,0.65);}',
        '.dgr-textarea{width:100%;min-height:44px;max-height:180px;border:0;outline:none;resize:none;background:transparent;color:inherit;font-size:14px;line-height:1.5;font-family:inherit;padding:2px 0;box-sizing:border-box;}',
        '.dgr-composer-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;}',
        '.dgr-composer-info{font-size:11px;opacity:0.65;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '.dgr-composer-btns{display:flex;align-items:center;gap:6px;flex:0 0 auto;}',
        '.dgr-ghost-btn{height:28px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,0.24));background:transparent;color:inherit;font-size:12px;cursor:pointer;}',
        '.dgr-ghost-btn:hover{background:var(--dsw-alias-bg-hover,rgba(128,128,128,0.08));}',
        '.dgr-send-btn{width:30px;height:30px;border-radius:999px;border:0;background:#4285f4;color:#fff;font-size:15px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;}',
        '.dgr-send-btn:disabled{opacity:0.4;cursor:not-allowed;}',
        '.dgr-nav-icon{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:5px;font-size:12px;font-weight:700;background:rgba(66,133,244,0.16);color:#4285f4;}',
      ].join('\n')
    }

    async function apiFetch(path, options) {
      const url = API_BASE + path + (path.indexOf('?') >= 0 ? '&' : '?') + '_ts=' + Date.now()
      const res = await fetch(
        url,
        Object.assign({ credentials: 'same-origin', cache: 'no-store' }, options),
      )
      const text = await res.text()
      let data = null
      try {
        data = text ? JSON.parse(text) : {}
      } catch {
        data = { raw: text }
      }
      if (!res.ok) {
        throw new Error((data && data.error) || ('HTTP ' + res.status))
      }
      return data
    }

    function buildMessagesFromJobs(jobs) {
      const out = []
      for (const job of jobs) {
        if (!job || typeof job !== 'object') continue
        const status = job.status || 'queued'
        const jobId = job.jobId || ''
        const dshSessionId = job.dshSessionId || ''
        if (typeof job.sourceText === 'string' && job.sourceText.trim() !== '') {
          out.push({ id: 'job-' + jobId + '-user', role: 'user', text: job.sourceText, status, jobId, sessionId: dshSessionId })
        }
        if (status === 'replied' || (typeof job.replyText === 'string' && job.replyText !== '')) {
          out.push({
            id: 'job-' + jobId + '-assistant',
            role: 'assistant',
            text: typeof job.replyText === 'string'
              ? job.replyText
              : '（历史回复正文未保存，仅保留状态记录）',
            status: 'replied',
            jobId,
            sessionId: dshSessionId,
          })
        }
      }
      return out
    }

    function RelayPanel(props) {
      const [status, setStatus] = useState(null)
      const [mappings, setMappings] = useState({})
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(false)
      const [driverBusy, setDriverBusy] = useState(false)
      const [gatewayBusy, setGatewayBusy] = useState(false)
      const [showSettings, setShowSettings] = useState(false)
      const [sessionId, setSessionId] = useState((props && props.sessionId) || '')
      const [sessions, setSessions] = useState([])
      const [viewSession, setViewSession] = useState('__all__')
      const [geminiUrl, setGeminiUrl] = useState('https://gemini.google.com/app')
      const [defaultGeminiUrl, setDefaultGeminiUrl] = useState('https://gemini.google.com/app')
      const [replyMode, setReplyMode] = useState('both')
      const [timeoutSec, setTimeoutSec] = useState('120')
      const [wrapPrompt, setWrapPrompt] = useState(true)
      const [settingsBusy, setSettingsBusy] = useState(false)
      const [draft, setDraft] = useState('')
      const [messages, setMessages] = useState([])
      const bottomRef = useRef(null)

      const scrollToBottom = useCallback(() => {
        try {
          if (bottomRef.current && typeof bottomRef.current.scrollIntoView === 'function') {
            bottomRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' })
          }
        } catch {}
      }, [])

      const jobsPath = useCallback((sidFilter) => {
        if (sidFilter && sidFilter !== '__all__') {
          return '/jobs?sessionId=' + encodeURIComponent(sidFilter)
        }
        return '/jobs'
      }, [])

      const refresh = useCallback(async (sidOverride) => {
        const activeFilter = typeof sidOverride === 'string' ? sidOverride : viewSession
        setLoading(true)
        setError('')
        try {
          const pair = await Promise.all([apiFetch('/status'), apiFetch('/mappings'), apiFetch(jobsPath(activeFilter))])
          setStatus(pair[0])
          if (pair[0] && pair[0].settings) {
            const st = pair[0].settings
            if (typeof st.defaultGeminiUrl === 'string') setDefaultGeminiUrl(st.defaultGeminiUrl)
            if (typeof st.replyMode === 'string') setReplyMode(st.replyMode)
            if (Number.isFinite(Number(st.timeoutMs))) setTimeoutSec(String(Math.round(Number(st.timeoutMs) / 1000)))
            if (typeof st.wrapPrompt === 'boolean') setWrapPrompt(st.wrapPrompt)
          }
          const mp = (pair[1] && pair[1].mappings) || {}
          setMappings(mp)
          const jobsRes = pair[2] || {}
          setMessages(buildMessagesFromJobs(jobsRes.jobs || []))
          if (Array.isArray(jobsRes.sessions)) setSessions(jobsRes.sessions)
          if (!sessionId) {
            const keys = Object.keys(mp)
            if (keys.length > 0) setSessionId(keys[0])
            else if (Array.isArray(jobsRes.sessions) && jobsRes.sessions.length > 0) setSessionId(jobsRes.sessions[0])
          }
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setLoading(false)
        }
      }, [sessionId, viewSession, jobsPath])

      const syncJobs = useCallback(async () => {
        try {
          const pair = await Promise.all([apiFetch('/status'), apiFetch(jobsPath(viewSession))])
          setStatus(pair[0])
          const jobsRes = pair[1] || {}
          setMessages(buildMessagesFromJobs(jobsRes.jobs || []))
          if (Array.isArray(jobsRes.sessions)) setSessions(jobsRes.sessions)
        } catch {}
      }, [viewSession, jobsPath])

      useEffect(() => {
        ensureStyle()
        refresh()
      }, [])

      const hasActiveJobs = messages.some(
        (m) => m.status === 'queued' || m.status === 'sending' || m.status === 'waiting',
      )

      useEffect(() => {
        if (!hasActiveJobs) return undefined
        const timer = setInterval(() => { void syncJobs() }, 1500)
        return () => clearInterval(timer)
      }, [hasActiveJobs, syncJobs])

      useEffect(() => {
        scrollToBottom()
      }, [messages.length, scrollToBottom])

      const onBind = useCallback(async () => {
        const sid = sessionId.trim()
        const url = geminiUrl.trim()
        if (!sid || !url) {
          setError('请填写 DSH 会话 ID 和 Gemini 会话 URL')
          return
        }
        setLoading(true)
        setError('')
        try {
          await apiFetch('/mappings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sid, geminiConversationUrl: url }),
          })
          setShowSettings(false)
          await refresh()
        } catch (err) {
          setError(String((err && err.message) || err))
          setLoading(false)
        }
      }, [sessionId, geminiUrl, refresh])

      const onSend = useCallback(async () => {
        const sid = sessionId.trim()
        const text = draft.trim()
        if (!text) return
        if (!sid) {
          setShowSettings(true)
          setError('请先在上方填写 DSH 会话 ID')
          return
        }
        const localId = 'local-' + Date.now()
        setMessages((prev) =>
          prev.concat([{ id: localId, role: 'user', text, status: 'sending', jobId: '' }]),
        )
        setDraft('')
        setError('')
        setLoading(true)
        try {
          const data = await apiFetch('/send', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sid, text }),
          })
          setMessages((prev) =>
            prev.map((m) =>
              m.id === localId ? Object.assign({}, m, { jobId: data.jobId || '', status: data.status || 'queued' }) : m,
            ),
          )
          await refresh()
        } catch (err) {
          setMessages((prev) =>
            prev.map((m) => (m.id === localId ? Object.assign({}, m, { status: 'failed' }) : m)),
          )
          setError(String((err && err.message) || err))
          setLoading(false)
        }
      }, [sessionId, draft, refresh])

      const onTestReply = useCallback(async () => {
        const sid = sessionId.trim() || 'session-smoke'
        const text = draft.trim() || '来自 Gemini 中继的测试回写消息（不触发本地模型推理）。'
        const jobId = 'job-ui-' + Date.now()
        setError('')
        setLoading(true)
        try {
          const data = await apiFetch('/reply', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sid, jobId, text, source: 'manual' }),
          })
          setDraft('')
          await refresh()
        } catch (err) {
          setError(String((err && err.message) || err))
          setLoading(false)
        }
      }, [sessionId, draft, refresh])

      const onToggleDriver = useCallback(async () => {
        const running = Boolean(status && status.driver && status.driver.running)
        setDriverBusy(true)
        setError('')
        try {
          await apiFetch(running ? '/driver/stop' : '/driver/start', { method: 'POST' })
          await refresh()
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setDriverBusy(false)
        }
      }, [status, refresh])

      const onStartGateway = useCallback(async () => {
        setGatewayBusy(true)
        setError('')
        try {
          await apiFetch('/gateway/start', { method: 'POST' })
          await refresh()
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setGatewayBusy(false)
        }
      }, [refresh])

      const onSelectViewSession = useCallback(async (e) => {
        const next = e.target.value || '__all__'
        setViewSession(next)
        if (next !== '__all__') setSessionId(next)
        await refresh(next)
      }, [refresh])

      const onRetryMessage = useCallback(async (msg) => {
        const sid = (msg && msg.sessionId) || sessionId.trim()
        const text = (msg && msg.text) || ''
        if (!sid || !text) return
        setLoading(true)
        setError('')
        try {
          await apiFetch('/send', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sid, text }),
          })
          await refresh()
        } catch (err) {
          setError(String((err && err.message) || err))
          setLoading(false)
        }
      }, [sessionId, refresh])

      const onClearHistory = useCallback(async () => {
        const targetSid = viewSession !== '__all__' ? viewSession : undefined
        const tip = targetSid
          ? '确认清空会话 ' + targetSid.slice(0, 18) + '… 的历史记录吗？（不会删除会话映射）'
          : '确认清空全部中继历史记录吗？（不会删除会话映射）'
        if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(tip)) {
          return
        }
        setLoading(true)
        setError('')
        try {
          await apiFetch('/jobs/clear', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(targetSid ? { sessionId: targetSid } : {}),
          })
          await refresh()
        } catch (err) {
          setError(String((err && err.message) || err))
          setLoading(false)
        }
      }, [viewSession, refresh])

      const onSaveSettings = useCallback(async () => {
        const secNum = Number(timeoutSec)
        const timeoutMs = Number.isFinite(secNum) ? Math.min(600, Math.max(15, Math.round(secNum))) * 1000 : 120000
        setSettingsBusy(true)
        setError('')
        try {
          await apiFetch('/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              defaultGeminiUrl: defaultGeminiUrl.trim() || 'https://gemini.google.com/app',
              replyMode,
              timeoutMs,
              wrapPrompt: Boolean(wrapPrompt),
            }),
          })
          setShowSettings(false)
          await refresh()
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setSettingsBusy(false)
        }
      }, [defaultGeminiUrl, replyMode, timeoutSec, wrapPrompt, refresh])

      const onKeyDown = useCallback(
        (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            onSend()
          }
        },
        [onSend],
      )

      const counts = (status && status.counts) || {}
      const online = Boolean(status && status.ok)
      const driverRunning = Boolean(status && status.driver && status.driver.running)
      const gatewayRunning = Boolean(status && status.gateway && status.gateway.running)
      const driverLabel = driverBusy
        ? (driverRunning ? '停止中…' : '启动中…')
        : (driverRunning ? '停止驱动' : '启动驱动')
      const gatewayLabel = gatewayBusy
        ? '拉起中…'
        : (gatewayRunning ? '网关在线' : '拉起网关')
      const sessionOptions = ['__all__'].concat(
        sessions.filter((sid) => sid && sid !== '__all__'),
      )

      return h(
        'div',
        { className: 'dgr-shell' },
        h(
          'div',
          { className: 'dgr-topbar' },
          h(
            'div',
            { className: 'dgr-topbar-left' },
            h('span', { className: 'dgr-status-dot ' + (online ? 'ok' : error ? 'err' : '') }),
            h('span', { className: 'dgr-topbar-title' }, 'Gemini 中继'),
            h(
              'select',
              {
                className: 'dgr-session-select',
                value: viewSession,
                title: '按 DSH 会话筛选消息记录',
                onChange: onSelectViewSession,
              },
              sessionOptions.map((sid) =>
                h(
                  'option',
                  { key: sid, value: sid },
                  sid === '__all__'
                    ? '全部会话'
                    : (sid.slice(0, 16) + (sid.length > 16 ? '…' : '')),
                ),
              ),
            ),
            h('span', { className: 'dgr-topbar-sub' }, '已回 ' + (counts.replied || 0) + ' / 等待 ' + (counts.waiting || 0)),
          ),
          h(
            'div',
            { className: 'dgr-topbar-right' },
            h(
              'button',
              {
                type: 'button',
                className: 'dgr-icon-btn',
                disabled: loading || !online || messages.length === 0,
                title: viewSession !== '__all__' ? '清空当前筛选会话的历史记录' : '清空全部历史记录',
                onClick: onClearHistory,
              },
              '清空',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dgr-icon-btn' + (gatewayRunning ? ' active' : ''),
                disabled: gatewayBusy || !online || gatewayRunning,
                title: 'DSH MCP Gateway (' + ((status && status.gateway && status.gateway.url) || 'http://127.0.0.1:8791') + ')：' + (gatewayRunning ? '运行中' : '未启动，点击拉起'),
                onClick: onStartGateway,
              },
              h('span', { className: 'dgr-status-dot ' + (gatewayRunning ? 'ok' : '') }),
              gatewayLabel,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dgr-icon-btn' + (driverRunning ? ' active' : ''),
                disabled: driverBusy || !online,
                title: 'desktop-driver (' + ((status && status.driverUrl) || '127.0.0.1:8795') + ')：' + (driverRunning ? '运行中' : '未启动'),
                onClick: onToggleDriver,
              },
              h('span', { className: 'dgr-status-dot ' + (driverRunning ? 'ok' : '') }),
              driverLabel,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dgr-icon-btn' + (showSettings ? ' active' : ''),
                onClick: () => setShowSettings((v) => !v),
              },
              '路由设置',
            ),
            h(
              'button',
              { type: 'button', className: 'dgr-icon-btn', disabled: loading, onClick: refresh },
              loading ? '刷新中' : '刷新',
            ),
          ),
        ),
        showSettings
          ? h(
              'div',
              { className: 'dgr-drawer' },
              h(
                'div',
                { className: 'dgr-drawer-inner' },
                h(
                  'div',
                  { className: 'dgr-field' },
                  h('span', { className: 'dgr-label' }, 'DSH 会话 ID'),
                  h('input', {
                    className: 'dgr-input',
                    value: sessionId,
                    placeholder: 'session-xxxx',
                    onChange: (e) => setSessionId(e.target.value),
                  }),
                ),
                h(
                  'div',
                  { className: 'dgr-field' },
                  h('span', { className: 'dgr-label' }, 'Gemini 会话 URL（' + ((status && status.driverUrl) || '127.0.0.1:8795') + '）'),
                  h('input', {
                    className: 'dgr-input',
                    value: geminiUrl,
                    onChange: (e) => setGeminiUrl(e.target.value),
                  }),
                ),
                h(
                  'button',
                  { type: 'button', className: 'dgr-icon-btn', disabled: loading, onClick: onBind },
                  '保存映射',
                ),
              ),
              h(
                'div',
                { className: 'dgr-drawer-row2' },
                h(
                  'div',
                  { className: 'dgr-field' },
                  h('span', { className: 'dgr-label' }, '默认目标 Gemini URL'),
                  h('input', {
                    className: 'dgr-input',
                    value: defaultGeminiUrl,
                    placeholder: 'https://gemini.google.com/app',
                    onChange: (e) => setDefaultGeminiUrl(e.target.value),
                  }),
                ),
                h(
                  'div',
                  { className: 'dgr-field' },
                  h('span', { className: 'dgr-label' }, '回传模式'),
                  h(
                    'select',
                    {
                      className: 'dgr-input',
                      value: replyMode,
                      onChange: (e) => setReplyMode(e.target.value),
                    },
                    h('option', { value: 'both' }, 'MCP + UIA'),
                    h('option', { value: 'mcp' }, '仅 MCP'),
                    h('option', { value: 'uia' }, '仅 UIA'),
                  ),
                ),
                h(
                  'div',
                  { className: 'dgr-field' },
                  h('span', { className: 'dgr-label' }, '超时(秒)'),
                  h('input', {
                    className: 'dgr-input',
                    type: 'number',
                    min: 15,
                    max: 600,
                    value: timeoutSec,
                    onChange: (e) => setTimeoutSec(e.target.value),
                  }),
                ),
                h(
                  'label',
                  { className: 'dgr-check', title: '关闭后不附加 [DSH_RELAY ...] 与 relay_reply 说明（仅 UIA 模式下自动关闭）' },
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(wrapPrompt),
                    onChange: (e) => setWrapPrompt(e.target.checked),
                  }),
                  '封装协议头',
                ),
                h(
                  'button',
                  { type: 'button', className: 'dgr-icon-btn', disabled: settingsBusy, onClick: onSaveSettings },
                  settingsBusy ? '保存中' : '保存策略',
                ),
              ),
            )
          : null,
        error ? h('div', { className: 'dgr-err-banner' }, '错误：' + error) : null,
        h(
          'div',
          { className: 'dgr-stream' },
          h(
            'div',
            { className: 'dgr-stream-inner' },
            messages.length === 0
              ? h(
                  'div',
                  { className: 'dgr-empty' },
                  h('div', { className: 'dgr-empty-logo' }, 'G'),
                  h('div', { className: 'dgr-empty-title' }, 'Gemini 桌面中继会话'),
                  h(
                    'div',
                    { className: 'dgr-empty-sub' },
                    '直接在这里输入消息（Enter 发送，Shift+Enter 换行），插件会按 FIFO 队列投递到 Gemini Desktop 并把回复原样写回，不消耗 DSH 本地模型。已映射会话：' + Object.keys(mappings).length,
                  ),
                )
              : messages.map((m) =>
                  h(
                    'div',
                    { key: m.id, className: 'dgr-msg ' + m.role },
                    h('div', { className: 'dgr-bubble' }, m.text),
                    h(
                      'div',
                      { className: 'dgr-meta' },
                      m.role === 'user' ? '已发出' : 'Gemini',
                      m.status ? h('span', { className: 'dgr-tag ' + m.status }, m.status) : null,
                      m.jobId ? h('span', null, m.jobId.slice(0, 14)) : null,
                      m.role === 'user' && (m.status === 'failed' || m.status === 'timeout')
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'dgr-inline-btn',
                              disabled: loading,
                              onClick: () => onRetryMessage(m),
                            },
                            '重试',
                          )
                        : null,
                    ),
                  ),
                ),
            h('div', { ref: bottomRef }),
          ),
        ),
        h(
          'div',
          { className: 'dgr-composer-wrap' },
          h(
            'div',
            { className: 'dgr-composer' },
            h('textarea', {
              className: 'dgr-textarea',
              value: draft,
              placeholder: '给 Gemini Desktop 发消息…（Enter 发送，Shift+Enter 换行）',
              onChange: (e) => setDraft(e.target.value),
              onKeyDown,
            }),
            h(
              'div',
              { className: 'dgr-composer-bar' },
              h(
                'span',
                { className: 'dgr-composer-info' },
                online ? '中继已连接 v' + status.version + ' · 排队 ' + (counts.queued || 0) : '未连接插件后端',
              ),
              h(
                'div',
                { className: 'dgr-composer-btns' },
                h(
                  'button',
                  { type: 'button', className: 'dgr-ghost-btn', disabled: loading, onClick: onTestReply },
                  '测试回写',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dgr-send-btn',
                    title: '发送到 Gemini',
                    disabled: loading || !draft.trim(),
                    onClick: onSend,
                  },
                  '↑',
                ),
              ),
            ),
          ),
        ),
      )
    }

    function NavIcon() {
      return h('span', { className: 'dgr-nav-icon', 'aria-hidden': 'true' }, 'G')
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyle()
        if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return

        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 85,
              label: () => 'Gemini 中继',
            },
            NavIcon,
          ),
        )

        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
            },
            (props) => h(RelayPanel, props),
          ),
        )
      },
    }
  },
})
