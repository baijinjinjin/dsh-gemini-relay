/**
 * 暴露给网关 / MCP 的 4 个最小工具定义。
 */
export function buildRelayTools(engine, { requestMediaCapture = null } = {}) {
  const tools = [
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

  if (typeof requestMediaCapture === 'function') {
    tools.push({
      name: 'relay_send_image',
      description:
        'Send a generated image from the open Gemini web tab back into the target DSH session workspace via the local Gemini Image Bridge extension.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target DSH session ID.' },
          jobId: { type: 'string', description: 'Relay job ID to attach the image to.' },
          imageIndex: {
            type: 'number',
            description: 'Optional 0-based index of the generated image on the page. Omit or use -1 for the latest generated image.',
          },
          tabUrlContains: {
            type: 'string',
            description: 'Optional substring to match a specific Gemini tab URL.',
          },
          timeoutMs: {
            type: 'number',
            description: 'Optional wait timeout in milliseconds (default 20000).',
          },
        },
        required: ['sessionId', 'jobId'],
        additionalProperties: false,
      },
      async execute(args) {
        return requestMediaCapture({
          sessionId: args?.sessionId,
          jobId: args?.jobId,
          imageIndex: Number.isInteger(args?.imageIndex) ? args.imageIndex : -1,
          tabUrlContains: typeof args?.tabUrlContains === 'string' ? args.tabUrlContains.trim() : '',
          timeoutMs: Number.isFinite(args?.timeoutMs) ? args.timeoutMs : 20_000,
        })
      },
    })
  }

  return tools
}
