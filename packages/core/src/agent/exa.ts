import type { LookupAddress, LookupOptions } from 'node:dns'
import { Buffer } from 'node:buffer'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import process from 'node:process'
import { z } from 'zod'
import { hasNoControlChars, hasText, isBlockedHost, normalizeHostForCheck } from '../config/settings.ts'

export const exaSearchCategories = ['research paper', 'pdf', 'news', 'github'] as const
export type ExaSearchCategory = (typeof exaSearchCategories)[number]

const defaultExaEndpoint = 'https://api.exa.ai/search'
const exaTimeoutMs = 20_000
const maxQueryChars = 2000
const maxIncludeDomains = 20
const maxResultsLimit = 20
const maxHighlightExcerpts = 4
const maxHighlightChars = 500
const maxTextSnippetChars = 1600
const requestTextMaxChars = 2000
const maxErrorBodyBytes = 16 * 1024
const maxResponseBodyBytes = 2 * 1024 * 1024
const domainPattern = /^[a-z0-9.-]+$/i

const safeHttpUrlSchema = z
  .string()
  .url()
  .refine(value => {
    const protocol = new URL(value).protocol
    return protocol === 'https:' || protocol === 'http:'
  }, 'Only http/https URLs are allowed')

const exaResultItemSchema = z.object({
  title: z.string().nullable().optional(),
  url: safeHttpUrlSchema,
  publishedDate: z.string().nullable().optional(),
  author: z.string().nullable().optional(),
  highlights: z.array(z.string()).nullable().optional(),
  text: z.string().nullable().optional(),
})

const exaSearchResponseSchema = z.object({
  results: z.array(exaResultItemSchema),
})

export class ExaSearchError extends Error {
  readonly status: number
  readonly body: string

  constructor(status: number, body: string) {
    super(`Exa search failed (${status}): ${body.slice(0, 400)}`)
    this.name = 'ExaSearchError'
    this.status = status
    this.body = body
  }
}

export interface ExaSearchParams {
  apiKey: string
  query: string
  numResults?: number
  category?: ExaSearchCategory
  includeDomains?: string[]
  endpointUrl?: string
  signal?: AbortSignal
}

export interface ExaSearchHit {
  title: string
  url: string
  publishedDate?: string
  author?: string
  highlights: string[]
  textSnippet: string
}

function trimOptionalText(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim()
  return hasText(trimmed) ? trimmed : undefined
}

export function redactSecret(text: string, secret: string): string {
  const trimmed = secret.trim()
  return hasText(trimmed) ? text.replaceAll(trimmed, '[REDACTED]') : text
}

function isLoopbackHost(normalizedHost: string): boolean {
  return normalizedHost === '127.0.0.1' || normalizedHost === 'localhost' || normalizedHost === '::1'
}

function isLoopbackAddress(rawIp: string): boolean {
  const norm = normalizeHostForCheck(rawIp)
  if (norm === '::1' || norm === '::ffff:7f00:1') {
    return true
  }
  const ipv4 = norm.startsWith('::ffff:') ? norm.slice(7) : norm
  return ipv4 === '127.0.0.1' || (net.isIPv4(ipv4) && ipv4.startsWith('127.'))
}

function validateExaEndpoint(rawUrl: string): {
  parsed: URL
  normalizedHost: string
  isLoopback: boolean
  port: number
} {
  if (!hasNoControlChars(rawUrl)) {
    throw new Error('Invalid Exa endpoint URL')
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Invalid Exa endpoint URL')
  }
  if (hasText(parsed.username) || hasText(parsed.password)) {
    throw new Error('Exa endpoint URL must not include credentials')
  }
  const normalizedHost = normalizeHostForCheck(parsed.hostname)
  const loopback = isLoopbackHost(normalizedHost)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('Exa endpoint URL must use HTTPS (or loopback HTTP for local testing)')
  }
  if (!hasText(normalizedHost)) {
    throw new Error('Invalid Exa endpoint host')
  }
  if (!loopback && isBlockedHost(normalizedHost)) {
    throw new Error('Blocked private or metadata Exa endpoint host')
  }
  const port = hasText(parsed.port) ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid Exa endpoint port')
  }
  return { parsed, normalizedHost, isLoopback: loopback, port }
}

function hostMatchesNoProxy(normalizedHost: string): boolean {
  const rawNoProxy = process.env['NO_PROXY'] ?? process.env['no_proxy']
  if (!hasText(rawNoProxy)) {
    return false
  }
  for (const rawEntry of rawNoProxy.split(',')) {
    const entry = rawEntry.trim().toLowerCase()
    if (!hasText(entry)) {
      continue
    }
    if (entry === '*') {
      return true
    }
    const hostOnly = entry.replace(/:\d+$/, '').replace(/^\./, '')
    if (normalizedHost === hostOnly || normalizedHost.endsWith(`.${hostOnly}`)) {
      return true
    }
  }
  return false
}

