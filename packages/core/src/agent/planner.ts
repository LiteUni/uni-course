import type { StudyPlanMode } from '../config/settings.ts'
import type { AppDatabase } from '../db/database.ts'
import type { MagpieGateway } from '../gateway/client.ts'
import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm'
import { z } from 'zod'
import { hasText } from '../config/settings.ts'
import { parseJsonArray, parseStringArrayJson } from '../db/json.ts'
import { courseNodes, courses, evidenceUnits, problems, sources, studyPlans, weaknessLedger } from '../db/schema.ts'
import { collectSubtreeNodeIds, compareProblemsNaturally, orderCourseTreeNodes } from '../ingest/node-linker.ts'

const planGenerationSchema = z.object({
  title: z.string().min(1),
  steps: z.array(
    z.object({
      stepOrder: z.number().int().min(1),
      title: z.string().min(1),
      nodeId: z.string().nullable().optional(),
      objective: z.string().min(1),
      keyFormulas: z.array(z.string()).default([]),
      mustReadPages: z
        .array(
          z.object({
            sourceId: z.string(),
            pageStart: z.number().int().min(1),
            pageEnd: z.number().int().min(1),
          }),
        )
        .default([]),
      mediaClips: z
        .array(
          z.object({
            sourceId: z.string(),
            startSec: z.number().min(0),
            endSec: z.number().min(0),
            note: z.string().default(''),
          }),
        )
        .default([]),
      recommendedProblemIds: z.array(z.string()).default([]),
      selfCheckPrompt: z.string().default(''),
    }),
  ),
})

function createStudyPlanSystemPrompt(modeInstruction: string): string {
  return [
    '请基于用户消息中的课程 PageIndex 目录树、题目分布、音视频片段与薄弱点账本生成一份高度凝练、可直接执行的 JSON 学习规划。',
    modeInstruction,
    '严禁写空洞口号。只允许引用用户消息 JSON 中真实存在的 sourceId、nodeId、problemId 与合法页码/时间范围。',
    '输出 JSON 格式: {"title":string,"steps":[{"stepOrder":number,"title":string,"nodeId":string|null,"objective":string,"keyFormulas":string[],"mustReadPages":[{"sourceId":string,"pageStart":number,"pageEnd":number}],"mediaClips":[{"sourceId":string,"startSec":number,"endSec":number,"note":string}],"recommendedProblemIds":string[],"selfCheckPrompt":string}]}',
  ].join('\n')
}

const studyPlanSystemPrompts: Record<StudyPlanMode, string> = {
  preview: createStudyPlanSystemPrompt(
    '目标为「预习规划」：按前置依赖先后排序，指出必须先复习的前置概念/公式、每步需精读的资料页码范围、应看懂的核心思路与1-2道入门自测题。',
  ),
  review: createStudyPlanSystemPrompt(
    '目标为「考前复习规划」：结合薄弱点账本与高频考点优先排布突破顺序，明确每个考点的易错边界与必刷检验题，直奔得分关键。',
  ),
}

export interface HydratedPlanStep {
  stepOrder: number
  title: string
  nodeId: string | null
  objective: string
  keyFormulas: string[]
  mustReadPages: Array<{
    sourceId: string
    sourceTitle: string
    pageStart: number
    pageEnd: number
  }>
  mediaClips: Array<{
    sourceId: string
    sourceTitle: string
    startSec: number
    endSec: number
    note: string
  }>
  recommendedProblemIds: string[]
  selfCheckPrompt: string
  completed: boolean
}

export interface StudyPlanRecord {
  id: string
  courseId: string
  mode: StudyPlanMode
  title: string
  steps: HydratedPlanStep[]
  createdAt: string
}

