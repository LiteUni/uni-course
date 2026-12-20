import type { ServerRuntime } from '../context.ts'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { zValidator } from '@hono/zod-validator'
import { courses, sources } from '@uni-course/core'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { isPathInside } from '../http/files.ts'
import { isSafeId } from '../http/security.ts'
import { parseJsonArray } from './shared.ts'

const createCourseSchema = z.object({
  name: z.string().trim().min(1).max(120),
  term: z.string().trim().max(60).default(''),
  description: z.string().trim().max(500).default(''),
})

const updateCourseSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  term: z.string().trim().max(60).optional(),
  description: z.string().trim().max(500).optional(),
})

interface CourseSummaryRow {
  id: string
  name: string
  term: string
  description: string
  createdAt: string
  sourceCount: number
  processingSourceCount: number
  nodeCount: number
  noteCount: number
  problemCount: number
  activeWeaknessCount: number
  latestNoteJson: string | null
  latestPlanId: string | null
  latestPlanTitle: string | null
  latestPlanMode: string | null
  latestPlanStepsJson: string | null
}

interface LatestNoteJson {
  id: string
  title: string
  mode: 'preview' | 'review'
  updatedAt: string
}

async function removeCourseDirsAsync(dataDir: string, courseId: string, sourceIds: readonly string[]): Promise<void> {
  const absRoot = path.resolve(dataDir)
  const relTargets: string[] = [path.join('assets', courseId), path.join('attempts', courseId)]
  for (const sourceId of sourceIds) {
    if (isSafeId(sourceId)) {
      relTargets.push(path.join('renders', sourceId), path.join('crops', sourceId))
    }
  }
  const dirConcurrency = 6
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(dirConcurrency, relTargets.length) }, async () => {
      while (cursor < relTargets.length) {
        const rel = relTargets[cursor]!
        cursor += 1
        const target = path.resolve(absRoot, rel)
        if (!isPathInside(absRoot, target)) {
          continue
        }
        try {
          await rm(target, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup after committed database deletion
        }
      }
    }),
  )
}

