/**
 * 无循环会话回写适配器：
 * 仅向指定 DSH 会话写入 assistant 消息事件并通知前端刷新，
 * 绝不调用 llm/stream，也绝不把消息重新放入转发队列。
 */
export function createSessionAdapter(ctx) {
  const getSessions = () => (typeof ctx?.get === 'function' ? ctx.get('sessions') : undefined)
  const getEvents = () => (typeof ctx?.get === 'function' ? ctx.get('events') : undefined)

  async function appendAssistantMessage({ sessionId, text, jobId, source = 'mcp' }) {
    const sessions = getSessions()
    const now = Date.now()
    const messageId = `relay-msg-${jobId}`
    const payload = {
      id: messageId,
      role: 'assistant',
      content: String(text ?? ''),
      text: String(text ?? ''),
      createdAt: now,
      metadata: {
        relay: true,
        relayJobId: jobId,
        relaySource: source,
        // 明确标记来源，便于前端与钩子识别并跳过二次转发
        skipRelayForward: true,
      },
    }

    // 按 DSH 不同版本的 SessionStore API 渐进适配（零核心修改）
    if (sessions) {
      if (typeof sessions.appendMessage === 'function') {
        await sessions.appendMessage(sessionId, payload)
      } else {
        const session = typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
        if (session) {
          if (typeof session.appendEvent === 'function') {
            await session.appendEvent({ type: 'assistant/message', data: payload, timestamp: now })
          } else if (typeof session.appendMessage === 'function') {
            await session.appendMessage(payload)
          } else if (Array.isArray(session.messages)) {
            session.messages.push(payload)
          }
        } else if (typeof sessions.appendEvent === 'function') {
          await sessions.appendEvent(sessionId, { type: 'assistant/message', data: payload, timestamp: now })
        }
      }
    }

    // 广播轻量事件通知前端刷新（不触发模型推理）
    const events = getEvents()
    if (events && typeof events.emit === 'function') {
      try {
        events.emit('dsh-gemini-relay/replied', {
          sessionId,
          jobId,
          messageId,
          source,
          timestamp: now,
        })
      } catch {
        // 事件广播失败不影响持久化结果
      }
    }

    return { messageId, persistedVia: sessions ? 'sessions' : 'noop' }
  }

  return { appendAssistantMessage }
}
