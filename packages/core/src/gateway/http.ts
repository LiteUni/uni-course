import type { LookupAddress, LookupOptions } from 'node:dns'
import { Buffer } from 'node:buffer'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { defaultGatewayApiKey, hasNoControlChars, isBlockedHost, normalizeHostForCheck } from '../config/settings.ts'

const maxGatewayJsonBytes = 32 * 1024 * 1024
const maxGatewayErrorBytes = 64 * 1024
const maxSseResponseBytes = 32 * 1024 * 1024
const maxSseBufferChars = 8 * 1024 * 1024

export class GatewayUrlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GatewayUrlError'
  }
}

export function redactSecrets(text: string, extraSecrets?: readonly string[]): string {
  let out = text
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/((?:x-api-key|api[_-]?key|authorization|token|secret)["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[REDACTED]')
    .replace(/\b(?:sk|exa)-[\w-]{12,}\b/g, '[REDACTED]')

  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (!secret) {
        continue
      }
      if (secret === defaultGatewayApiKey) {
        out = out.replace(/(?<![-\w])magpie(?![-\w])/g, '[REDACTED]')
      } else if (secret.length >= 4) {
        out = out.replaceAll(secret, '[REDACTED]')
      }
    }
  }
  return out
}

function sanitizeUrlForError(urlString: string): string {
  try {
    const parsed = new URL(urlString)
    parsed.username = ''
    parsed.password = ''
    parsed.hash = ''
    for (const key of parsed.searchParams.keys()) {
      if (/key|token|secret|auth|pass/i.test(key)) {
        parsed.searchParams.set(key, 'REDACTED')
      }
    }
    return parsed.toString()
  } catch {
    return '[INVALID URL]'
  }
}

function extractHeaderSecrets(headers: Record<string, string>): string[] {
  const secrets: string[] = []
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === 'authorization' || lower === 'x-api-key') {
      secrets.push(value)
      if (lower === 'authorization' && /^bearer\s+/i.test(value)) {
        secrets.push(value.replace(/^bearer\s+/i, '').trim())
      }
    }
  }
  return secrets
}

export class GatewayHttpError extends Error {
  readonly status: number
  readonly body: string

  constructor(status: number, body: string, url: string, extraSecrets?: readonly string[]) {
    const safeBody = redactSecrets(body.slice(0, 4096), extraSecrets)
    const safeUrl = sanitizeUrlForError(url)
    super(`Gateway HTTP ${status} for ${safeUrl}: ${safeBody.slice(0, 400)}`)
    this.name = 'GatewayHttpError'
    this.status = status
    this.body = safeBody
  }
}

function safeGatewayLookup(
  hostname: string,
  opts: LookupOptions,
  cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
): void {
  dns.lookup(hostname, opts, (err, address, family) => {
    if (err) {
      cb(err, '')
      return
    }
    if (Array.isArray(address)) {
      const safe = address.filter(entry => !isBlockedHost(entry.address, { allowPrivateNetwork: true }))
      if (safe.length === 0) {
        cb(new GatewayUrlError('Resolved gateway IP address is blocked'), [])
        return
      }
      cb(null, safe)
      return
    }
    if (isBlockedHost(address, { allowPrivateNetwork: true })) {
      cb(new GatewayUrlError('Resolved gateway IP address is blocked'), '')
      return
    }
    cb(null, address, family)
  })
}

