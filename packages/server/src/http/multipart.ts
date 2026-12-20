import type { FileHandle } from 'node:fs/promises'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdir, open, unlink } from 'node:fs/promises'
import path from 'node:path'

export interface StagedUploadFile {
  fieldName: string
  filename: string
  tempPath: string
  size: number
}

export interface ParsedMultipartUpload {
  fields: Map<string, string[]>
  files: StagedUploadFile[]
  stagedPaths: string[]
}

export class MultipartParseError extends Error {
  readonly status: 400 | 413 | 499

  constructor(status: 400 | 413 | 499, message: string) {
    super(message)
    this.status = status
  }
}

export interface ParseMultipartOptions {
  contentType: string | undefined
  contentLength: string | undefined
  transferEncoding: string | undefined
  body: ReadableStream<Uint8Array> | null
  signal: AbortSignal
  stagingDir: string
  maxTotalBytes: number
  maxFiles: number
  maxParts?: number
  maxHeaderBytes?: number
  maxFieldBytes?: number
}

const defaultMaxHeaderBytes = 16 * 1024
const defaultMaxFieldBytes = 64 * 1024
const maxTransportPaddingBytes = 128
const headerEndBuf = Buffer.from('\r\n\r\n', 'latin1')

function parseMultipartBoundary(contentType: string | undefined): string | undefined {
  if (contentType === undefined || contentType === '') {
    return undefined
  }
  const semiIdx = contentType.indexOf(';')
  const mediaType = (semiIdx >= 0 ? contentType.slice(0, semiIdx) : contentType).trim().toLowerCase()
  if (mediaType !== 'multipart/form-data' || semiIdx < 0) {
    return undefined
  }
  const params = contentType.slice(semiIdx + 1)
  const match = params.match(/(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i)
  const boundary = (match?.[1] ?? match?.[2] ?? '').trim()
  if (boundary.length === 0 || boundary.length > 70 || /[\r\n\0]/.test(boundary)) {
    return undefined
  }
  return boundary
}

function unescapeQuotedHeaderParam(raw: string): string {
  return raw.replace(/\\(.)/g, '$1')
}

function parseContentDisposition(headersText: string): { name: string; filename?: string } | undefined {
  let dispositionLine: string | undefined
  for (const line of headersText.split('\r\n')) {
    const colonIdx = line.indexOf(':')
    if (colonIdx <= 0) {
      continue
    }
    if (line.slice(0, colonIdx).trim().toLowerCase() === 'content-disposition') {
      dispositionLine = line.slice(colonIdx + 1).trim()
      break
    }
  }
  if (dispositionLine === undefined || dispositionLine === '' || !/^form-data\s*(?:;|$)/i.test(dispositionLine)) {
    return undefined
  }
  const nameMatch = dispositionLine.match(/;\s*name=(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/i)
  const rawName = nameMatch?.[1] !== undefined ? unescapeQuotedHeaderParam(nameMatch[1]) : nameMatch?.[2]
  if (rawName === undefined || rawName.length === 0) {
    return undefined
  }

  const extFilenameMatch = dispositionLine.match(/;\s*filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\s]+)/)
  if (extFilenameMatch?.[1] !== undefined) {
    try {
      return { name: rawName, filename: decodeURIComponent(extFilenameMatch[1]) }
    } catch {
      return undefined
    }
  }

  const filenameMatch = dispositionLine.match(/;\s*filename=(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/i)
  if (filenameMatch) {
    const filename =
      filenameMatch[1] !== undefined ? unescapeQuotedHeaderParam(filenameMatch[1]) : (filenameMatch[2] ?? '')
    return { name: rawName, filename }
  }

  return { name: rawName }
}

async function unlinkQuietly(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch {
    // Already moved or removed
  }
}

function classifyBoundaryTrailer(
  buf: Buffer,
  trailerOffset: number,
  isEof: boolean,
): 'next' | 'end' | 'incomplete' | 'none' {
  if (buf.length - trailerOffset < 2) {
    return isEof ? 'none' : 'incomplete'
  }
  if (buf[trailerOffset] === 13 && buf[trailerOffset + 1] === 10) {
    return 'next'
  }
  if (buf[trailerOffset] === 45 && buf[trailerOffset + 1] === 45) {
    let cursor = trailerOffset + 2
    const padLimit = cursor + maxTransportPaddingBytes
    while (cursor < buf.length && cursor <= padLimit) {
      const byte = buf[cursor]!
      if (byte === 32 || byte === 9) {
        cursor += 1
        continue
      }
      if (byte === 13) {
        if (cursor + 1 >= buf.length) {
          return isEof ? 'none' : 'incomplete'
        }
        return buf[cursor + 1] === 10 ? 'end' : 'none'
      }
      return 'none'
    }
    return cursor > padLimit ? 'none' : isEof ? 'end' : 'incomplete'
  }
  return 'none'
}

function createAbortError(): MultipartParseError {
  return new MultipartParseError(499, '请求已取消')
}

async function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; done: true } | { aborted: false; done: false; value: Uint8Array }> {
  if (signal.aborted) {
    return { aborted: true }
  }
  let onAbort: () => void = () => {}
  const readPromise = reader.read()
  const abortPromise = new Promise<{ aborted: true }>(resolve => {
    onAbort = () => {
      readPromise.catch(() => {})
      resolve({ aborted: true })
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const outcome = await Promise.race([
      readPromise.then(res =>
        res.done
          ? ({ aborted: false, done: true } as const)
          : ({ aborted: false, done: false, value: res.value } as const),
      ),
      abortPromise,
    ])
    return signal.aborted ? { aborted: true } : outcome
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export async function cleanupStagedFiles(paths: readonly string[]): Promise<void> {
  await Promise.all(paths.map(unlinkQuietly))
}

export async function parseMultipartToStagedFiles(options: ParseMultipartOptions): Promise<ParsedMultipartUpload> {
  if (
    options.contentLength !== undefined &&
    (options.transferEncoding === undefined || options.transferEncoding === '')
  ) {
    const trimmedLen = options.contentLength.trim()
    if (!/^\d+$/.test(trimmedLen)) {
      throw new MultipartParseError(400, '无效的 Content-Length')
    }
    if (Number(trimmedLen) > options.maxTotalBytes) {
      throw new MultipartParseError(413, '上传文件超过大小限制')
    }
  }
  const boundary = parseMultipartBoundary(options.contentType)
  if (boundary === undefined) {
    throw new MultipartParseError(400, '请求必须是 multipart/form-data')
  }
  if (options.signal.aborted) {
    throw new MultipartParseError(499, '请求已取消')
  }
  if (!options.body) {
    throw new MultipartParseError(400, '请求体为空')
  }

  const maxHeaderBytes = options.maxHeaderBytes ?? defaultMaxHeaderBytes
  const maxFieldBytes = options.maxFieldBytes ?? defaultMaxFieldBytes
  const maxParts = options.maxParts ?? options.maxFiles + 16
  const openingBoundary = Buffer.from(`--${boundary}`, 'latin1')
  const delimiterBoundary = Buffer.from(`\r\n--${boundary}`, 'latin1')

  const fields = new Map<string, string[]>()
  const files: StagedUploadFile[] = []
  const stagedPaths: string[] = []

  let state: 'preamble' | 'headers' | 'body' | 'epilogue' = 'preamble'
  let bufferedChunk: Buffer = Buffer.alloc(0)
  let rawBytesRead = 0
  let totalFileBytes = 0
  let partCount = 0

  let activeFieldName = ''
  let activeFilename: string | undefined
  let activeFileHandle: FileHandle | undefined
  let activeTempPath: string | undefined
  let activeFileSize = 0
  let activeFieldChunks: Buffer[] = []
  let activeFieldBytes = 0

  const closeActiveHandle = async () => {
    if (activeFileHandle !== undefined) {
      const handle = activeFileHandle
      activeFileHandle = undefined
      await handle.close()
    }
  }

  const appendPartBytes = async (slice: Buffer) => {
    if (slice.length === 0) {
      return
    }
    if (activeFilename !== undefined) {
      totalFileBytes += slice.length
      if (totalFileBytes > options.maxTotalBytes) {
        throw new MultipartParseError(413, '上传文件超过大小限制')
      }
      activeFileSize += slice.length
      await activeFileHandle!.write(slice)
      return
    }
    activeFieldBytes += slice.length
    if (activeFieldBytes > maxFieldBytes) {
      throw new MultipartParseError(400, '表单字段过长')
    }
    activeFieldChunks.push(Buffer.from(slice))
  }

  const finishActivePart = async () => {
    if (activeFilename !== undefined) {
      await closeActiveHandle()
      files.push({
        fieldName: activeFieldName,
        filename: activeFilename,
        tempPath: activeTempPath!,
        size: activeFileSize,
      })
      activeTempPath = undefined
      activeFilename = undefined
      activeFileSize = 0
      return
    }
    const text = Buffer.concat(activeFieldChunks).toString('utf8')
    const existing = fields.get(activeFieldName)
    if (existing) {
      existing.push(text)
    } else {
      fields.set(activeFieldName, [text])
    }
    activeFieldChunks = []
    activeFieldBytes = 0
  }

  const startNewPart = async (headersText: string) => {
    partCount += 1
    if (partCount > maxParts) {
      throw new MultipartParseError(400, '表单字段数量超过上限')
    }
    const disp = parseContentDisposition(headersText)
    if (!disp) {
      throw new MultipartParseError(400, '无效的 multipart Content-Disposition')
    }
    activeFieldName = disp.name
    activeFilename = disp.filename
    activeFileSize = 0
    activeFieldChunks = []
    activeFieldBytes = 0

    if (activeFilename !== undefined) {
      if (files.length >= options.maxFiles) {
        throw new MultipartParseError(400, `单次最多上传 ${options.maxFiles} 个文件`)
      }
      await mkdir(options.stagingDir, { recursive: true })
      const tempPath = path.join(options.stagingDir, `${randomUUID()}.part`)
      stagedPaths.push(tempPath)
      activeTempPath = tempPath
      activeFileHandle = await open(tempPath, 'wx')
    }
  }

  const reader = options.body.getReader()
  let hasAbandonedRead = false
  try {
    let reachedStreamEnd = false
    while (!reachedStreamEnd && state !== 'epilogue') {
      const outcome = await readChunkWithAbort(reader, options.signal)
      if (outcome.aborted) {
        hasAbandonedRead = true
        throw createAbortError()
      }
      if (outcome.done) {
        reachedStreamEnd = true
      } else {
        const { value } = outcome
        if (value.byteLength === 0) {
          continue
        }
        rawBytesRead += value.byteLength
        if (rawBytesRead > options.maxTotalBytes) {
          throw new MultipartParseError(413, '上传文件超过大小限制')
        }
        const incoming = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        bufferedChunk = bufferedChunk.length === 0 ? incoming : Buffer.concat([bufferedChunk, incoming])
      }

      while (bufferedChunk.length > 0) {
        if (state === 'preamble') {
          const idx = bufferedChunk.indexOf(openingBoundary)
          if (idx === -1) {
            const keep = openingBoundary.length - 1
            bufferedChunk =
              bufferedChunk.length > keep ? bufferedChunk.subarray(bufferedChunk.length - keep) : bufferedChunk
            break
          }
          // Boundary must sit at offset 0 or right after CRLF
          if (idx > 0 && !(idx >= 2 && bufferedChunk[idx - 2] === 13 && bufferedChunk[idx - 1] === 10)) {
            bufferedChunk = bufferedChunk.subarray(idx + 1)
            continue
          }
          const trailerOffset = idx + openingBoundary.length
          const trailerKind = classifyBoundaryTrailer(bufferedChunk, trailerOffset, reachedStreamEnd)
          if (trailerKind === 'incomplete') {
            bufferedChunk = bufferedChunk.subarray(idx)
            break
          }
          if (trailerKind === 'next') {
            bufferedChunk = bufferedChunk.subarray(trailerOffset + 2)
            state = 'headers'
            continue
          }
          if (trailerKind === 'end') {
            bufferedChunk = Buffer.alloc(0)
            state = 'epilogue'
            break
          }
          bufferedChunk = bufferedChunk.subarray(idx + 1)
          continue
        }

        if (state === 'headers') {
          const headerEndIdx = bufferedChunk.indexOf(headerEndBuf)
          if (headerEndIdx === -1) {
            if (bufferedChunk.length > maxHeaderBytes) {
              throw new MultipartParseError(400, 'multipart 头部过长')
            }
            break
          }
          if (headerEndIdx > maxHeaderBytes) {
            throw new MultipartParseError(400, 'multipart 头部过长')
          }
          const headersText = bufferedChunk.subarray(0, headerEndIdx).toString('utf8')
          bufferedChunk = bufferedChunk.subarray(headerEndIdx + headerEndBuf.length)
          await startNewPart(headersText)
          state = 'body'
          continue
        }

        const boundaryIdx = bufferedChunk.indexOf(delimiterBoundary)
        if (boundaryIdx === -1) {
          const keep = delimiterBoundary.length - 1
          if (bufferedChunk.length > keep) {
            const flushEnd = bufferedChunk.length - keep
            await appendPartBytes(bufferedChunk.subarray(0, flushEnd))
            bufferedChunk = bufferedChunk.subarray(flushEnd)
          }
          break
        }
        const trailerOffset = boundaryIdx + delimiterBoundary.length
        const trailerKind = classifyBoundaryTrailer(bufferedChunk, trailerOffset, reachedStreamEnd)
        if (trailerKind === 'incomplete') {
          if (boundaryIdx > 0) {
            await appendPartBytes(bufferedChunk.subarray(0, boundaryIdx))
            bufferedChunk = bufferedChunk.subarray(boundaryIdx)
          }
          break
        }
        if (trailerKind === 'next') {
          if (boundaryIdx > 0) {
            await appendPartBytes(bufferedChunk.subarray(0, boundaryIdx))
          }
          await finishActivePart()
          bufferedChunk = bufferedChunk.subarray(trailerOffset + 2)
          state = 'headers'
          continue
        }
        if (trailerKind === 'end') {
          if (boundaryIdx > 0) {
            await appendPartBytes(bufferedChunk.subarray(0, boundaryIdx))
          }
          await finishActivePart()
          bufferedChunk = Buffer.alloc(0)
          state = 'epilogue'
          break
        }
        // Boundary substring appeared inside part payload without delimiter trailer
        await appendPartBytes(bufferedChunk.subarray(0, boundaryIdx + 1))
        bufferedChunk = bufferedChunk.subarray(boundaryIdx + 1)
      }
    }

    if (state !== 'epilogue') {
      throw new MultipartParseError(400, 'multipart 请求体不完整')
    }
    if (options.signal.aborted) {
      throw createAbortError()
    }
    return { fields, files, stagedPaths }
  } catch (error) {
    await closeActiveHandle()
    await cleanupStagedFiles(stagedPaths)
    const cancelPromise = reader.cancel().catch(() => {})
    if (options.signal.aborted || hasAbandonedRead) {
      throw createAbortError()
    }
    await cancelPromise
    throw error
  } finally {
    if (!hasAbandonedRead) {
      reader.releaseLock()
    }
  }
}
