import type { ServerRuntime } from '../context.ts'
import type { practiceAttempts } from '@uni-course/core'
import { Buffer } from 'node:buffer'
import { zValidator } from '@hono/zod-validator'
import {
  collectSubtreeNodeIds,
  compareProblemsNaturally,
  courseNodes,
  generateTargetedProblem,
  gradePracticeAttempt,
  hasText,
  problems,
  sources,
  weaknessLedger,
} from '@uni-course/core'
import { and, desc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { isSafeId } from '../http/security.ts'
import { courseExists, isRequestAbort, parseJsonArray } from './shared.ts'

const maxAttemptBodyBytes = 16 * 1024 * 1024
const maxAttemptImageBytes = 10 * 1024 * 1024

const pngMagicHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const jpegMagicHeader = Buffer.from([255, 216, 255])

function matchesImageMagicHeader(subtype: string, buf: Buffer): boolean {
  if (subtype === 'png') {
    return buf.byteLength >= 8 && buf.subarray(0, 8).equals(pngMagicHeader)
  }
  if (subtype === 'jpeg' || subtype === 'jpg') {
    return buf.byteLength >= 3 && buf.subarray(0, 3).equals(jpegMagicHeader)
  }
  if (subtype === 'webp') {
    return (
      buf.byteLength >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    )
  }
  return false
}

function isAttemptImageValidationError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  return /user answer image|unsupported image format|exceeds pixel limit|corrupt header|input buffer|vips|pngload|jpeg|webp/i.test(
    error.message,
  )
}

function isValidAttemptImageDataUrl(dataUrl: string): boolean {
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/)
  if (!match) {
    return false
  }
  const subtype = match[1]!
  const payload = match[2]!
  if (payload.length === 0 || payload.length % 4 !== 0) {
    return false
  }
  const decoded = Buffer.from(payload, 'base64')
  if (decoded.byteLength === 0 || decoded.byteLength > maxAttemptImageBytes) {
    return false
  }
  if (decoded.toString('base64') !== payload) {
    return false
  }
  return matchesImageMagicHeader(subtype, decoded)
}

const attemptSchema = z.object({
  userAnswerText: z.string().max(50_000).default(''),
  userAnswerImageDataUrl: z
    .string()
    .max(Math.ceil(maxAttemptImageBytes * 1.4))
    .refine(isValidAttemptImageDataUrl, '无效图片格式')
    .optional(),
})

const generateDrillSchema = z.object({
  weaknessId: z.string().min(1).max(128).optional(),
  nodeId: z.string().min(1).max(128).optional(),
  focusPrompt: z.string().max(8000).optional(),
})

const resolveWeaknessSchema = z.object({
  resolved: z.boolean(),
})

type ProblemRow = typeof problems.$inferSelect
type AttemptRow = typeof practiceAttempts.$inferSelect

type ProblemWithAttemptRow = ProblemRow & {
  attemptId: string | null
  attemptCourseId: string | null
  attemptProblemId: string | null
  attemptUserAnswerText: string | null
  attemptUserAnswerImageRelPath: string | null
  attemptVerdict: string | null
  attemptFeedbackMarkdown: string | null
  attemptDetectedWeaknessIdsJson: string | null
  attemptCreatedAt: string | null
}

function hydrateLatestAttempt(row: ProblemWithAttemptRow): AttemptRow | null {
  if (
    row.attemptId === null ||
    row.attemptCourseId === null ||
    row.attemptProblemId === null ||
    row.attemptUserAnswerText === null ||
    row.attemptVerdict === null ||
    row.attemptFeedbackMarkdown === null ||
    row.attemptDetectedWeaknessIdsJson === null ||
    row.attemptCreatedAt === null
  ) {
    return null
  }
  return {
    id: row.attemptId,
    courseId: row.attemptCourseId,
    problemId: row.attemptProblemId,
    userAnswerText: row.attemptUserAnswerText,
    userAnswerImageRelPath: row.attemptUserAnswerImageRelPath,
    verdict: row.attemptVerdict,
    feedbackMarkdown: row.attemptFeedbackMarkdown,
    detectedWeaknessIdsJson: row.attemptDetectedWeaknessIdsJson,
    createdAt: row.attemptCreatedAt,
  }
}

