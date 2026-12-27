/**
 * 暴露给网关 / MCP 的 3 个最小工具定义。
 */
export function buildRelayTools(engine) {
  return [
    {
      name: 'relay_reply',
      description:
        'Idempotently write a Gemini Desktop reply back into the target DSH relay session as an assistant message without triggering the local DSH model.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target DSH relay session ID.' },
          jobId: { type: 'string', description: 'Relay job ID for idempotent deduplication.' },
          text: { type: 'string', description: 'Final reply text from Gemini.' },
          source: { type: 'string', enum: ['mcp', 'cdp', 'uia', 'manual'], description: 'Reply channel source.' },
        },
        required: ['sessionId', 'jobId', 'text'],
        additionalProperties: false,
      },
      async execute(args) {
        return engine.reply({
          sessionId: args?.sessionId,
          jobId: args?.jobId,
          text: args?.text,
          source: args?.source ?? 'mcp',
        })
      },
    },
    {
      name: 'relay_status',
      description: 'Get the current state, elapsed time, error reason, and reply status for one relay job.',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: { type: 'string', description: 'Relay job ID.' },
        },
        required: ['jobId'],
        additionalProperties: false,
      },
      async execute(args) {
        return engine.getStatus(args?.jobId)
      },
    },
    {
      name: 'relay_send',
      description: 'Enqueue a message for FIFO forwarding to Gemini Desktop using the relay lock and state machine.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Source DSH relay session ID.' },
          text: { type: 'string', description: 'Original user message to forward.' },
          messageId: { type: 'string', description: 'Optional user message ID for deduplication.' },
          timeoutMs: { type: 'number', description: 'Optional timeout override in milliseconds.' },
        },
        required: ['sessionId', 'text'],
        additionalProperties: false,
      },
      async execute(args) {
        const result = await engine.enqueue({
          sessionId: args?.sessionId,
          text: args?.text,
          messageId: args?.messageId,
          timeoutMs: args?.timeoutMs,
        })
        return {
          ok: true,
          duplicate: result.duplicate,
          jobId: result.job.jobId,
          status: result.job.status,
          sessionId: result.job.dshSessionId,
        }
      },
    },
  ]
}
