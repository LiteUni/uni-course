import type { ServerRuntime } from '../context.ts'
import type { CornellModule, StudyNoteRecord, StudyPlanMode } from '@uni-course/core'
import type { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { zValidator } from '@hono/zod-validator'
import {
  compileStudyNoteToPdf,
  exportStudyNoteToTypst,
  exportStudyNoteTypstBundle,
  generateStudyNote,
  hasText,
  renderCornellTypTemplate,
} from '@uni-course/core'
import { Hono } from 'hono'
import { matchesIfNoneMatch } from '../http/files.ts'
import { isSafeId, sanitizeHeaderFilename } from '../http/security.ts'
import { courseExists, isCourseNotFoundError, parseJsonArray, studyGenerationSchema } from './shared.ts'

const maxConcurrentTypstCompiles = 2
const maxQueuedTypstWaiters = 8

class TypstCompilationSaturatedError extends Error {
  constructor() {
    super('Typst compilation queue is saturated')
    this.name = 'TypstCompilationSaturatedError'
  }
}

interface NoteSummaryRow {
  id: string
  courseId: string
  nodeId: string | null
  scopeNodeIdsJson: string
  mode: string
  title: string
  subtitle: string
  moduleCount: number
  createdAt: string
  updatedAt: string
}

interface NoteDetailRow {
  id: string
  courseId: string
  nodeId: string | null
  scopeNodeIdsJson: string
  mode: string
  title: string
  subtitle: string
  modulesJson: string
  createdAt: string
  updatedAt: string
  courseName?: string | null
}

interface NoteTemplateMetaRow {
  title: string
  mode: string
  courseName: string | null
}

interface NotePdfMetaRow {
  updatedAt: string
  mode: string
  pdfValidator: string
  pdfValidatorCourseName: string
  courseName: string | null
}

function pdfNotModifiedResponse(etag: string): Response {
  return new Response(null, {
    status: 304,
    headers: {
      ETag: etag,
      'Cache-Control': 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

function hydrateNoteRow(row: NoteDetailRow): StudyNoteRecord {
  return {
    id: row.id,
    courseId: row.courseId,
    nodeId: row.nodeId,
    scopeNodeIds: parseJsonArray<string>(row.scopeNodeIdsJson),
    mode: row.mode as StudyPlanMode,
    title: row.title,
    subtitle: row.subtitle,
    modules: parseJsonArray<CornellModule>(row.modulesJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function createNoteRoutes(runtime: ServerRuntime) {
  let activeTypstCompiles = 0
  const typstWaiters: Array<() => void> = []
  const inFlightPdfCompiles = new Map<string, Promise<Buffer>>()

  async function runWithTypstSemaphore<T>(fn: () => Promise<T>): Promise<T> {
    if (activeTypstCompiles >= maxConcurrentTypstCompiles) {
      if (typstWaiters.length >= maxQueuedTypstWaiters) {
        throw new TypstCompilationSaturatedError()
      }
      await new Promise<void>(resolve => {
        typstWaiters.push(resolve)
      })
    }
    activeTypstCompiles += 1
    try {
      return await fn()
    } finally {
      activeTypstCompiles -= 1
      const next = typstWaiters.shift()
      next?.()
    }
  }

  const listNotesStmt = runtime.database.sqlite.prepare<[string], NoteSummaryRow>(`
    SELECT
      id,
      course_id AS courseId,
      node_id AS nodeId,
      scope_node_ids_json AS scopeNodeIdsJson,
      mode,
      title,
      subtitle,
      module_count AS moduleCount,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM study_notes
    WHERE course_id = ?
    ORDER BY updated_at DESC
  `)

  const getNoteStmt = runtime.database.sqlite.prepare<[string], NoteDetailRow>(`
    SELECT
      id,
      course_id AS courseId,
      node_id AS nodeId,
      scope_node_ids_json AS scopeNodeIdsJson,
      mode,
      title,
      subtitle,
      modules_json AS modulesJson,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM study_notes
    WHERE id = ?
  `)

  const getNoteWithCourseStmt = runtime.database.sqlite.prepare<[string], NoteDetailRow>(`
    SELECT
      sn.id,
      sn.course_id AS courseId,
      sn.node_id AS nodeId,
      sn.scope_node_ids_json AS scopeNodeIdsJson,
      sn.mode,
      sn.title,
      sn.subtitle,
      sn.modules_json AS modulesJson,
      sn.created_at AS createdAt,
      sn.updated_at AS updatedAt,
      c.name AS courseName
    FROM study_notes sn
    LEFT JOIN courses c ON c.id = sn.course_id
    WHERE sn.id = ?
  `)

  const getNoteTemplateMetaStmt = runtime.database.sqlite.prepare<[string], NoteTemplateMetaRow>(`
    SELECT
      sn.title,
      sn.mode,
      c.name AS courseName
    FROM study_notes sn
    LEFT JOIN courses c ON c.id = sn.course_id
    WHERE sn.id = ?
  `)

  const getNotePdfMetaStmt = runtime.database.sqlite.prepare<[string], NotePdfMetaRow>(`
    SELECT
      sn.updated_at AS updatedAt,
      sn.mode,
      sn.pdf_validator AS pdfValidator,
      sn.pdf_validator_course_name AS pdfValidatorCourseName,
      c.name AS courseName
    FROM study_notes sn
    LEFT JOIN courses c ON c.id = sn.course_id
    WHERE sn.id = ?
  `)

  const updateNotePdfValidatorStmt = runtime.database.sqlite.prepare<
    [string, string, string, string, string, string, string]
  >(`
    UPDATE study_notes
    SET pdf_validator = ?, pdf_validator_course_name = ?
    WHERE id = ? AND updated_at = ? AND mode = ? AND title = ? AND subtitle = ?
  `)

  const deleteNoteStmt = runtime.database.sqlite.prepare<[string]>('DELETE FROM study_notes WHERE id = ?')

  return new Hono()
    .get('/courses/:courseId/notes', c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId)) {
        return c.json({ error: '无效课程标识' }, 400)
      }
      const notes = listNotesStmt.all(courseId).map(row => ({
        id: row.id,
        courseId: row.courseId,
        nodeId: row.nodeId,
        scopeNodeIds: parseJsonArray<string>(row.scopeNodeIdsJson),
        mode: row.mode as StudyPlanMode,
        title: row.title,
        subtitle: row.subtitle,
        moduleCount: row.moduleCount,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }))
      return c.json({ notes })
    })
    .get('/notes/:noteId', c => {
      const noteId = c.req.param('noteId')
      if (!isSafeId(noteId)) {
        return c.json({ error: '无效讲义标识' }, 400)
      }
      const row = getNoteStmt.get(noteId)
      if (!row) {
        return c.json({ error: '讲义不存在' }, 404)
      }
      return c.json({ note: hydrateNoteRow(row) })
    })
    .post('/courses/:courseId/notes', zValidator('json', studyGenerationSchema), async c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId) || !courseExists(runtime.database, courseId)) {
        return c.json({ error: '课程不存在' }, 404)
      }
      const body = c.req.valid('json')
      try {
        const note = await generateStudyNote({
          database: runtime.database,
          gateway: runtime.gateway,
          courseId,
          mode: body.mode,
          ...(body.scopeNodeIds ? { scopeNodeIds: body.scopeNodeIds } : {}),
          ...(hasText(body.focusNote) ? { focusNote: body.focusNote } : {}),
        })
        return c.json({ note }, 201)
      } catch (error) {
        if (isCourseNotFoundError(error)) {
          return c.json({ error: '课程不存在' }, 404)
        }
        throw error
      }
    })
    .delete('/notes/:noteId', c => {
      const noteId = c.req.param('noteId')
      if (!isSafeId(noteId)) {
        return c.json({ error: '无效讲义标识' }, 400)
      }
      const info = deleteNoteStmt.run(noteId)
      if (info.changes === 0) {
        return c.json({ error: '讲义不存在' }, 404)
      }
      return c.json({ ok: true })
    })
    .get('/notes/:noteId/typst', c => {
      const noteId = c.req.param('noteId')
      if (!isSafeId(noteId)) {
        return c.json({ error: '无效讲义标识' }, 400)
      }
      const part = c.req.query('part')
      const respondTypst = (filename: string, content: string) =>
        c.text(content, 200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
        })

      if (part === 'cornell') {
        const meta = getNoteTemplateMetaStmt.get(noteId)
        if (!meta) {
          return c.json({ error: '讲义不存在' }, 404)
        }
        const docTitle = `${meta.courseName ?? '课程讲义'}｜${meta.title}`
        const footerLabel = meta.mode === 'preview' ? '自学预习讲义' : '自学复习讲义'
        return respondTypst('cornell.typ', renderCornellTypTemplate(docTitle, footerLabel))
      }

      const row = getNoteWithCourseStmt.get(noteId)
      if (!row) {
        return c.json({ error: '讲义不存在' }, 404)
      }
      const note = hydrateNoteRow(row)
      const courseName = row.courseName ?? '课程讲义'
      if (part === 'note') {
        return respondTypst('notes.typ', exportStudyNoteTypstBundle(note, courseName).noteTyp)
      }
      const exported = exportStudyNoteToTypst(note, courseName)
      if (part === 'combined') {
        return respondTypst('cornell-notes.typ', exported.combinedTyp)
      }
      return c.json(exported)
    })
    .get('/notes/:noteId/pdf', async c => {
      const noteId = c.req.param('noteId')
      if (!isSafeId(noteId)) {
        return c.json({ error: '无效讲义标识' }, 400)
      }
      const meta = getNotePdfMetaStmt.get(noteId)
      if (!meta) {
        return c.json({ error: '讲义不存在' }, 404)
      }
      const ifNoneMatch = c.req.header('if-none-match')
      const metaCourseName = meta.courseName ?? '课程讲义'
      const hasValidCachedValidator = meta.pdfValidator !== '' && meta.pdfValidatorCourseName === metaCourseName
      if (hasValidCachedValidator) {
        const cachedEtag = `"pdf-${meta.pdfValidator}"`
        if (matchesIfNoneMatch(ifNoneMatch, cachedEtag)) {
          return pdfNotModifiedResponse(cachedEtag)
        }
      }

      const row = getNoteWithCourseStmt.get(noteId)
      if (!row) {
        return c.json({ error: '讲义不存在' }, 404)
      }
      const courseName = row.courseName ?? '课程讲义'
      const canReuseMetaValidator =
        hasValidCachedValidator &&
        row.updatedAt === meta.updatedAt &&
        row.mode === meta.mode &&
        courseName === metaCourseName
      let etagHash: string
      if (canReuseMetaValidator) {
        etagHash = meta.pdfValidator
      } else {
        etagHash = createHash('sha256')
          .update(JSON.stringify([row.updatedAt, row.mode, row.title, row.subtitle, row.modulesJson, courseName]))
          .digest('hex')
          .slice(0, 24)
        updateNotePdfValidatorStmt.run(etagHash, courseName, noteId, row.updatedAt, row.mode, row.title, row.subtitle)
      }
      const etag = `"pdf-${etagHash}"`
      if (matchesIfNoneMatch(ifNoneMatch, etag)) {
        return pdfNotModifiedResponse(etag)
      }

      const compileKey = `${noteId}:${etagHash}`
      let compilePromise = inFlightPdfCompiles.get(compileKey)
      if (compilePromise === undefined) {
        const note = hydrateNoteRow(row)
        compilePromise = runWithTypstSemaphore(async () => compileStudyNoteToPdf(note, courseName)).finally(() => {
          inFlightPdfCompiles.delete(compileKey)
        })
        inFlightPdfCompiles.set(compileKey, compilePromise)
      }

      let pdfBuffer: Buffer
      try {
        pdfBuffer = await compilePromise
      } catch (error) {
        if (error instanceof TypstCompilationSaturatedError) {
          return c.json({ error: 'PDF 导出繁忙，请稍后重试' }, 503, { 'Retry-After': '2' })
        }
        throw error
      }

      const safeTitle = sanitizeHeaderFilename(row.title, 'cornell-notes')
      const encodedName = encodeURIComponent(`${safeTitle}-康奈尔讲义.pdf`)
      return new Response(new Uint8Array(pdfBuffer.buffer, pdfBuffer.byteOffset, pdfBuffer.byteLength), {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="cornell-notes.pdf"; filename*=UTF-8''${encodedName}`,
          ETag: etag,
          'Cache-Control': 'private, no-cache',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    })
}
