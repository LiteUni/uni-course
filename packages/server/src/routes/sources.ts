import type { ServerRuntime } from '../context.ts'
import type { StagedUploadFile } from '../http/multipart.ts'
import type { SseEventWriter } from '../http/sse.ts'
import type { DiscoveredCourseFile, SourceKind } from '@uni-course/core'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { zValidator } from '@hono/zod-validator'
import {
  compareSourcesNaturally,
  deleteSourceAndAssets,
  inferSourceKindFromPath,
  registerSourceAsset,
  registerSourceAssetFromStagedFile,
  sourceKinds,
  sources,
} from '@uni-course/core'
import { and, eq, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { isPathInside } from '../http/files.ts'
import { cleanupStagedFiles, MultipartParseError, parseMultipartToStagedFiles } from '../http/multipart.ts'
import { hasControlChars, isSafeId } from '../http/security.ts'
import { createSseEventWriter } from '../http/sse.ts'
import { validateStagedUploadFile } from '../http/upload-validation.ts'
import { courseExists } from './shared.ts'

const maxUploadBytes = 200 * 1024 * 1024
const maxUploadFiles = 50
const maxFilenameLength = 255
const maxScanDepth = 16
const maxScanEntries = 4096
const maxGlobalJobStreams = 64
const maxCourseJobStreams = 16
const maxPendingJobEvents = 128

const zhCollator = new Intl.Collator('zh-Hans-CN', { numeric: true })

const kindPriority: Record<SourceKind, number> = {
  textbook: 1,
  slides: 2,
  notes: 3,
  homework: 4,
  exam: 5,
  answer_key: 6,
  audio: 7,
  video: 8,
}

const allowedUploadExtensions = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.mp3',
  '.m4a',
  '.wav',
  '.ogg',
  '.flac',
  '.aac',
  '.mp4',
  '.mkv',
  '.mov',
  '.webm',
  '.md',
  '.txt',
  '.html',
  '.htm',
  '.docx',
  '.srt',
  '.vtt',
])

const safeSubpathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    subpath => {
      if (subpath.includes('\0') || hasControlChars(subpath) || path.isAbsolute(subpath) || subpath.startsWith('\\')) {
        return false
      }
      return !subpath.split(/[\\/]/).some(seg => seg === '..')
    },
    { message: '无效子路径' },
  )

const importDirSchema = z.object({
  dirPath: z
    .string()
    .min(1)
    .max(1024)
    .refine(val => !val.includes('\0') && !hasControlChars(val), { message: '无效目录路径' }),
  filterSubpaths: z.array(safeSubpathSchema).max(200).optional(),
})

const sourceKindSchema = z.enum(sourceKinds)

class DirectoryLimitError extends Error {
  readonly status: 400 | 413

  constructor(status: 400 | 413, message: string) {
    super(message)
    this.status = status
  }
}

function normalizeFilterSubpaths(filterSubpaths?: readonly string[]): string[] {
  if (!filterSubpaths || filterSubpaths.length === 0) {
    return []
  }
  const normalized: string[] = []
  for (const sub of filterSubpaths) {
    const segments = sub.split(/[/\\]+/).filter(seg => seg.length > 0 && seg !== '.')
    if (segments.length === 0 || segments.some(seg => seg === '..')) {
      continue
    }
    normalized.push(segments.join('/'))
  }
  return normalized
}

function matchesSubpathFilter(relPosix: string, filters: readonly string[]): boolean {
  return filters.some(sub => relPosix === sub || relPosix.startsWith(`${sub}/`))
}

function shouldDescendDirectory(relDirPosix: string, filters: readonly string[]): boolean {
  if (filters.length === 0) {
    return true
  }
  return filters.some(
    sub => sub === relDirPosix || sub.startsWith(`${relDirPosix}/`) || relDirPosix.startsWith(`${sub}/`),
  )
}