function hasActiveProxyEnv(protocol: string, normalizedHost: string): boolean {
  if (hostMatchesNoProxy(normalizedHost)) {
    return false
  }
  const proxyUrl =
    protocol === 'https:'
      ? (process.env['HTTPS_PROXY'] ??
        process.env['https_proxy'] ??
        process.env['ALL_PROXY'] ??
        process.env['all_proxy'])
      : (process.env['HTTP_PROXY'] ?? process.env['http_proxy'] ?? process.env['ALL_PROXY'] ?? process.env['all_proxy'])
  return hasText(proxyUrl?.trim())
}

function createSafeExaLookup(loopback: boolean) {
  const isAllowedAddress = (ip: string) => (loopback ? isLoopbackAddress(ip) : !isBlockedHost(ip))
  return (
    hostname: string,
    opts: LookupOptions,
    cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ): void => {
    dns.lookup(hostname, opts, (err, address, family) => {
      if (err) {
        cb(err, '')
        return
      }
      if (Array.isArray(address)) {
        const safe = address.filter(entry => isAllowedAddress(entry.address))
        if (safe.length === 0) {
          cb(new Error('Blocked private or metadata Exa endpoint host'), [])
          return
        }
        cb(null, safe)
        return
      }
      if (!isAllowedAddress(address)) {
        cb(new Error('Blocked private or metadata Exa endpoint host'), '')
        return
      }
      cb(null, address, family)
    })
  }
}

async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
  truncateOnOverflow: boolean,
): Promise<string> {
  if (!response.body) {
    return ''
  }
  const reader = (response.body as unknown as { getReader: () => ByteStreamReader }).getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done || !value) {
      break
    }
    if (totalBytes + value.byteLength > maxBytes) {
      if (truncateOnOverflow) {
        const remaining = maxBytes - totalBytes
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining))
        }
        await reader.cancel()
        break
      }
      await reader.cancel()
      throw new Error(`Exa response exceeded ${maxBytes} bytes`)
    }
    chunks.push(value)
    totalBytes += value.byteLength
  }

  return Buffer.concat(chunks).toString('utf8')
}

async function postExaPinnedRequest(params: {
  parsed: URL
  normalizedHost: string
  isLoopback: boolean
  port: number
  apiKey: string
  payload: string
  signal: AbortSignal
}): Promise<string> {
  if (params.signal.aborted) {
    throw params.signal.reason instanceof Error ? params.signal.reason : new Error('Exa request aborted')
  }

  const { parsed, normalizedHost, isLoopback, port, apiKey, payload, signal } = params
  const transport = parsed.protocol === 'https:' ? https : http
  const payloadBytes = Buffer.byteLength(payload, 'utf8')

  return new Promise<string>((resolve, reject) => {
    let settled = false
    let activeRes: http.IncomingMessage | undefined
    let req: http.ClientRequest | undefined

    const fail = (error: unknown) => {
      if (settled) {
        return
      }
      settled = true
      signal.removeEventListener('abort', onAbort)
      activeRes?.destroy()
      req?.destroy()
      if (error instanceof ExaSearchError) {
        reject(error)
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      reject(new Error(redactSecret(message, apiKey)))
    }

    function onAbort() {
      fail(signal.reason instanceof Error ? signal.reason : new Error('Exa request aborted'))
    }

    const finish = (text: string) => {
      if (settled) {
        return
      }
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve(text)
    }

    signal.addEventListener('abort', onAbort, { once: true })

    try {
      req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: normalizedHost,
          port,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(payloadBytes),
            Accept: 'application/json',
            'x-api-key': apiKey,
          },
          agent: false,
          ...(net.isIP(normalizedHost) === 0 ? { lookup: createSafeExaLookup(isLoopback) } : {}),
        },
        res => {
          activeRes = res
          const status = res.statusCode ?? 0
          if (status >= 300 && status < 400) {
            fail(new Error('Exa redirect responses are not allowed'))
            return
          }

          const isOk = status >= 200 && status < 300
          const byteLimit = isOk ? maxResponseBodyBytes : maxErrorBodyBytes
          const chunks: Buffer[] = []
          let totalBytes = 0

          res.on('data', (chunk: Buffer) => {
            if (settled) {
              return
            }
            if (totalBytes + chunk.byteLength > byteLimit) {
              if (!isOk) {
                const remaining = byteLimit - totalBytes
                if (remaining > 0) {
                  chunks.push(chunk.subarray(0, remaining))
                }
                const truncatedBody = Buffer.concat(chunks).toString('utf8')
                fail(new ExaSearchError(status, redactSecret(truncatedBody, apiKey)))
                return
              }
              fail(new Error(`Exa response exceeded ${byteLimit} bytes`))
              return
            }
            chunks.push(chunk)
            totalBytes += chunk.byteLength
          })

          res.on('end', () => {
            if (settled) {
              return
            }
            const rawBody = Buffer.concat(chunks).toString('utf8')
            if (!isOk) {
              fail(new ExaSearchError(status, redactSecret(rawBody, apiKey)))
              return
            }
            finish(rawBody)
          })

          res.on('error', fail)
          res.on('close', () => {
            if (!settled && !res.complete) {
              fail(new Error('Exa HTTP stream closed prematurely'))
            }
          })
        },
      )
    } catch (error) {
      fail(error)
      return
    }

    req.on('error', fail)
    req.end(payload)
  })
}