const problemWithLatestAttemptSelectColumns = `
  p.id,
  p.course_id AS courseId,
  p.source_id AS sourceId,
  p.node_ids_json AS nodeIdsJson,
  p.origin,
  p.problem_code AS problemCode,
  p.stem_markdown AS stemMarkdown,
  p.visual_description AS visualDescription,
  p.crop_image_rel_path AS cropImageRelPath,
  p.page_number AS pageNumber,
  p.bbox_json AS bboxJson,
  p.answer_markdown AS answerMarkdown,
  p.solution_markdown AS solutionMarkdown,
  p.verification_code AS verificationCode,
  p.target_weakness_id AS targetWeaknessId,
  p.created_at AS createdAt,
  pa.id AS attemptId,
  pa.course_id AS attemptCourseId,
  pa.problem_id AS attemptProblemId,
  pa.user_answer_text AS attemptUserAnswerText,
  pa.user_answer_image_rel_path AS attemptUserAnswerImageRelPath,
  pa.verdict AS attemptVerdict,
  pa.feedback_markdown AS attemptFeedbackMarkdown,
  pa.detected_weakness_ids_json AS attemptDetectedWeaknessIdsJson,
  pa.created_at AS attemptCreatedAt
`

const latestAttemptJoinSql = `
  LEFT JOIN practice_attempts pa ON pa.rowid = (
    SELECT sub.rowid
    FROM practice_attempts sub
    WHERE sub.problem_id = p.id
    ORDER BY sub.created_at DESC, sub.rowid DESC
    LIMIT 1
  )
`