async function scanDirectoryBounded(
  dirPath: string,
  filterSubpaths?: readonly string[],
): Promise<{
  realRoot: string
  files: Array<DiscoveredCourseFile & { realPath: string; sizeBytes: number }>
}> {
  const resolvedRoot = path.resolve(dirPath)
  let realRoot: string
  try {
    realRoot = await realpath(resolvedRoot)
    if (!(await stat(realRoot)).isDirectory()) {
      throw new DirectoryLimitError(400, `目录不存在: ${dirPath}`)
    }
  } catch (error) {
    if (error instanceof DirectoryLimitError) {
      throw error
    }
    throw new DirectoryLimitError(400, `目录不存在: ${dirPath}`)
  }

  const filters = normalizeFilterSubpaths(filterSubpaths)
  const hasExplicitFilters = filterSubpaths !== undefined && filterSubpaths.length > 0
  if (hasExplicitFilters && filters.length === 0) {
    return { realRoot, files: [] }
  }

  const visitedDirs = new Set<string>([realRoot])
  let visitedEntries = 0
  let totalBytes = 0
  const discovered: Array<DiscoveredCourseFile & { realPath: string; sizeBytes: number }> = []

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (depth > maxScanDepth) {
      throw new DirectoryLimitError(400, `目录层级超过上限 (${maxScanDepth})`)
    }
    const entries = await readdir(currentDir, { withFileTypes: true })
    entries.sort((a, b) => zhCollator.compare(a.name, b.name))

    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue
      }
      visitedEntries += 1
      if (visitedEntries > maxScanEntries) {
        throw new DirectoryLimitError(400, `目录扫描条目数超过上限 (${maxScanEntries})`)
      }

      const absPath = path.join(currentDir, entry.name)
      let realTarget: string
      let st: Awaited<ReturnType<typeof stat>>
      try {
        realTarget = await realpath(absPath)
        if (!isPathInside(realRoot, realTarget)) {
          continue
        }
        st = await stat(realTarget)
      } catch {
        continue
      }

      const relPath = path.relative(resolvedRoot, absPath)
      const relPosix = relPath.split(path.sep).join('/')
      const canonicalRelPosix = path.relative(realRoot, realTarget).split(path.sep).join('/')

      if (st.isDirectory()) {
        if (visitedDirs.has(realTarget)) {
          continue
        }
        if (!shouldDescendDirectory(relPosix, filters) || !shouldDescendDirectory(canonicalRelPosix, filters)) {
          continue
        }
        visitedDirs.add(realTarget)
        await walk(absPath, depth + 1)
        continue
      }

      if (!st.isFile()) {
        continue
      }
      if (
        filters.length > 0 &&
        (!matchesSubpathFilter(relPosix, filters) || !matchesSubpathFilter(canonicalRelPosix, filters))
      ) {
        continue
      }
      const kind = inferSourceKindFromPath(relPath)
      if (!kind) {
        continue
      }
      if (discovered.length >= maxUploadFiles) {
        throw new DirectoryLimitError(400, `单次目录导入最多支持 ${maxUploadFiles} 个文件`)
      }
      if (st.size > maxUploadBytes || totalBytes + st.size > maxUploadBytes) {
        throw new DirectoryLimitError(413, '目录导入文件总大小超过 200 MiB 限制')
      }
      totalBytes += st.size
      discovered.push({
        absPath,
        relPath,
        filename: entry.name,
        title: path.basename(entry.name, path.extname(entry.name)).trim(),
        kind,
        realPath: realTarget,
        sizeBytes: st.size,
      })
    }
  }

  await walk(resolvedRoot, 0)

  discovered.sort((a, b) => {
    const pDiff = kindPriority[a.kind] - kindPriority[b.kind]
    if (pDiff !== 0) {
      return pDiff
    }
    return zhCollator.compare(a.relPath, b.relPath)
  })
  return { realRoot, files: discovered }
}

