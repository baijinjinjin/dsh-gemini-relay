const HEADER_RE = /^\[DSH_RELAY\s+sid=([^\s\]]+)\s+job=([^\s\]]+)\]\r?\n?/

/**
 * 封装发往 Gemini Desktop 的消息体，保留用户原始提问并附上回传提示。
 */
export function wrapRelayPrompt({ sessionId, jobId, text }) {
  const sid = String(sessionId ?? '').trim()
  const job = String(jobId ?? '').trim()
  const body = String(text ?? '')
  return `[DSH_RELAY sid=${sid} job=${job}]\n${body}\n[reply via relay_reply(sessionId,jobId,text); do not repeat]`
}

/**
 * 解析 [DSH_RELAY sid=... job=...] 头信息。
 */
export function parseRelayHeader(text) {
  const match = HEADER_RE.exec(String(text ?? ''))
  if (!match) return undefined
  return {
    sessionId: match[1],
    jobId: match[2],
    body: String(text).slice(match[0].length),
  }
}