export function createCourseRoutes(runtime: ServerRuntime) {
  const listCoursesStmt = runtime.database.sqlite.prepare<[], CourseSummaryRow>(`
    SELECT
      c.id,
      c.name,
      c.term,
      c.description,
      c.created_at AS createdAt,
      COALESCE(src_agg.total_count, 0) AS sourceCount,
      COALESCE(src_agg.processing_count, 0) AS processingSourceCount,
      (SELECT COUNT(*) FROM course_nodes n WHERE n.course_id = c.id) AS nodeCount,
      (SELECT COUNT(*) FROM study_notes sn WHERE sn.course_id = c.id) AS noteCount,
      (SELECT COUNT(*) FROM problems p WHERE p.course_id = c.id) AS problemCount,
      (SELECT COUNT(*) FROM weakness_ledger w WHERE w.course_id = c.id AND (w.resolved_at IS NULL OR w.resolved_at = '')) AS activeWeaknessCount,
      (
        SELECT json_object('id', sn.id, 'title', sn.title, 'mode', sn.mode, 'updatedAt', sn.updated_at)
        FROM study_notes sn
        WHERE sn.course_id = c.id
        ORDER BY sn.updated_at DESC, sn.rowid DESC
        LIMIT 1
      ) AS latestNoteJson,
      lp.id AS latestPlanId,
      lp.title AS latestPlanTitle,
      lp.mode AS latestPlanMode,
      lp.steps_json AS latestPlanStepsJson
    FROM courses c
    LEFT JOIN (
      SELECT
        course_id,
        COUNT(*) AS total_count,
        COUNT(CASE WHEN status IN ('processing', 'pending') THEN 1 END) AS processing_count
      FROM sources
      GROUP BY course_id
    ) src_agg ON src_agg.course_id = c.id
    LEFT JOIN study_plans lp ON lp.rowid = (
      SELECT sp.rowid
      FROM study_plans sp
      WHERE sp.course_id = c.id
      ORDER BY sp.created_at DESC, sp.rowid DESC
      LIMIT 1
    )
    ORDER BY c.created_at DESC
  `)

  const updateCourseStmt = runtime.database.sqlite.prepare<
    [string | null, string | null, string | null, string],
    typeof courses.$inferSelect
  >(`
    UPDATE courses
    SET
      name = COALESCE(?, name),
      term = COALESCE(?, term),
      description = COALESCE(?, description)
    WHERE id = ?
    RETURNING id, name, term, description, created_at AS createdAt
  `)

  const deleteCourseTx = runtime.database.sqlite.transaction((courseId: string): string[] | undefined => {
    const course = runtime.database.db.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId)).get()
    if (!course) {
      return undefined
    }
    const sourceIds = runtime.database.db
      .select({ id: sources.id })
      .from(sources)
      .where(eq(sources.courseId, courseId))
      .all()
      .map(s => s.id)
    runtime.database.deleteCourseIndexData(courseId)
    runtime.database.db.delete(courses).where(eq(courses.id, courseId)).run()
    return sourceIds
  })

  return new Hono()
    .get('/', c => {
      const rows = listCoursesStmt.all()
      const enriched = rows.map(row => {
        const latestNote = row.latestNoteJson !== null ? (JSON.parse(row.latestNoteJson) as LatestNoteJson) : null
        let latestPlan: {
          id: string
          title: string
          mode: 'preview' | 'review'
          completedSteps: number
          totalSteps: number
        } | null = null
        if (row.latestPlanId !== null && row.latestPlanTitle !== null && row.latestPlanMode !== null) {
          const planSteps = parseJsonArray<{ completed?: boolean }>(row.latestPlanStepsJson ?? '[]')
          let completedSteps = 0
          for (const step of planSteps) {
            if (step.completed === true) {
              completedSteps += 1
            }
          }
          latestPlan = {
            id: row.latestPlanId,
            title: row.latestPlanTitle,
            mode: row.latestPlanMode as 'preview' | 'review',
            completedSteps,
            totalSteps: planSteps.length,
          }
        }

        return {
          id: row.id,
          name: row.name,
          term: row.term,
          description: row.description,
          createdAt: row.createdAt,
          sourceCount: row.sourceCount,
          processingSourceCount: row.processingSourceCount,
          nodeCount: row.nodeCount,
          noteCount: row.noteCount,
          problemCount: row.problemCount,
          activeWeaknessCount: row.activeWeaknessCount,
          latestNote,
          latestPlan,
        }
      })

      return c.json({ courses: enriched })
    })
    .post('/', zValidator('json', createCourseSchema), c => {
      const body = c.req.valid('json')
      const course = runtime.database.db
        .insert(courses)
        .values({
          id: randomUUID(),
          name: body.name,
          term: body.term,
          description: body.description,
          createdAt: new Date().toISOString(),
        })
        .returning()
        .get()
      return c.json({ course }, 201)
    })
    .patch('/:courseId', zValidator('json', updateCourseSchema), c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId)) {
        return c.json({ error: '无效课程标识' }, 400)
      }
      const body = c.req.valid('json')
      const course = updateCourseStmt.get(body.name ?? null, body.term ?? null, body.description ?? null, courseId)
      if (!course) {
        return c.json({ error: '课程不存在' }, 404)
      }
      return c.json({ course })
    })
    .delete('/:courseId', async c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId)) {
        return c.json({ error: '无效课程标识' }, 400)
      }
      const deletedSourceIds = await runtime.jobQueue.runWithCourseDeleteFence(courseId, () => deleteCourseTx(courseId))
      if (deletedSourceIds === undefined) {
        return c.json({ error: '课程不存在' }, 404)
      }
      await removeCourseDirsAsync(runtime.database.dataDir, courseId, deletedSourceIds)
      return c.json({ ok: true })
    })
}
