import type { Context } from 'hono'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'

export interface ConfinedFile {
  absPath: string
  size: number
  ino: bigint
  sizeBigInt: bigint
  mtimeNs: bigint
}

export function isPathInside(parentDir: string, targetPath: string): boolean {
  const rel = path.relative(parentDir, targetPath)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

export async function resolveConfinedFile(
  rootDir: string,
  relPath: string,
  cachedRealRoot?: string,
): Promise<ConfinedFile | undefined> {
  if (!relPath || relPath.includes('\0')) {
    return undefined
  }
  const absRoot = path.resolve(rootDir)
  const candidate = path.resolve(absRoot, relPath)
  if (!isPathInside(absRoot, candidate)) {
    return undefined
  }
  try {
    const realRoot = cachedRealRoot ?? (await realpath(absRoot))
    const realTarget = await realpath(candidate)
    if (!isPathInside(realRoot, realTarget)) {
      return undefined
    }
    const info = await stat(realTarget, { bigint: true })
    if (!info.isFile()) {
      return undefined
    }
    return {
      absPath: realTarget,
      size: Number(info.size),
      ino: info.ino,
      sizeBigInt: info.size,
      mtimeNs: info.mtimeNs,
    }
  } catch {
    return undefined
  }
}

export function computeFileEtag(ino: bigint, size: bigint, mtimeNs: bigint): string {
  return `"${ino.toString(16)}-${size.toString(16)}-${mtimeNs.toString(16)}"`
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag
}

export function matchesIfNoneMatch(headerValue: string | undefined, etag: string): boolean {
  if (headerValue === undefined) {
    return false
  }
  const trimmed = headerValue.trim()
  if (trimmed === '') {
    return false
  }
  if (trimmed === '*') {
    return true
  }
  const target = stripWeakPrefix(etag)
  for (const part of trimmed.split(',')) {
    const candidate = part.trim()
    if (candidate && stripWeakPrefix(candidate) === target) {
      return true
    }
  }
  return false
}

function parseSingleByteRange(rangeHeader: string, fileSize: number): { start: number; end: number } | undefined {
  if (fileSize <= 0) {
    return undefined
  }
  const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i)
  if (!match) {
    return undefined
  }
  const startRaw = match[1] ?? ''
  const endRaw = match[2] ?? ''
  if (startRaw === '' && endRaw === '') {
    return undefined
  }
  if (startRaw === '') {
    const suffixLength = Number(endRaw)
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return undefined
    }
    return {
      start: Math.max(0, fileSize - suffixLength),
      end: fileSize - 1,
    }
  }
  const start = Number(startRaw)
  if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
    return undefined
  }
  if (endRaw === '') {
    return { start, end: fileSize - 1 }
  }
  const rawEnd = Number(endRaw)
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return undefined
  }
  return {
    start,
    end: Math.min(fileSize - 1, rawEnd),
  }
}

function createAbortAwareFileStream(
  filePath: string,
  signal: AbortSignal | undefined,
  streamOptions?: { start?: number; end?: number },
): ReadableStream {
  const nodeStream = createReadStream(filePath, streamOptions)
  const onAbort = () => {
    if (!nodeStream.destroyed) {
      nodeStream.destroy()
    }
  }
  if (signal !== undefined) {
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
      nodeStream.once('close', () => {
        signal.removeEventListener('abort', onAbort)
      })
    }
  }
  return Readable.toWeb(nodeStream) as ReadableStream
}

const activeMarkupContentTypes = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml'])

function normalizeContentType(contentType: string): string {
  return (contentType.split(';', 1)[0] ?? '').trim().toLowerCase()
}

export function serveFileWithHeaders(
  c: Context,
  file: ConfinedFile,
  options: {
    contentType: string
    cacheControl: string
    supportRange?: boolean
    extraHeaders?: Record<string, string>
  },
): Response {
  const etag = computeFileEtag(file.ino, file.sizeBigInt, file.mtimeNs)
  const isActiveMarkup = activeMarkupContentTypes.has(normalizeContentType(options.contentType))
  const baseHeaders: Record<string, string> = {
    'Content-Type': options.contentType,
    'Cache-Control': options.cacheControl,
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
    ...(options.supportRange ? { 'Accept-Ranges': 'bytes' } : {}),
    ...(isActiveMarkup
      ? {
          'Content-Disposition': 'attachment',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        }
      : {}),
    ...options.extraHeaders,
  }

  const isGetOrHead = c.req.method === 'GET' || c.req.method === 'HEAD'
  if (isGetOrHead && matchesIfNoneMatch(c.req.header('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers: baseHeaders })
  }

  const rangeHeader = options.supportRange ? c.req.header('range') : undefined
  const ifRange = options.supportRange ? c.req.header('if-range') : undefined
  const shouldApplyRange =
    rangeHeader !== undefined &&
    rangeHeader !== '' &&
    (ifRange === undefined || ifRange.trim() === '' || ifRange.trim() === etag)

  if (shouldApplyRange) {
    const parsedRange = parseSingleByteRange(rangeHeader, file.size)
    if (!parsedRange) {
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': `bytes */${file.size}`,
          'Accept-Ranges': 'bytes',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }
    const contentLength = parsedRange.end - parsedRange.start + 1
    const headers = {
      ...baseHeaders,
      'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${file.size}`,
      'Content-Length': String(contentLength),
    }
    if (c.req.method === 'HEAD') {
      return new Response(null, { status: 206, headers })
    }
    const signal = c.req.raw.signal
    if (signal.aborted) {
      return new Response(null, { status: 499 })
    }
    return new Response(
      createAbortAwareFileStream(file.absPath, signal, { start: parsedRange.start, end: parsedRange.end }),
      { status: 206, headers },
    )
  }

  const headers = {
    ...baseHeaders,
    'Content-Length': String(file.size),
  }
  if (c.req.method === 'HEAD' || file.size === 0) {
    return new Response(null, { status: 200, headers })
  }
  const signal = c.req.raw.signal
  if (signal.aborted) {
    return new Response(null, { status: 499 })
  }
  return new Response(createAbortAwareFileStream(file.absPath, signal), { status: 200, headers })
}
