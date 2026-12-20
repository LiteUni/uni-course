import type { ServerRuntime } from '../context.ts'
import type { HydratedPlanStep, StudyPlanMode } from '@uni-course/core'
import { zValidator } from '@hono/zod-validator'
import { generateStudyPlan, hasText, listStudyPlans, studyPlans } from '@uni-course/core'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { isSafeId } from '../http/security.ts'
import { courseExists, isCourseNotFoundError, isRequestAbort, parseJsonArray, studyGenerationSchema } from './shared.ts'

const maxPlanStepOrder = 32
const canonicalPositiveIntPattern = /^[1-9]\d*$/

const toggleStepSchema = z.object({
  completed: z.boolean(),
})

export function createPlanRoutes(runtime: ServerRuntime) {
  return new Hono()
    .get('/courses/:courseId/plans', c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId)) {
        return c.json({ error: '无效课程标识' }, 400)
      }
      return c.json({ plans: listStudyPlans(runtime.database, courseId) })
    })
    .post('/courses/:courseId/plans', zValidator('json', studyGenerationSchema), async c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId) || !courseExists(runtime.database, courseId)) {
        return c.json({ error: '课程不存在' }, 404)
      }
      if (c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 })
      }
      const body = c.req.valid('json')
      try {
        const plan = await generateStudyPlan({
          database: runtime.database,
          gateway: runtime.gateway,
          courseId,
          mode: body.mode,
          signal: c.req.raw.signal,
          ...(body.scopeNodeIds ? { scopeNodeIds: body.scopeNodeIds } : {}),
          ...(hasText(body.focusNote) ? { focusNote: body.focusNote } : {}),
        })
        return c.json({ plan }, 201)
      } catch (error) {
        if (isRequestAbort(c.req.raw.signal, error)) {
          return new Response(null, { status: 499 })
        }
        if (isCourseNotFoundError(error)) {
          return c.json({ error: '课程不存在' }, 404)
        }
        throw error
      }
    })
    .patch('/plans/:planId/steps/:stepOrder', zValidator('json', toggleStepSchema), c => {
      const planId = c.req.param('planId')
      const stepOrderRaw = c.req.param('stepOrder')
      if (!isSafeId(planId) || !canonicalPositiveIntPattern.test(stepOrderRaw)) {
        return c.json({ error: '无效规划或步骤序号' }, 400)
      }
      const stepOrder = Number(stepOrderRaw)
      if (!Number.isSafeInteger(stepOrder) || stepOrder > maxPlanStepOrder) {
        return c.json({ error: '无效规划或步骤序号' }, 400)
      }
      const body = c.req.valid('json')

      const row = runtime.database.db.select().from(studyPlans).where(eq(studyPlans.id, planId)).get()
      if (!row) {
        return c.json({ error: '规划不存在' }, 404)
      }
      const steps = parseJsonArray<HydratedPlanStep>(row.stepsJson)
      const targetIndex = steps.findIndex(s => s.stepOrder === stepOrder)
      if (targetIndex === -1) {
        return c.json({ error: '规划步骤不存在' }, 404)
      }
      const existingStep = steps[targetIndex]!
      if (existingStep.completed !== body.completed) {
        steps[targetIndex] = { ...existingStep, completed: body.completed }
        runtime.database.db
          .update(studyPlans)
          .set({ stepsJson: JSON.stringify(steps) })
          .where(eq(studyPlans.id, planId))
          .run()
      }

      return c.json({
        plan: {
          id: row.id,
          courseId: row.courseId,
          mode: row.mode as StudyPlanMode,
          title: row.title,
          steps,
          createdAt: row.createdAt,
        },
      })
    })
}
