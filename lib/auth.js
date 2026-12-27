import { timingSafeEqual } from 'node:crypto'

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export function isLoopbackAddress(remoteAddress) {
  if (!remoteAddress) return false
  return LOOPBACK_ADDRS.has(String(remoteAddress).trim())
}

/**
 * 校验 Bearer Token（当配置了 sharedToken 时启用常量时间比较）。
 */
export function verifyBearerToken(authHeader, sharedToken) {
  if (!sharedToken) return true
  const raw = String(authHeader ?? '')
  const match = /^Bearer\s+(.+)$/i.exec(raw)
  if (!match) return false
  const a = Buffer.from(match[1].trim(), 'utf8')
  const b = Buffer.from(String(sharedToken).trim(), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * 校验本地 HTTP 请求是否允许访问（仅环回 + 可选共享密钥）。
 */
export function checkLocalAuth(req, sharedToken) {
  const addr = req.socket?.remoteAddress
  if (!isLoopbackAddress(addr)) {
    return { ok: false, status: 403, error: 'only loopback requests are allowed' }
  }
  if (!verifyBearerToken(req.headers?.authorization, sharedToken)) {
    return { ok: false, status: 401, error: 'invalid or missing bearer token' }
  }
  return { ok: true }
}