function buildTransportOptions(urlString: string, method: string, headers: Record<string, string>) {
  if (!hasNoControlChars(urlString)) {
    throw new GatewayUrlError('Invalid gateway URL: control characters are not allowed')
  }

  let url: URL
  try {
    url = new URL(urlString)
  } catch {
    throw new GatewayUrlError('Invalid gateway URL')
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new GatewayUrlError(`Unsupported gateway URL protocol: ${url.protocol}`)
  }
  if (!url.hostname || url.username || url.password) {
    throw new GatewayUrlError('Invalid gateway URL host or embedded credentials')
  }

  const normalizedHost = normalizeHostForCheck(url.hostname)
  if (isBlockedHost(normalizedHost, { allowPrivateNetwork: true })) {
    throw new GatewayUrlError('Gateway host address is blocked')
  }

  for (const [key, value] of Object.entries(headers)) {
    if (!hasNoControlChars(key) || !hasNoControlChars(value)) {
      throw new GatewayUrlError('Invalid control characters in gateway headers')
    }
  }

  const isHttps = url.protocol === 'https:'
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new GatewayUrlError('Invalid gateway port in URL')
  }

  const rawHostname =
    url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname
  let cachedSafeUrl: string | undefined
  const getSafeUrl = () => {
    cachedSafeUrl ??= sanitizeUrlForError(urlString)
    return cachedSafeUrl
  }

  return {
    isHttps,
    getSafeUrl,
    secrets: extractHeaderSecrets(headers),
    options: {
      protocol: url.protocol,
      hostname: rawHostname,
      port,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      // Explicitly omit proxy agent so loopback requests bypass HTTP_PROXY/HTTPS_PROXY
      agent: false,
      ...(net.isIP(rawHostname) === 0 ? { lookup: safeGatewayLookup } : {}),
    },
  }
}

function attachGatewayErrorCollectors(params: {
  res: http.IncomingMessage
  status: number
  rawUrl: string
  getSafeUrl: () => string
  secrets: readonly string[]
  isSettled: () => boolean
  fail: (error: unknown) => void
  kind: 'JSON' | 'SSE'
}): void {
  const { res, status, rawUrl, getSafeUrl, secrets, isSettled, fail, kind } = params
  const chunks: Buffer[] = []
  let totalBytes = 0
  res.on('data', (chunk: Buffer) => {
    if (isSettled()) {
      return
    }
    totalBytes += chunk.length
    if (totalBytes > maxGatewayErrorBytes) {
      const remaining = maxGatewayErrorBytes - (totalBytes - chunk.length)
      if (remaining > 0) {
        chunks.push(chunk.subarray(0, remaining))
      }
      fail(new GatewayHttpError(status, Buffer.concat(chunks).toString('utf8'), rawUrl, secrets))
      return
    }
    chunks.push(chunk)
  })
  res.on('end', () => {
    if (isSettled()) {
      return
    }
    fail(new GatewayHttpError(status, Buffer.concat(chunks).toString('utf8'), rawUrl, secrets))
  })
  res.on('error', fail)
  res.on('close', () => {
    if (!isSettled() && !res.complete) {
      fail(new Error(`Gateway ${kind} error response closed prematurely for ${getSafeUrl()}`))
    }
  })
}

function redactError(error: unknown, secrets: readonly string[]): Error {
  if (error instanceof GatewayHttpError || error instanceof GatewayUrlError) {
    return error
  }
  const message = error instanceof Error ? error.message : String(error)
  return new Error(redactSecrets(message, secrets))
}

