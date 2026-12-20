import type { MiddlewareHandler } from 'hono'
import { isBlockedHost } from '@uni-course/core'

const defaultLoopbackHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function normalizeHostname(hostname: string): string {
  const lower = hostname.toLowerCase()
  const withoutBrackets = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
  return withoutBrackets.endsWith('.') ? withoutBrackets.slice(0, -1) : withoutBrackets
}

function buildAllowedHosts(extraHosts?: readonly string[]): Set<string> {
  const allowed = new Set<string>()
  for (const host of defaultLoopbackHosts) {
    allowed.add(normalizeHostname(host))
  }
  if (extraHosts) {
    for (const host of extraHosts) {
      const trimmed = host.trim()
      if (trimmed && trimmed !== '0.0.0.0' && trimmed !== '::' && trimmed !== '[::]') {
        allowed.add(normalizeHostname(trimmed))
      }
    }
  }
  return allowed
}

function isValidPort(portStr: string): boolean {
  if (!/^\d{1,5}$/.test(portStr)) {
    return false
  }
  const port = Number(portStr)
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

function parseHostHeader(rawHost: string): string | undefined {
  if (!rawHost || /[\s,@/\\?#]/.test(rawHost)) {
    return undefined
  }
  if (rawHost.startsWith('[')) {
    const match = rawHost.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/)
    const bracketedHost = match?.[1]
    if (bracketedHost === undefined || bracketedHost === '') {
      return undefined
    }
    if (match?.[2] !== undefined && !isValidPort(match[2])) {
      return undefined
    }
    return bracketedHost.toLowerCase()
  }
  const colonIdx = rawHost.indexOf(':')
  if (colonIdx === -1) {
    return rawHost.toLowerCase()
  }
  if (rawHost.includes(':', colonIdx + 1)) {
    return undefined
  }
  const portStr = rawHost.slice(colonIdx + 1)
  return isValidPort(portStr) ? rawHost.slice(0, colonIdx).toLowerCase() : undefined
}

function parseValidatedHttpUrl(
  rawUrl: string,
  allowedHosts: ReadonlySet<string>,
  originOnly: boolean,
): URL | undefined {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return undefined
  }
  if (originOnly && (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '')) {
    return undefined
  }
  return allowedHosts.has(normalizeHostname(parsed.hostname)) ? parsed : undefined
}

export function createLocalOriginGuard(options?: { allowedHosts?: readonly string[] }): MiddlewareHandler {
  const allowedHosts = buildAllowedHosts(options?.allowedHosts)

  return async (c, next) => {
    const hostHeader = c.req.header('host')
    let expectedOrigin: string
    try {
      const reqUrl = new URL(c.req.url)
      if (reqUrl.protocol !== 'http:' && reqUrl.protocol !== 'https:') {
        return c.json({ error: 'Forbidden protocol' }, 403)
      }
      if (!allowedHosts.has(normalizeHostname(reqUrl.hostname))) {
        return c.json({ error: 'Forbidden host' }, 403)
      }
      if (hostHeader !== undefined) {
        const parsedHost = parseHostHeader(hostHeader)
        if (parsedHost === undefined || !allowedHosts.has(parsedHost)) {
          return c.json({ error: 'Forbidden host' }, 403)
        }
        expectedOrigin = new URL(`${reqUrl.protocol}//${hostHeader}`).origin
      } else {
        expectedOrigin = reqUrl.origin
      }
    } catch {
      return c.json({ error: 'Invalid request URL' }, 400)
    }

    const isApi = c.req.path === '/api' || c.req.path.startsWith('/api/')
    if (isApi) {
      const method = c.req.method
      const isStateChanging = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
      const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase()
      if (secFetchSite !== undefined && secFetchSite !== '') {
        if (secFetchSite === 'cross-site') {
          return c.json({ error: 'Cross-site request forbidden' }, 403)
        }
        if (isStateChanging && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
          return c.json({ error: 'Cross-site request forbidden' }, 403)
        }
      }

      const origin = c.req.header('origin')
      if (origin !== undefined) {
        const parsedOrigin = parseValidatedHttpUrl(origin, allowedHosts, true)
        if (parsedOrigin === undefined || parsedOrigin.origin !== expectedOrigin) {
          return c.json({ error: 'Cross-origin request forbidden' }, 403)
        }
      } else if (isStateChanging) {
        const referer = c.req.header('referer')
        if (referer !== undefined) {
          const parsedReferer = parseValidatedHttpUrl(referer, allowedHosts, false)
          if (parsedReferer === undefined || parsedReferer.origin !== expectedOrigin) {
            return c.json({ error: 'Cross-origin referer forbidden' }, 403)
          }
        }
      }

      if (method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: { 'X-Content-Type-Options': 'nosniff' },
        })
      }
    }

    await next()
    if (!c.res.headers.has('X-Content-Type-Options')) {
      try {
        c.res.headers.set('X-Content-Type-Options', 'nosniff')
      } catch {
        // Ignore immutable synthetic responses
      }
    }
    return undefined
  }
}

function isControlCharCode(code: number): boolean {
  return code < 32 || code === 127
}

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isControlCharCode(value.charCodeAt(i))) {
      return true
    }
  }
  return false
}

export function sanitizeHeaderFilename(value: string, fallback: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!
    if (isControlCharCode(value.charCodeAt(i)) || '\\/:*?"<>|'.includes(ch)) {
      out += '-'
    } else {
      out += ch
    }
  }
  return out.trim() || fallback
}

export function isSafeId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 128 &&
    value !== '.' &&
    value !== '..' &&
    !/[\\/\0]/.test(value) &&
    !value.includes('..')
  )
}

export function validateGatewayBaseUrl(rawUrl: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return '网关 URL 格式无效'
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '网关 URL 仅支持 http:// 或 https:// 协议'
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return '网关 URL 不允许包含用户名或密码'
  }
  if (isBlockedHost(parsed.hostname, { allowPrivateNetwork: true })) {
    return '网关 URL 主机地址不受支持'
  }
  return undefined
}