async function fetchExaViaProxy(
  endpointUrl: string,
  normalizedHost: string,
  apiKey: string,
  payload: string,
  signal: AbortSignal,
): Promise<string> {
  if (net.isIP(normalizedHost) === 0) {
    try {
      const addresses = await dns.promises.lookup(normalizedHost, { all: true })
      if (addresses.some(entry => isBlockedHost(entry.address))) {
        throw new Error('Blocked private or metadata Exa endpoint host')
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'Blocked private or metadata Exa endpoint host') {
        throw err
      }
    }
  }

  const response = await fetch(endpointUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-api-key': apiKey,
    },
    body: payload,
    redirect: 'error',
    signal,
  })

  if (!response.ok) {
    const rawBody = await readResponseTextBounded(response, maxErrorBodyBytes, true)
    throw new ExaSearchError(response.status, redactSecret(rawBody, apiKey))
  }

  return readResponseTextBounded(response, maxResponseBodyBytes, false)
}

interface ByteStreamReader {
  read: () => Promise<{ done: boolean; value?: Uint8Array }>
  cancel: () => Promise<void>
}

export async function searchExaWeb(params: ExaSearchParams): Promise<ExaSearchHit[]> {
  const trimmedQuery = params.query.trim().slice(0, maxQueryChars)
  if (!hasText(trimmedQuery)) {
    throw new Error('Exa search query must not be empty')
  }

  const rawNum = params.numResults ?? 5
  const numResults = Number.isFinite(rawNum) ? Math.min(maxResultsLimit, Math.max(1, Math.trunc(rawNum))) : 5
  let includeDomains: string[] | undefined
  if (params.includeDomains && params.includeDomains.length > 0) {
    includeDomains = []
    for (const rawDomain of params.includeDomains) {
      const domain = rawDomain.trim()
      if (hasText(domain) && domainPattern.test(domain)) {
        includeDomains.push(domain)
        if (includeDomains.length >= maxIncludeDomains) {
          break
        }
      }
    }
  }

  const envEndpoint = process.env['UNICOURSE_EXA_API_URL']
  const rawEndpoint = hasText(params.endpointUrl)
    ? params.endpointUrl
    : hasText(envEndpoint)
      ? envEndpoint
      : defaultExaEndpoint
  const endpoint = validateExaEndpoint(rawEndpoint)

  const requestBody = {
    query: trimmedQuery,
    type: 'auto',
    numResults,
    contents: {
      highlights: true,
      text: { maxCharacters: requestTextMaxChars },
    },
    ...(params.category !== undefined ? { category: params.category } : {}),
    ...(includeDomains !== undefined && includeDomains.length > 0 ? { includeDomains } : {}),
  }

  const timeoutSignal = AbortSignal.timeout(exaTimeoutMs)
  const signal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal
  const payload = JSON.stringify(requestBody)

  const rawText =
    !endpoint.isLoopback && hasActiveProxyEnv(endpoint.parsed.protocol, endpoint.normalizedHost)
      ? await fetchExaViaProxy(endpoint.parsed.toString(), endpoint.normalizedHost, params.apiKey, payload, signal)
      : await postExaPinnedRequest({
          ...endpoint,
          apiKey: params.apiKey,
          payload,
          signal,
        })

  const raw: unknown = JSON.parse(rawText)
  const parsed = exaSearchResponseSchema.parse(raw)

  return parsed.results.map(item => {
    const title = trimOptionalText(item.title) ?? item.url
    const publishedDate = trimOptionalText(item.publishedDate)
    const author = trimOptionalText(item.author)
    const highlights: string[] = []
    if (item.highlights) {
      for (const rawExcerpt of item.highlights) {
        const trimmed = rawExcerpt.trim()
        if (hasText(trimmed)) {
          highlights.push(trimmed.slice(0, maxHighlightChars))
          if (highlights.length >= maxHighlightExcerpts) {
            break
          }
        }
      }
    }
    const textSnippet = (item.text ?? '').trim().slice(0, maxTextSnippetChars)

    return {
      title,
      url: item.url,
      ...(publishedDate !== undefined ? { publishedDate } : {}),
      ...(author !== undefined ? { author } : {}),
      highlights,
      textSnippet,
    }
  })
}