export async function requestGatewayJson<T>(params: {
  url: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: unknown
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<T> {
  if (params.signal?.aborted) {
    throw new Error('Gateway JSON request aborted')
  }

  const payload = params.body === undefined ? undefined : JSON.stringify(params.body)
  const headers: Record<string, string> = { ...params.headers }
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = String(Buffer.byteLength(payload))
  }

  const { isHttps, getSafeUrl, secrets, options } = buildTransportOptions(params.url, params.method, headers)
  const transport = isHttps ? https : http
  const timeoutMs = params.timeoutMs ?? 120_000

  return new Promise<T>((resolve, reject) => {
    let settled = false
    let activeRes: http.IncomingMessage | undefined
    let req: http.ClientRequest | undefined
    let onAbort: (() => void) | undefined

    const cleanup = () => {
      if (onAbort) {
        params.signal?.removeEventListener('abort', onAbort)
      }
    }

    const fail = (error: unknown) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      activeRes?.destroy()
      req?.destroy()
      reject(redactError(error, secrets))
    }

    const finish = (value: T) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve(value)
    }

    onAbort = () => {
      fail(new Error('Gateway JSON request aborted'))
    }
    params.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      req = transport.request(options, res => {
        activeRes = res
        const status = res.statusCode ?? 0
        if (status < 200 || status >= 300) {
          attachGatewayErrorCollectors({
            res,
            status,
            rawUrl: params.url,
            getSafeUrl,
            secrets,
            isSettled: () => settled,
            fail,
            kind: 'JSON',
          })
          return
        }
        const decoder = new StringDecoder('utf8')
        const decodedParts: string[] = []
        let totalBytes = 0

        res.on('data', (chunk: Buffer) => {
          if (settled) {
            return
          }
          totalBytes += chunk.length
          if (totalBytes > maxGatewayJsonBytes) {
            fail(new Error(`Gateway response exceeded ${maxGatewayJsonBytes} bytes for ${getSafeUrl()}`))
            return
          }
          const textPart = decoder.write(chunk)
          if (textPart) {
            decodedParts.push(textPart)
          }
        })
        res.on('end', () => {
          if (settled) {
            return
          }
          const tail = decoder.end()
          if (tail) {
            decodedParts.push(tail)
          }
          const raw = decodedParts.join('')
          try {
            finish(JSON.parse(raw) as T)
          } catch (error) {
            fail(
              new Error(
                `Invalid JSON from gateway ${getSafeUrl()}: ${redactSecrets(String(error), secrets)}; raw=${redactSecrets(raw.slice(0, 200), secrets)}`,
              ),
            )
          }
        })
        res.on('error', fail)
        res.on('close', () => {
          if (!settled && !res.complete) {
            fail(new Error(`Gateway JSON stream closed prematurely for ${getSafeUrl()}`))
          }
        })
      })
    } catch (error) {
      fail(error)
      return
    }

    req.setTimeout(timeoutMs, () => {
      fail(new Error(`Gateway request timeout after ${timeoutMs}ms: ${getSafeUrl()}`))
    })
    req.on('error', fail)
    req.on('close', () => {
      if (!settled && !activeRes) {
        fail(new Error(`Gateway connection closed before response for ${getSafeUrl()}`))
      } else {
        cleanup()
      }
    })

    if (payload !== undefined) {
      req.write(payload)
    }
    req.end()
  })
}