function validateUploadFilename(rawName: string): string | undefined {
  const trimmed = rawName.trim()
  if (
    !trimmed ||
    trimmed.length > maxFilenameLength ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    hasControlChars(trimmed)
  ) {
    return undefined
  }
  const ext = path.extname(trimmed).toLowerCase()
  if (!allowedUploadExtensions.has(ext)) {
    return undefined
  }
  return trimmed
}

export function createSourceRoutes(runtime: ServerRuntime) {
  let activeJobStreams = 0
  const courseJobStreamCounts = new Map<string, number>()

  return new Hono()
    .get('/courses/:courseId/sources', c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId)) {
        return c.json({ error: '无效课程标识' }, 400)
      }
      const list = runtime.database.db
        .select()
        .from(sources)
        .where(eq(sources.courseId, courseId))
        .all()
        .sort(compareSourcesNaturally)
      return c.json({ sources: list })
    })
    .post(
      '/courses/:courseId/sources/upload',
      async (c, next) => {
        const courseId = c.req.param('courseId')
        if (!isSafeId(courseId) || !courseExists(runtime.database, courseId)) {
          return c.json({ error: '课程不存在' }, 404)
        }
        return next()
      },
      async c => {
        const courseId = c.req.param('courseId')
        let parsed: Awaited<ReturnType<typeof parseMultipartToStagedFiles>>
        try {
          parsed = await parseMultipartToStagedFiles({
            contentType: c.req.header('content-type'),
            contentLength: c.req.header('content-length'),
            transferEncoding: c.req.header('transfer-encoding'),
            body: c.req.raw.body,
            signal: c.req.raw.signal,
            stagingDir: path.join(runtime.database.dataDir, 'tmp-uploads'),
            maxTotalBytes: maxUploadBytes,
            maxFiles: maxUploadFiles,
          })
        } catch (error) {
          if (error instanceof MultipartParseError) {
            return error.status === 499
              ? new Response(null, { status: 499 })
              : c.json({ error: error.message }, error.status)
          }
          throw error
        }

        try {
          const filesParts = parsed.files.filter(f => f.fieldName === 'files')
          const fileParts = parsed.files.filter(f => f.fieldName === 'file')
          const selectedFiles = filesParts.length > 0 ? filesParts : fileParts
          if (selectedFiles.length === 0) {
            return c.json({ error: '请提供至少一个上传文件' }, 400)
          }

          let kind: SourceKind = 'slides'
          const kindValues = parsed.fields.get('kind')
          if (kindValues !== undefined && kindValues.length > 0) {
            const rawKind = kindValues.length === 1 ? kindValues[0] : kindValues
            const kindParsed = sourceKindSchema.safeParse(rawKind)
            if (!kindParsed.success) {
              return c.json({ error: '无效资料类型' }, 400)
            }
            kind = kindParsed.data
          }

          const titleValues = parsed.fields.get('title')
          const titleOverride = titleValues !== undefined && titleValues.length === 1 ? titleValues[0]!.trim() : ''
          if (titleValues !== undefined && titleValues.length > 1) {
            return c.json({ error: '无效资料标题' }, 400)
          }
          if (titleOverride.length > maxFilenameLength || hasControlChars(titleOverride)) {
            return c.json({ error: '无效资料标题' }, 400)
          }

          let totalSize = 0
          const validatedFiles: Array<{ staged: StagedUploadFile; filename: string; mimeType: string }> = []
          for (const staged of selectedFiles) {
            const filename = validateUploadFilename(staged.filename)
            if (filename === undefined) {
              return c.json({ error: `不支持或非法的文件名: ${staged.filename}` }, 400)
            }
            if (staged.size <= 0) {
              return c.json({ error: `文件内容为空: ${filename}` }, 400)
            }
            totalSize += staged.size
            if (staged.size > maxUploadBytes || totalSize > maxUploadBytes) {
              return c.json({ error: '上传文件超过大小限制' }, 413)
            }
            const ext = path.extname(filename).toLowerCase()
            const check = await validateStagedUploadFile(staged.tempPath, ext, staged.size, filename)
            if (!check.ok) {
              return c.json({ error: check.error }, 400)
            }
            validatedFiles.push({ staged, filename, mimeType: check.mimeType })
          }

          const registered: Array<{ id: string; title: string; deduplicated: boolean }> = []
          const toEnqueue: string[] = []
          for (const { staged, filename, mimeType } of validatedFiles) {
            const title = titleOverride || filename.replace(/\.[^.]+$/, '')
            const res = await registerSourceAssetFromStagedFile({
              database: runtime.database,
              courseId,
              kind,
              title,
              filename,
              stagedFilePath: staged.tempPath,
              mimeType,
            })
            registered.push({ id: res.source.id, title: res.source.title, deduplicated: res.deduplicated })
            if (!res.deduplicated || res.source.status === 'failed' || res.source.status === 'pending') {
              toEnqueue.push(res.source.id)
            }
          }

          if (toEnqueue.length > 0) {
            runtime.jobQueue.enqueue(toEnqueue)
          }
          return c.json({ registered }, 201)
        } finally {
          await cleanupStagedFiles(parsed.stagedPaths)
        }
      },
    )
    .post('/courses/:courseId/sources/scan-directory', zValidator('json', importDirSchema), async c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId) || !courseExists(runtime.database, courseId)) {
        return c.json({ error: '课程不存在' }, 404)
      }
      const { dirPath, filterSubpaths } = c.req.valid('json')
      try {
        const scanned = await scanDirectoryBounded(dirPath, filterSubpaths)
        return c.json({
          files: scanned.files.map(f => ({
            absPath: f.absPath,
            relPath: f.relPath,
            filename: f.filename,
            title: f.title,
            kind: f.kind,
          })),
        })
      } catch (error) {
        if (error instanceof DirectoryLimitError) {
          return c.json({ error: error.message }, error.status)
        }
        throw error
      }
    })
    .post('/courses/:courseId/sources/import-directory', zValidator('json', importDirSchema), async c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId) || !courseExists(runtime.database, courseId)) {
        return c.json({ error: '课程不存在' }, 404)
      }
      const { dirPath, filterSubpaths } = c.req.valid('json')

      let scanned: Awaited<ReturnType<typeof scanDirectoryBounded>>
      try {
        scanned = await scanDirectoryBounded(dirPath, filterSubpaths)
      } catch (error) {
        if (error instanceof DirectoryLimitError) {
          return c.json({ error: error.message }, error.status)
        }
        throw error
      }

      const registered: Array<{ sourceId: string; kind: SourceKind; title: string; deduplicated: boolean }> = []
      const enqueueSet = new Set<string>()
      let queuedCount = 0
      let copiedBytes = 0

      for (const file of scanned.files) {
        const realFile = await realpath(file.absPath)
        if (!isPathInside(scanned.realRoot, realFile)) {
          return c.json({ error: `文件越界目录范围: ${file.relPath}` }, 400)
        }
        const lst = await lstat(realFile)
        if (!lst.isFile()) {
          continue
        }
        if (lst.size > maxUploadBytes || copiedBytes + lst.size > maxUploadBytes) {
          return c.json({ error: '目录导入文件总大小超过 200 MiB 限制' }, 413)
        }
        const buffer = await readFile(realFile)
        copiedBytes += buffer.byteLength
        if (buffer.byteLength > maxUploadBytes || copiedBytes > maxUploadBytes) {
          return c.json({ error: '目录导入文件总大小超过 200 MiB 限制' }, 413)
        }

        const res = registerSourceAsset({
          database: runtime.database,
          courseId,
          kind: file.kind,
          title: file.title,
          filename: file.filename,
          buffer,
        })
        registered.push({
          sourceId: res.source.id,
          kind: file.kind,
          title: res.source.title,
          deduplicated: res.deduplicated,
        })
        if (!res.deduplicated) {
          queuedCount += 1
          enqueueSet.add(res.source.id)
        }
      }

      // Re-enqueue deduplicated items still pending or failed from an earlier run
      const pendingRows = runtime.database.db
        .select({ id: sources.id })
        .from(sources)
        .where(and(eq(sources.courseId, courseId), inArray(sources.status, ['pending', 'failed'])))
        .all()
      for (const row of pendingRows) {
        enqueueSet.add(row.id)
      }

      if (enqueueSet.size > 0) {
        runtime.jobQueue.enqueue([...enqueueSet])
      }
      return c.json({ registered, queuedCount }, 201)
    })
    .post('/sources/:sourceId/reprocess', c => {
      const sourceId = c.req.param('sourceId')
      if (!isSafeId(sourceId)) {
        return c.json({ error: '无效资料标识' }, 400)
      }
      const src = runtime.database.db.select({ id: sources.id }).from(sources).where(eq(sources.id, sourceId)).get()
      if (!src) {
        return c.json({ error: '资料不存在' }, 404)
      }
      runtime.jobQueue.enqueue([sourceId])
      return c.json({ ok: true })
    })
    .delete('/sources/:sourceId', async c => {
      const sourceId = c.req.param('sourceId')
      if (!isSafeId(sourceId)) {
        return c.json({ error: '无效资料标识' }, 400)
      }
      const deleted = await runtime.jobQueue.runWithSourceDeleteFence(sourceId, () =>
        deleteSourceAndAssets(runtime.database, sourceId),
      )
      if (!deleted) {
        return c.json({ error: '资料不存在' }, 404)
      }
      return c.json({ ok: true })
    })
    .get('/courses/:courseId/jobs/stream', c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId) || !courseExists(runtime.database, courseId)) {
        return c.json({ error: '课程不存在' }, 404)
      }
      const courseStreams = courseJobStreamCounts.get(courseId) ?? 0
      if (activeJobStreams >= maxGlobalJobStreams || courseStreams >= maxCourseJobStreams) {
        return c.json({ error: '实时状态连接数已达上限' }, 429)
      }

      activeJobStreams += 1
      courseJobStreamCounts.set(courseId, courseStreams + 1)

      return streamSSE(c, async stream => {
        const rawSignal = c.req.raw.signal
        let cleaned = false
        let unsubscribe: () => void = () => {}
        let heartbeat: ReturnType<typeof setInterval> | undefined
        let resolveDone: (() => void) | undefined
        let writer: SseEventWriter | undefined

        const cleanup = () => {
          if (cleaned) {
            return
          }
          cleaned = true
          activeJobStreams = Math.max(0, activeJobStreams - 1)
          const currentCourseStreams = courseJobStreamCounts.get(courseId) ?? 0
          if (currentCourseStreams <= 1) {
            courseJobStreamCounts.delete(courseId)
          } else {
            courseJobStreamCounts.set(courseId, currentCourseStreams - 1)
          }
          if (heartbeat !== undefined) {
            clearInterval(heartbeat)
            heartbeat = undefined
          }
          unsubscribe()
          rawSignal.removeEventListener('abort', cleanup)
          writer?.abort()
          resolveDone?.()
        }

        writer = createSseEventWriter(stream, {
          maxPending: maxPendingJobEvents,
          onOverflow: cleanup,
          onError: cleanup,
        })

        if (rawSignal.aborted) {
          cleanup()
          return
        }

        unsubscribe = runtime.jobQueue.subscribe(courseId, event => {
          writer.enqueue('job', JSON.stringify(event))
        })
        heartbeat = setInterval(() => {
          writer.enqueue('ping', 'ok')
        }, 15_000)

        await new Promise<void>(resolve => {
          resolveDone = resolve
          rawSignal.addEventListener('abort', cleanup, { once: true })
          stream.onAbort(cleanup)
          if (rawSignal.aborted || stream.aborted) {
            cleanup()
          }
        })
      })
    })
}
