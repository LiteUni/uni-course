import type { ServerRuntime } from '../context.ts'
import type { ConfinedFile } from '../http/files.ts'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { evidenceUnits, hasText, problems, sliceRawAudioClipBytes, sources } from '@uni-course/core'
import { and, asc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { resolveConfinedFile, serveFileWithHeaders } from '../http/files.ts'
import { isSafeId } from '../http/security.ts'
import { isRequestAbort } from './shared.ts'

function imageMimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.jpg' || ext === '.jpeg') {
    return 'image/jpeg'
  }
  return ext === '.webp' ? 'image/webp' : 'image/png'
}

function buildRenderedPageCandidates(sourceId: string, pageNumber: number): string[] {
  const pageStr = String(pageNumber)
  const rendersRelDir = path.join('renders', sourceId)
  const candidates = [path.join(rendersRelDir, `page-${pageStr}.png`)]
  for (let width = pageStr.length + 1; width <= 4; width += 1) {
    candidates.push(path.join(rendersRelDir, `page-${pageStr.padStart(width, '0')}.png`))
  }
  if (pageNumber === 1) {
    candidates.push(
      path.join(rendersRelDir, 'page-1.jpg'),
      path.join(rendersRelDir, 'page-1.jpeg'),
      path.join(rendersRelDir, 'page-1.webp'),
    )
  }
  return candidates
}