export async function requestGatewaySse(params: {
  url: string
  headers: Record<string, string>
  body: unknown
  timeoutMs?: number
  signal?: AbortSignal
  onData: (dataLine: string) => void
}): Promise<void> {
  if (params.signal?.aborted) {
    throw new Error('Gateway SSE request aborted')
  }

  const payload = JSON.stringify(params.body)
  const headers: Record<string, string> = {
    ...params.headers,
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(payload)),
    Accept: 'text/event-stream',
  }

  const { isHttps, getSafeUrl, secrets, options } = buildTransportOptions(params.url, 'POST', headers)
  const transport = isHttps ? https : http

  await new Promise<void>((resolve, reject) => {
    const timeoutMs = params.timeoutMs ?? 180_000
    let settled = false
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let activeRes: http.IncomingMessage | undefined
    let req: http.ClientRequest | undefined
    let onAbort: (() => void) | undefined

    const clearIdleTimer = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
    }

    const cleanup = () => {
      clearIdleTimer()
      if (onAbort) {
        params.signal?.removeEventListener('abort', onAbort)
      }
    }

    const fail = (error: unknown) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      activeRes?.destroy()
      req?.destroy()
      reject(redactError(error, secrets))
    }

    const finish = () => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve()
    }

    const refreshIdleTimer = () => {
      if (idleTimer) {
        idleTimer.refresh()
        return
      }
      idleTimer = setTimeout(() => {
        fail(new Error(`Gateway SSE idle timeout after ${timeoutMs}ms`))
      }, timeoutMs)
    }

    const emitDataPayload = (dataValue: string): boolean => {
      refreshIdleTimer()
      try {
        params.onData(dataValue)
        return true
      } catch (error) {
        fail(error)
        return false
      }
    }

    onAbort = () => {
      fail(new Error('Gateway SSE request aborted'))
    }
    params.signal?.addEventListener('abort', onAbort, { once: true })
    refreshIdleTimer()

    try {
      req = transport.request(options, res => {
        activeRes = res
        const status = res.statusCode ?? 0
        if (status < 200 || status >= 300) {
          attachGatewayErrorCollectors({
            res,
            status,
            rawUrl: params.url,
            getSafeUrl,
            secrets,
            isSettled: () => settled,
            fail,
            kind: 'SSE',
          })
          return
        }

        const decoder = new StringDecoder('utf8')
        const pendingFragments: string[] = []
        let pendingChars = 0
        let totalSseBytes = 0

        const processLineSlice = (source: string, start: number, end: number): boolean => {
          const lineEnd = end > start && source.charCodeAt(end - 1) === 13 ? end - 1 : end
          if (lineEnd - start < 5 || !source.startsWith('data:', start)) {
            return true
          }
          return emitDataPayload(source.slice(start + 5, lineEnd).trim())
        }

        const processDecodedChunk = (chunk: string): boolean => {
          let cursor = 0
          let nlIdx = chunk.indexOf('\n', cursor)
          while (nlIdx !== -1) {
            if (pendingChars > 0) {
              const segmentLen = nlIdx - cursor
              if (pendingChars + segmentLen > maxSseBufferChars) {
                fail(new Error(`Gateway SSE line buffer exceeded ${maxSseBufferChars} chars for ${getSafeUrl()}`))
                return false
              }
              if (segmentLen > 0) {
                pendingFragments.push(chunk.slice(cursor, nlIdx))
              }
              const joined = pendingFragments.join('')
              pendingFragments.length = 0
              pendingChars = 0
              if (!processLineSlice(joined, 0, joined.length)) {
                return false
              }
            } else if (!processLineSlice(chunk, cursor, nlIdx)) {
              return false
            }
            cursor = nlIdx + 1
            nlIdx = chunk.indexOf('\n', cursor)
          }

          if (cursor < chunk.length) {
            const tailLen = chunk.length - cursor
            if (pendingChars + tailLen > maxSseBufferChars) {
              fail(new Error(`Gateway SSE line buffer exceeded ${maxSseBufferChars} chars for ${getSafeUrl()}`))
              return false
            }
            pendingFragments.push(cursor === 0 ? chunk : chunk.slice(cursor))
            pendingChars += tailLen
          }
          return true
        }

        res.on('data', (chunk: Buffer) => {
          if (settled) {
            return
          }
          totalSseBytes += chunk.length
          if (totalSseBytes > maxSseResponseBytes) {
            fail(new Error(`Gateway SSE stream exceeded ${maxSseResponseBytes} bytes for ${getSafeUrl()}`))
            return
          }
          const textChunk = decoder.write(chunk)
          if (textChunk) {
            processDecodedChunk(textChunk)
          }
        })

        res.on('end', () => {
          if (settled) {
            return
          }
          const tail = decoder.end()
          if (tail && !processDecodedChunk(tail)) {
            return
          }
          if (pendingChars > 0) {
            const finalLine = pendingFragments.join('')
            pendingFragments.length = 0
            pendingChars = 0
            if (!processLineSlice(finalLine, 0, finalLine.length)) {
              return
            }
          }
          finish()
        })

        res.on('error', fail)
        res.on('close', () => {
          if (!settled && !res.complete) {
            fail(new Error(`Gateway SSE stream closed prematurely for ${getSafeUrl()}`))
          }
        })
      })
    } catch (error) {
      fail(error)
      return
    }

    req.setTimeout(timeoutMs, () => {
      fail(new Error(`Gateway SSE timeout after ${timeoutMs}ms`))
    })
    req.on('error', fail)
    req.on('close', () => {
      if (!settled && !activeRes) {
        fail(new Error(`Gateway SSE connection closed before response for ${getSafeUrl()}`))
      } else {
        cleanup()
      }
    })

    req.write(payload)
    req.end()
  })
}