function collectChildFormulasForTargets(
  allNodes: ReadonlyArray<typeof courseNodes.$inferSelect>,
  neededParentIds: ReadonlySet<string>,
): Map<string, string[]> {
  const childFormulasByParent = new Map<string, string[]>()
  if (neededParentIds.size === 0) {
    return childFormulasByParent
  }

  for (const node of allNodes) {
    if (!hasText(node.parentId) || !neededParentIds.has(node.parentId)) {
      continue
    }
    const existing = childFormulasByParent.get(node.parentId)
    if (existing && existing.length >= 4) {
      continue
    }
    const formulas = parseStringArrayJson(node.keyFormulasJson)
    if (formulas.length === 0) {
      continue
    }
    const bucket = existing ?? []
    for (const formula of formulas) {
      if (bucket.length < 4 && !bucket.includes(formula)) {
        bucket.push(formula)
      }
    }
    childFormulasByParent.set(node.parentId, bucket)
  }
  return childFormulasByParent
}

function sanitizePlanSteps(
  steps: z.infer<typeof planGenerationSchema>['steps'],
  nodeIdSet: ReadonlySet<string>,
  sourceMap: ReadonlyMap<string, typeof sources.$inferSelect>,
  problemIdSet: ReadonlySet<string>,
): HydratedPlanStep[] {
  return steps.slice(0, 32).map((step, index) => {
    const mustReadPages = step.mustReadPages
      .slice(0, 12)
      .map(p => {
        const src = sourceMap.get(p.sourceId)
        if (!src || src.pageCount < 1) {
          return undefined
        }
        const pageStart = Math.max(1, Math.min(src.pageCount, p.pageStart))
        const pageEnd = Math.max(pageStart, Math.min(src.pageCount, p.pageEnd))
        return {
          sourceId: src.id,
          sourceTitle: src.title,
          pageStart,
          pageEnd,
        }
      })
      .filter((x): x is NonNullable<typeof x> => x !== undefined)

    const mediaClips = step.mediaClips
      .slice(0, 12)
      .map(c => {
        const src = sourceMap.get(c.sourceId)
        if (!src || !Number.isFinite(c.startSec) || !Number.isFinite(c.endSec)) {
          return undefined
        }
        const hasKnownDuration = src.durationSec > 0
        const startSec = hasKnownDuration ? Math.min(src.durationSec, Math.max(0, c.startSec)) : Math.max(0, c.startSec)
        const maxDur = hasKnownDuration ? src.durationSec : c.endSec
        const endSec = Math.min(maxDur, Math.max(startSec + 1, c.endSec))
        if (endSec <= startSec) {
          return undefined
        }
        return {
          sourceId: src.id,
          sourceTitle: src.title,
          startSec,
          endSec,
          note: c.note,
        }
      })
      .filter((x): x is NonNullable<typeof x> => x !== undefined)

    return {
      stepOrder: index + 1,
      title: step.title,
      nodeId: hasText(step.nodeId) && nodeIdSet.has(step.nodeId) ? step.nodeId : null,
      objective: step.objective,
      keyFormulas: step.keyFormulas.slice(0, 16),
      mustReadPages,
      mediaClips,
      recommendedProblemIds: step.recommendedProblemIds.filter(id => problemIdSet.has(id)).slice(0, 16),
      selfCheckPrompt: step.selfCheckPrompt,
      completed: false,
    }
  })
}

function parsePlanRow(row: typeof studyPlans.$inferSelect, stepsOverride?: HydratedPlanStep[]): StudyPlanRecord {
  return {
    id: row.id,
    courseId: row.courseId,
    mode: row.mode as StudyPlanMode,
    title: row.title,
    steps: stepsOverride ?? parseJsonArray<HydratedPlanStep>(row.stepsJson),
    createdAt: row.createdAt,
  }
}