export function createAssetRoutes(runtime: ServerRuntime) {
  let realDataDirPromise: Promise<string> | undefined

  async function getRealDataDir(): Promise<string> {
    if (realDataDirPromise === undefined) {
      realDataDirPromise = realpath(path.resolve(runtime.database.dataDir))
    }
    try {
      return await realDataDirPromise
    } catch (error) {
      realDataDirPromise = undefined
      throw error
    }
  }

  async function resolveSafeDataFile(relPath: string): Promise<ConfinedFile | undefined> {
    const realRoot = await getRealDataDir().catch(() => undefined)
    return resolveConfinedFile(runtime.database.dataDir, relPath, realRoot)
  }

  async function resolveRenderedPageFile(
    sourceId: string,
    pageNumber: number,
    imageRelPath?: string | null,
  ): Promise<ConfinedFile | undefined> {
    if (hasText(imageRelPath)) {
      return resolveSafeDataFile(imageRelPath)
    }
    for (const candidate of buildRenderedPageCandidates(sourceId, pageNumber)) {
      const file = await resolveSafeDataFile(candidate)
      if (file) {
        return file
      }
    }
    return undefined
  }

  return new Hono()
    .get('/sources/:sourceId/pages', c => {
      const sourceId = c.req.param('sourceId')
      if (!isSafeId(sourceId)) {
        return c.json({ error: '无效资料标识' }, 400)
      }
      const pages = runtime.database.db
        .select({
          id: evidenceUnits.id,
          courseId: evidenceUnits.courseId,
          sourceId: evidenceUnits.sourceId,
          nodeId: evidenceUnits.nodeId,
          kind: evidenceUnits.kind,
          title: evidenceUnits.title,
          pageNumber: evidenceUnits.pageNumber,
          timeStartSec: evidenceUnits.timeStartSec,
          timeEndSec: evidenceUnits.timeEndSec,
          markdownText: evidenceUnits.markdownText,
          visualDescription: evidenceUnits.visualDescription,
          hasPuaChars: evidenceUnits.hasPuaChars,
          imageRelPath: evidenceUnits.imageRelPath,
          generatorModel: evidenceUnits.generatorModel,
        })
        .from(evidenceUnits)
        .where(eq(evidenceUnits.sourceId, sourceId))
        .orderBy(asc(evidenceUnits.pageNumber))
        .all()
      return c.json({ pages })
    })
    .get('/sources/:sourceId/page/:pageNumber', async c => {
      const sourceId = c.req.param('sourceId')
      const pageNumber = Number(c.req.param('pageNumber'))
      if (!isSafeId(sourceId) || !Number.isInteger(pageNumber) || pageNumber < 1) {
        return c.json({ error: '无效页码' }, 400)
      }

      const ev = runtime.database.db
        .select({ imageRelPath: evidenceUnits.imageRelPath })
        .from(evidenceUnits)
        .where(and(eq(evidenceUnits.sourceId, sourceId), eq(evidenceUnits.pageNumber, pageNumber)))
        .get()

      const file = await resolveRenderedPageFile(sourceId, pageNumber, ev?.imageRelPath)
      if (!file) {
        return c.json({ error: '页面图像不存在' }, 404)
      }

      return serveFileWithHeaders(c, file, {
        contentType: imageMimeTypeForPath(file.absPath),
        cacheControl: 'private, max-age=3600',
        extraHeaders: { 'Content-Security-Policy': "default-src 'none'" },
      })
    })
    .get('/problems/:problemId/crop', async c => {
      const problemId = c.req.param('problemId')
      if (!isSafeId(problemId)) {
        return c.json({ error: '无效题目标识' }, 400)
      }
      const prob = runtime.database.db
        .select({ cropImageRelPath: problems.cropImageRelPath })
        .from(problems)
        .where(eq(problems.id, problemId))
        .get()
      if (!hasText(prob?.cropImageRelPath)) {
        return c.json({ error: '题目裁剪图不存在' }, 404)
      }
      const file = await resolveSafeDataFile(prob.cropImageRelPath)
      if (!file) {
        return c.json({ error: '题目裁剪图文件丢失' }, 404)
      }
      return serveFileWithHeaders(c, file, {
        contentType: imageMimeTypeForPath(file.absPath),
        cacheControl: 'private, max-age=3600',
        extraHeaders: { 'Content-Security-Policy': "default-src 'none'" },
      })
    })
    .get('/sources/:sourceId/media', async c => {
      const sourceId = c.req.param('sourceId')
      if (!isSafeId(sourceId)) {
        return c.json({ error: '无效资料标识' }, 400)
      }
      const src = runtime.database.db
        .select({ assetRelPath: sources.assetRelPath, mimeType: sources.mimeType })
        .from(sources)
        .where(eq(sources.id, sourceId))
        .get()
      if (!src) {
        return c.json({ error: '资料不存在' }, 404)
      }
      const file = await resolveSafeDataFile(src.assetRelPath)
      if (!file) {
        return c.json({ error: '媒体文件不存在' }, 404)
      }

      return serveFileWithHeaders(c, file, {
        contentType: src.mimeType,
        cacheControl: 'private, max-age=3600',
        supportRange: true,
        extraHeaders: { 'Content-Security-Policy': "default-src 'none'" },
      })
    })
    .get('/sources/:sourceId/clip', async c => {
      const sourceId = c.req.param('sourceId')
      if (!isSafeId(sourceId)) {
        return c.json({ error: '无效资料标识' }, 400)
      }
      if (c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 })
      }
      const startSec = Number(c.req.query('start') ?? '0')
      const endSec = Number(c.req.query('end') ?? '30')
      if (!Number.isFinite(startSec) || startSec < 0 || !Number.isFinite(endSec) || endSec <= startSec) {
        return c.json({ error: '无效时间范围' }, 400)
      }
      const src = runtime.database.db
        .select({ assetRelPath: sources.assetRelPath, kind: sources.kind })
        .from(sources)
        .where(eq(sources.id, sourceId))
        .get()
      if (!src) {
        return c.json({ error: '音视频资料不存在' }, 404)
      }
      if (src.kind !== 'audio' && src.kind !== 'video') {
        return c.json({ error: '资料不是音视频' }, 400)
      }
      const file = await resolveSafeDataFile(src.assetRelPath)
      if (!file) {
        return c.json({ error: '音频文件不存在' }, 404)
      }
      if (c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 })
      }
      try {
        const clip = await sliceRawAudioClipBytes({
          assetPath: file.absPath,
          startSec,
          endSec,
          maxDurationSec: 90,
          signal: c.req.raw.signal,
        })
        if (c.req.raw.signal.aborted) {
          return new Response(null, { status: 499 })
        }
        return new Response(new Uint8Array(clip.buffer.buffer, clip.buffer.byteOffset, clip.buffer.byteLength), {
          headers: {
            'Content-Type': 'audio/mpeg',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        })
      } catch (error) {
        if (isRequestAbort(c.req.raw.signal, error)) {
          return new Response(null, { status: 499 })
        }
        throw error
      }
    })
}