export function createPracticeRoutes(runtime: ServerRuntime) {
  const problemsByIdsStmt = runtime.database.sqlite.prepare<[string], ProblemWithAttemptRow>(`
    SELECT ${problemWithLatestAttemptSelectColumns}
    FROM json_each(?) AS target
    JOIN problems p ON p.id = target.value
    ${latestAttemptJoinSql}
  `)

  const allProblemsWithAttemptsStmt = runtime.database.sqlite.prepare<
    [string, string | null, string | null, string | null, string | null],
    ProblemWithAttemptRow
  >(`
    SELECT ${problemWithLatestAttemptSelectColumns}
    FROM problems p
    ${latestAttemptJoinSql}
    WHERE p.course_id = ?
      AND (? IS NULL OR p.origin = ?)
      AND (? IS NULL OR p.target_weakness_id = ?)
  `)

  return new Hono()
    .get('/courses/:courseId/problems', c => {
      const db = runtime.database.db
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId)) {
        return c.json({ error: '无效课程标识' }, 400)
      }
      const nodeIdFilter = c.req.query('nodeId')
      const originFilter = c.req.query('origin')
      const weaknessIdFilter = c.req.query('weaknessId')
      const normalizedOrigin = hasText(originFilter) ? originFilter : null
      const normalizedWeaknessId = hasText(weaknessIdFilter) ? weaknessIdFilter : null

      let rowsWithAttempts: ProblemWithAttemptRow[]
      const parsedNodeIdsById = new Map<string, string[]>()

      if (hasText(nodeIdFilter)) {
        const problemFilters = [eq(problems.courseId, courseId)]
        if (normalizedOrigin !== null) {
          problemFilters.push(eq(problems.origin, normalizedOrigin))
        }
        if (normalizedWeaknessId !== null) {
          problemFilters.push(eq(problems.targetWeaknessId, normalizedWeaknessId))
        }
        const candidates = db
          .select({ id: problems.id, nodeIdsJson: problems.nodeIdsJson })
          .from(problems)
          .where(and(...problemFilters))
          .all()
        if (candidates.length === 0) {
          return c.json({ problems: [] })
        }

        const targetNodeIds = collectSubtreeNodeIds(
          db
            .select({ id: courseNodes.id, parentId: courseNodes.parentId })
            .from(courseNodes)
            .where(eq(courseNodes.courseId, courseId))
            .all(),
          [nodeIdFilter],
        )
        const matchedIds: string[] = []
        for (const cand of candidates) {
          const nodeIds = parseJsonArray<string>(cand.nodeIdsJson)
          if (nodeIds.some(id => targetNodeIds.has(id))) {
            matchedIds.push(cand.id)
            parsedNodeIdsById.set(cand.id, nodeIds)
          }
        }
        if (matchedIds.length === 0) {
          return c.json({ problems: [] })
        }
        rowsWithAttempts = problemsByIdsStmt.all(JSON.stringify(matchedIds))
      } else {
        rowsWithAttempts = allProblemsWithAttemptsStmt.all(
          courseId,
          normalizedOrigin,
          normalizedOrigin,
          normalizedWeaknessId,
          normalizedWeaknessId,
        )
        if (rowsWithAttempts.length === 0) {
          return c.json({ problems: [] })
        }
      }

      const courseSources = db
        .select({ id: sources.id, title: sources.title })
        .from(sources)
        .where(eq(sources.courseId, courseId))
        .all()
      const sourceTitleById = new Map(courseSources.map(s => [s.id, s.title]))

      rowsWithAttempts.sort((a, b) => compareProblemsNaturally(a, b, sourceTitleById))

      const list = rowsWithAttempts.map(p => ({
        id: p.id,
        courseId: p.courseId,
        sourceId: p.sourceId,
        sourceTitle: hasText(p.sourceId) ? (sourceTitleById.get(p.sourceId) ?? '') : 'AI 针对性突破题',
        nodeIds: parsedNodeIdsById.get(p.id) ?? parseJsonArray<string>(p.nodeIdsJson),
        origin: p.origin,
        problemCode: p.problemCode,
        stemMarkdown: p.stemMarkdown,
        visualDescription: p.visualDescription,
        hasCropImage: Boolean(p.cropImageRelPath),
        pageNumber: p.pageNumber,
        bbox: hasText(p.bboxJson) ? parseJsonArray<number>(p.bboxJson) : null,
        answerMarkdown: p.answerMarkdown,
        solutionMarkdown: p.solutionMarkdown,
        verificationCode: p.verificationCode,
        targetWeaknessId: p.targetWeaknessId,
        latestAttempt: hydrateLatestAttempt(p),
        createdAt: p.createdAt,
      }))

      return c.json({ problems: list })
    })
    .post(
      '/courses/:courseId/problems/:problemId/attempt',
      bodyLimit({
        maxSize: maxAttemptBodyBytes,
        onError: c => c.json({ error: '作答内容过大' }, 413),
      }),
      zValidator('json', attemptSchema),
      async c => {
        const courseId = c.req.param('courseId')
        const problemId = c.req.param('problemId')
        if (!isSafeId(courseId) || !isSafeId(problemId)) {
          return c.json({ error: '无效参数标识' }, 400)
        }
        const existingProb = runtime.database.db
          .select({ id: problems.id, courseId: problems.courseId })
          .from(problems)
          .where(eq(problems.id, problemId))
          .get()
        if (!existingProb || existingProb.courseId !== courseId) {
          return c.json({ error: '题目不存在' }, 404)
        }

        if (c.req.raw.signal.aborted) {
          return new Response(null, { status: 499 })
        }
        const body = c.req.valid('json')
        try {
          const result = await gradePracticeAttempt({
            database: runtime.database,
            gateway: runtime.gateway,
            courseId,
            problemId,
            userAnswerText: body.userAnswerText,
            signal: c.req.raw.signal,
            ...(hasText(body.userAnswerImageDataUrl) ? { userAnswerImageDataUrl: body.userAnswerImageDataUrl } : {}),
          })
          return c.json(result, 201)
        } catch (error) {
          if (isRequestAbort(c.req.raw.signal, error)) {
            return new Response(null, { status: 499 })
          }
          if (isAttemptImageValidationError(error)) {
            return c.json({ error: '无效图片格式或大小' }, 400)
          }
          throw error
        }
      },
    )
    .get('/courses/:courseId/weaknesses', c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId)) {
        return c.json({ error: '无效课程标识' }, 400)
      }
      const list = runtime.database.db
        .select({
          weakness: weaknessLedger,
          nodeTitle: courseNodes.title,
        })
        .from(weaknessLedger)
        .leftJoin(courseNodes, eq(weaknessLedger.nodeId, courseNodes.id))
        .where(eq(weaknessLedger.courseId, courseId))
        .orderBy(desc(weaknessLedger.updatedAt))
        .all()
        .map(row => ({
          ...row.weakness,
          nodeTitle: row.nodeTitle ?? '',
        }))

      return c.json({ weaknesses: list })
    })
    .patch('/weaknesses/:weaknessId/resolve', zValidator('json', resolveWeaknessSchema), c => {
      const weaknessId = c.req.param('weaknessId')
      if (!isSafeId(weaknessId)) {
        return c.json({ error: '无效薄弱点标识' }, 400)
      }
      const body = c.req.valid('json')
      const now = new Date().toISOString()
      const [row] = runtime.database.db
        .update(weaknessLedger)
        .set({
          resolvedAt: body.resolved ? now : null,
          updatedAt: now,
        })
        .where(eq(weaknessLedger.id, weaknessId))
        .returning()
        .all()
      if (!row) {
        return c.json({ error: '薄弱点记录不存在' }, 404)
      }
      return c.json({ weakness: row })
    })
    .post('/courses/:courseId/drills/generate', zValidator('json', generateDrillSchema), async c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId) || !courseExists(runtime.database, courseId)) {
        return c.json({ error: '课程不存在' }, 404)
      }
      const body = c.req.valid('json')
      if (hasText(body.weaknessId)) {
        if (!isSafeId(body.weaknessId)) {
          return c.json({ error: '无效薄弱点标识' }, 400)
        }
        const w = runtime.database.db
          .select({ id: weaknessLedger.id, courseId: weaknessLedger.courseId })
          .from(weaknessLedger)
          .where(eq(weaknessLedger.id, body.weaknessId))
          .get()
        if (!w || w.courseId !== courseId) {
          return c.json({ error: '薄弱点记录不存在' }, 404)
        }
      }
      if (hasText(body.nodeId)) {
        if (!isSafeId(body.nodeId)) {
          return c.json({ error: '无效节点标识' }, 400)
        }
        const node = runtime.database.db
          .select({ id: courseNodes.id, courseId: courseNodes.courseId })
          .from(courseNodes)
          .where(eq(courseNodes.id, body.nodeId))
          .get()
        if (!node || node.courseId !== courseId) {
          return c.json({ error: '课程节点不存在' }, 404)
        }
      }

      if (c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 })
      }
      try {
        const generated = await generateTargetedProblem({
          database: runtime.database,
          gateway: runtime.gateway,
          courseId,
          signal: c.req.raw.signal,
          ...(hasText(body.weaknessId) ? { weaknessId: body.weaknessId } : {}),
          ...(hasText(body.nodeId) ? { nodeId: body.nodeId } : {}),
          ...(hasText(body.focusPrompt) ? { focusPrompt: body.focusPrompt } : {}),
        })
        return c.json(generated, 201)
      } catch (error) {
        if (isRequestAbort(c.req.raw.signal, error)) {
          return new Response(null, { status: 499 })
        }
        throw error
      }
    })
}