export async function generateStudyPlan(params: {
  database: AppDatabase
  gateway: MagpieGateway
  courseId: string
  mode: StudyPlanMode
  scopeNodeIds?: string[]
  focusNote?: string
  signal?: AbortSignal
}): Promise<StudyPlanRecord> {
  params.signal?.throwIfAborted()

  const { database, gateway, courseId, mode } = params
  const course = database.db
    .select({ id: courses.id, name: courses.name, term: courses.term })
    .from(courses)
    .where(eq(courses.id, courseId))
    .get()
  if (!course) {
    throw new Error(`Course not found: ${courseId}`)
  }

  const courseSources = database.db.select().from(sources).where(eq(sources.courseId, courseId)).all()
  const sourceMap = new Map(courseSources.map(s => [s.id, s]))
  const sourceTitleById = new Map(courseSources.map(s => [s.id, s.title]))

  const rawNodes = database.db.select().from(courseNodes).where(eq(courseNodes.courseId, courseId)).all()
  const allNodes = orderCourseTreeNodes(rawNodes, courseSources)

  const activeWeaknesses = database.db
    .select({
      id: weaknessLedger.id,
      nodeId: weaknessLedger.nodeId,
      title: weaknessLedger.title,
      errorPattern: weaknessLedger.errorPattern,
      severity: weaknessLedger.severity,
    })
    .from(weaknessLedger)
    .where(
      and(
        eq(weaknessLedger.courseId, courseId),
        or(isNull(weaknessLedger.resolvedAt), eq(weaknessLedger.resolvedAt, '')),
      ),
    )
    .all()

  const weaknessNodeIds = new Set(activeWeaknesses.map(w => w.nodeId).filter((id): id is string => hasText(id)))
  const scopeSet =
    params.scopeNodeIds && params.scopeNodeIds.length > 0
      ? collectSubtreeNodeIds(allNodes, params.scopeNodeIds)
      : undefined

  const targetNodes = scopeSet
    ? allNodes.filter(n => scopeSet.has(n.id))
    : allNodes.length > 90
      ? allNodes.filter(n => n.level <= 2 || weaknessNodeIds.has(n.id))
      : allNodes

  const directFormulasByNodeId = new Map<string, string[]>()
  const missingFormulaParentIds = new Set<string>()
  for (const n of targetNodes) {
    const directFormulas = parseStringArrayJson(n.keyFormulasJson)
    directFormulasByNodeId.set(n.id, directFormulas)
    if (directFormulas.length === 0) {
      missingFormulaParentIds.add(n.id)
    }
  }
  const childFormulasByParent = collectChildFormulasForTargets(allNodes, missingFormulaParentIds)

  const problemMeta = database.db
    .select({
      id: problems.id,
      problemCode: problems.problemCode,
      origin: problems.origin,
      sourceId: problems.sourceId,
      createdAt: problems.createdAt,
    })
    .from(problems)
    .where(eq(problems.courseId, courseId))
    .all()
  const problemIdSet = new Set(problemMeta.map(p => p.id))

  const topProblemMeta = [...problemMeta].sort((a, b) => compareProblemsNaturally(a, b, sourceTitleById)).slice(0, 80)
  const topProblemIds = topProblemMeta.map(p => p.id)
  const topProblemBodies =
    topProblemIds.length > 0
      ? database.db
          .select({
            id: problems.id,
            nodeIdsJson: problems.nodeIdsJson,
            stemMarkdown: problems.stemMarkdown,
          })
          .from(problems)
          .where(and(eq(problems.courseId, courseId), inArray(problems.id, topProblemIds)))
          .all()
      : []
  const problemBodyById = new Map(topProblemBodies.map(b => [b.id, b]))

  const mediaSegments = database.db
    .select({
      sourceId: evidenceUnits.sourceId,
      nodeId: evidenceUnits.nodeId,
      title: evidenceUnits.title,
      timeStartSec: evidenceUnits.timeStartSec,
      timeEndSec: evidenceUnits.timeEndSec,
      markdownText: evidenceUnits.markdownText,
    })
    .from(evidenceUnits)
    .where(and(eq(evidenceUnits.courseId, courseId), eq(evidenceUnits.kind, 'media_segment')))
    .limit(24)
    .all()

  const contextPayload = {
    course: { name: course.name, term: course.term },
    mode,
    focusNote: params.focusNote ?? '',
    nodes: targetNodes.map(n => {
      const directFormulas = directFormulasByNodeId.get(n.id) ?? []
      return {
        nodeId: n.id,
        parentId: n.parentId,
        sourceId: n.sourceId,
        level: n.level,
        kind: n.kind,
        title: n.title,
        summary: n.summary,
        keyFormulas: directFormulas.length > 0 ? directFormulas : (childFormulasByParent.get(n.id) ?? []),
        prerequisites: parseStringArrayJson(n.prerequisitesJson),
        pageStart: n.pageStart,
        pageEnd: n.pageEnd,
      }
    }),
    sources: courseSources.map(s => ({
      sourceId: s.id,
      kind: s.kind,
      title: s.title,
      pageCount: s.pageCount,
      durationSec: s.durationSec,
    })),
    problems: topProblemMeta.map(p => {
      const body = problemBodyById.get(p.id)
      return {
        problemId: p.id,
        problemCode: p.problemCode,
        origin: p.origin,
        nodeIds: body ? parseStringArrayJson(body.nodeIdsJson) : [],
        stemPreview: (body?.stemMarkdown ?? '').slice(0, 140),
      }
    }),
    mediaSegments: mediaSegments.map(m => ({
      sourceId: m.sourceId,
      nodeId: m.nodeId,
      title: m.title,
      startSec: m.timeStartSec,
      endSec: m.timeEndSec,
      summary: m.markdownText.slice(0, 140),
    })),
    activeWeaknesses: activeWeaknesses.map(w => ({
      weaknessId: w.id,
      nodeId: w.nodeId,
      title: w.title,
      errorPattern: w.errorPattern,
      severity: w.severity,
    })),
  }

  params.signal?.throwIfAborted()

  const { data } = await gateway.chatCompletionJson(
    {
      role: 'reasoning',
      messages: [
        { role: 'system', content: studyPlanSystemPrompts[mode] },
        { role: 'user', content: JSON.stringify(contextPayload) },
      ],
      cacheKey: `unicourse:planner:${courseId}:${mode}`,
      timeoutMs: 120_000,
    },
    planGenerationSchema,
  )

  params.signal?.throwIfAborted()

  const nodeIdSet = new Set(allNodes.map(n => n.id))
  const validatedSteps = sanitizePlanSteps(data.steps, nodeIdSet, sourceMap, problemIdSet)

  const planId = randomUUID()
  const createdAt = new Date().toISOString()

  database.sqlite.transaction(() => {
    const courseStillExists = database.db.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId)).get()
    if (!courseStillExists) {
      throw new Error(`Course not found: ${courseId}`)
    }
    database.db
      .insert(studyPlans)
      .values({
        id: planId,
        courseId,
        mode,
        title: data.title,
        stepsJson: JSON.stringify(validatedSteps),
        createdAt,
      })
      .run()
  })()

  return {
    id: planId,
    courseId,
    mode,
    title: data.title,
    steps: validatedSteps,
    createdAt,
  }
}

export function listStudyPlans(database: AppDatabase, courseId: string): StudyPlanRecord[] {
  const rows = database.db
    .select()
    .from(studyPlans)
    .where(eq(studyPlans.courseId, courseId))
    .orderBy(desc(studyPlans.createdAt))
    .all()

  return rows.map(row => parsePlanRow(row))
}

export function toggleStudyPlanStep(
  database: AppDatabase,
  planId: string,
  stepOrder: number,
  completed: boolean,
): StudyPlanRecord | undefined {
  const row = database.db.select().from(studyPlans).where(eq(studyPlans.id, planId)).get()
  if (!row) {
    return undefined
  }
  const steps = parseJsonArray<HydratedPlanStep>(row.stepsJson).map(s =>
    s.stepOrder === stepOrder ? { ...s, completed } : s,
  )
  database.db
    .update(studyPlans)
    .set({ stepsJson: JSON.stringify(steps) })
    .where(eq(studyPlans.id, planId))
    .run()

  return parsePlanRow(row, steps)
}
