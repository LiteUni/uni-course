import type { AttemptVerdict, MasteryStatus } from '../config/settings.ts'
import type { AppDatabase } from '../db/database.ts'
import type { ChatContentPart, ChatMessageInput, MagpieGateway } from '../gateway/client.ts'
import type { MathVerificationResult } from './math-sandbox.ts'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import sharp from 'sharp'
import { z } from 'zod'
import { hasText } from '../config/settings.ts'
import { parseStringArrayJson } from '../db/json.ts'
import { courseNodes, knowledgeMastery, nodeAnchors, practiceAttempts, problems, weaknessLedger } from '../db/schema.ts'
import { indexCourseRecords } from '../ingest/indexing.ts'
import { encodeImageForGateway } from '../ingest/pdf.ts'
import { verifyMathWithJsAsync } from './math-sandbox.ts'
import { resolveSafeAttemptDir, resolveSafeRelPath } from './paths.ts'

const maxAttemptImageBytes = 10 * 1024 * 1024
const maxAttemptImagePixels = 80_000_000

const gradeOutputSchema = z.object({
  verdict: z.enum(['correct', 'partial', 'wrong']),
  feedbackMarkdown: z.string().min(1),
  cleanSolutionMarkdown: z.string().default(''),
  detectedWeaknesses: z
    .array(
      z.object({
        title: z.string().min(1),
        errorPattern: z.string().min(1),
        severity: z.number().int().min(1).max(3).default(2),
        nodeId: z.string().nullable().optional(),
      }),
    )
    .default([]),
})

const generatedProblemSchema = z.object({
  problemCode: z.string().min(1),
  stemMarkdown: z.string().min(1),
  visualDescription: z.string().default(''),
  answerMarkdown: z.string().min(1),
  solutionMarkdown: z.string().min(1),
  requiresNumericVerification: z.boolean().default(true),
  verificationCode: z.string().default(''),
})

const practiceGradingSystemPrompt = [
  '你正在批改大学课程题目。',
  '要求：',
  '1. 逐项检查学生的作答：理工科重点核查符号约定、公式选用、单位换算与最终数值；语言/文科重点核查语法搭配、核心词句翻译准确度、审题立意与行文逻辑，直接指出错因或肯定正确部分（不要寒暄）。',
  '2. 若有明显错误或薄弱环节，在 detectedWeaknesses 中提炼可复用的细粒度薄弱点（如公式正负号混淆、长难句从句结构漏译、高频搭配误用等），关联到最贴近的 nodeId（没有则 null）。',
  '3. 输出 JSON: {"verdict":"correct"|"partial"|"wrong","feedbackMarkdown":string,"cleanSolutionMarkdown":string,"detectedWeaknesses":[{"title":string,"errorPattern":string,"severity":1|2|3,"nodeId":string|null}]}',
].join('\n')

const targetedProblemSystemPrompt = [
  '你正在为学生命制一道高价值的「针对性薄弱点突破训练题」，要求完全贴合本课程的学科特征、题型规范与表达习惯。',
  '严格要求：',
  '1. problemCode 使用用户消息中给出的建议编号（或带上对应章节号如 "AI-8-1"）。',
  '2. stemMarkdown 必须写明全部已知条件（理工科写清物理量、尺寸与坐标方向；语言/写作/翻译类写清情境提示、字数/句型要求或原文段落），使题目无需未绘制的草图即可独立作答。',
  '3. 若本题涉及任何公式推导、数值计算或单位换算（理工科与定量题），requiresNumericVerification 必须设为 true，且 verificationCode 必须是一段独立的纯 JavaScript 函数体，利用内置函数 assertClose(actual, expected, tolerance, label)、assert(cond, msg)、degToRad(deg)、radToDeg(rad)、record(key, val) 对你在 answerMarkdown 中给出的每一个数值答案进行完整公式计算与自洽校验（不得使用 import/require）。若本题属于语言翻译、写作、阅读辨析等纯文本非数值题，将 requiresNumericVerification 设为 false 且 verificationCode 留空字符串 ""。',
  '4. 输出严格 JSON: {"problemCode":string,"stemMarkdown":string,"visualDescription":string,"answerMarkdown":string,"solutionMarkdown":string,"requiresNumericVerification":boolean,"verificationCode":string}',
].join('\n')

function computeMasteryStatus(score: number, attemptCount: number): MasteryStatus {
  if (attemptCount === 0) {
    return 'unseen'
  }
  if (score >= 0.85) {
    return 'mastered'
  }
  if (score >= 0.55) {
    return 'learning'
  }
  return 'shaky'
}

async function saveUserAttemptImage(
  database: AppDatabase,
  courseId: string,
  dataUrl?: string,
): Promise<{ relPath: string | null; absPath?: string; safeDataUrl?: string }> {
  if (!hasText(dataUrl)) {
    return { relPath: null }
  }
  if (dataUrl.length > Math.ceil(maxAttemptImageBytes * 1.4)) {
    throw new Error('User answer image exceeds maximum allowed size')
  }
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/)
  if (!match) {
    throw new Error('Invalid user answer image format')
  }
  const decoded = Buffer.from(match[2]!, 'base64')
  if (decoded.byteLength === 0 || decoded.byteLength > maxAttemptImageBytes) {
    throw new Error('User answer image payload is empty or exceeds maximum allowed size')
  }

  const expectedSharpFormat = match[1] === 'jpg' ? 'jpeg' : match[1]!
  const meta = await sharp(decoded, { limitInputPixels: maxAttemptImagePixels }).metadata()
  if (meta.format !== expectedSharpFormat || (meta.width ?? 0) < 1 || (meta.height ?? 0) < 1) {
    throw new Error('Decoded user answer image does not match declared format')
  }

  const attemptDir = resolveSafeAttemptDir(database, courseId)
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1]!
  const filePath = path.join(attemptDir, `${randomUUID()}.${ext}`)
  await writeFile(filePath, decoded)
  return {
    relPath: path.relative(database.dataDir, filePath),
    absPath: filePath,
    safeDataUrl: dataUrl,
  }
}

function recordDetectedWeaknesses(params: {
  database: AppDatabase
  courseId: string
  detected: z.infer<typeof gradeOutputSchema>['detectedWeaknesses']
  courseNodeIds: ReadonlySet<string>
  defaultNodeId: string | null
  now: string
}): Array<typeof weaknessLedger.$inferSelect> {
  if (params.detected.length === 0) {
    return []
  }

  const targetNodeIds = new Set<string>()
  let needsNullNode = false
  const resolvedTargets = params.detected.map(w => {
    const targetNodeId = hasText(w.nodeId) && params.courseNodeIds.has(w.nodeId) ? w.nodeId : params.defaultNodeId
    if (targetNodeId === null) {
      needsNullNode = true
    } else {
      targetNodeIds.add(targetNodeId)
    }
    return { item: w, targetNodeId }
  })

  const openRows: Array<typeof weaknessLedger.$inferSelect> = []
  if (targetNodeIds.size > 0) {
    openRows.push(
      ...params.database.db
        .select()
        .from(weaknessLedger)
        .where(
          and(
            eq(weaknessLedger.courseId, params.courseId),
            isNull(weaknessLedger.resolvedAt),
            inArray(weaknessLedger.nodeId, [...targetNodeIds]),
          ),
        )
        .all(),
    )
  }
  if (needsNullNode) {
    openRows.push(
      ...params.database.db
        .select()
        .from(weaknessLedger)
        .where(
          and(
            eq(weaknessLedger.courseId, params.courseId),
            isNull(weaknessLedger.resolvedAt),
            isNull(weaknessLedger.nodeId),
          ),
        )
        .all(),
    )
  }

  const openByNodeId = new Map<string | null, Array<typeof weaknessLedger.$inferSelect>>()
  for (const row of openRows) {
    const bucket = openByNodeId.get(row.nodeId)
    if (bucket) {
      bucket.push(row)
    } else {
      openByNodeId.set(row.nodeId, [row])
    }
  }

  const dirtyUpdates = new Map<string, typeof weaknessLedger.$inferSelect>()
  const toInsert = new Map<string, typeof weaknessLedger.$inferSelect>()
  const recorded: Array<typeof weaknessLedger.$inferSelect> = []

  for (const { item: w, targetNodeId } of resolvedTargets) {
    let bucket = openByNodeId.get(targetNodeId)
    if (!bucket) {
      bucket = []
      openByNodeId.set(targetNodeId, bucket)
    }
    const duplicate = bucket.find(
      row => row.title === w.title || row.title.includes(w.title) || w.title.includes(row.title),
    )

    if (duplicate) {
      duplicate.errorPattern = w.errorPattern
      duplicate.severity = Math.max(duplicate.severity, w.severity)
      duplicate.attemptCount += 1
      duplicate.updatedAt = params.now
      if (!toInsert.has(duplicate.id)) {
        dirtyUpdates.set(duplicate.id, duplicate)
      }
      recorded.push({ ...duplicate })
    } else {
      const insertedRow: typeof weaknessLedger.$inferSelect = {
        id: randomUUID(),
        courseId: params.courseId,
        nodeId: targetNodeId,
        title: w.title,
        errorPattern: w.errorPattern,
        severity: w.severity,
        attemptCount: 1,
        resolvedAt: null,
        updatedAt: params.now,
      }
      bucket.push(insertedRow)
      toInsert.set(insertedRow.id, insertedRow)
      recorded.push({ ...insertedRow })
    }
  }

  if (toInsert.size > 0) {
    params.database.db
      .insert(weaknessLedger)
      .values([...toInsert.values()])
      .run()
  }
  for (const row of dirtyUpdates.values()) {
    params.database.db
      .update(weaknessLedger)
      .set({
        errorPattern: row.errorPattern,
        severity: row.severity,
        attemptCount: row.attemptCount,
        updatedAt: row.updatedAt,
      })
      .where(eq(weaknessLedger.id, row.id))
      .run()
  }

  return recorded
}

function updateKnowledgeMastery(
  database: AppDatabase,
  courseId: string,
  linkedNodeIds: readonly string[],
  verdict: AttemptVerdict,
  now: string,
): void {
  const uniqueNodeIds = [...new Set(linkedNodeIds)]
  if (uniqueNodeIds.length === 0) {
    return
  }

  const existingRows = database.db
    .select()
    .from(knowledgeMastery)
    .where(and(eq(knowledgeMastery.courseId, courseId), inArray(knowledgeMastery.nodeId, uniqueNodeIds)))
    .all()
  const existingByNode = new Map(existingRows.map(r => [r.nodeId, r]))

  const verdictScore = verdict === 'correct' ? 1 : verdict === 'partial' ? 0.5 : 0
  const upserts: Array<typeof knowledgeMastery.$inferInsert> = []

  for (const nodeId of uniqueNodeIds) {
    const existing = existingByNode.get(nodeId)
    if (existing) {
      const nextCount = existing.attemptCount + 1
      const nextScore = (existing.accuracyScore * existing.attemptCount + verdictScore) / nextCount
      upserts.push({
        id: existing.id,
        courseId,
        nodeId,
        attemptCount: nextCount,
        accuracyScore: nextScore,
        status: computeMasteryStatus(nextScore, nextCount),
        updatedAt: now,
      })
    } else {
      upserts.push({
        id: randomUUID(),
        courseId,
        nodeId,
        attemptCount: 1,
        accuracyScore: verdictScore,
        status: computeMasteryStatus(verdictScore, 1),
        updatedAt: now,
      })
    }
  }

  database.db
    .insert(knowledgeMastery)
    .values(upserts)
    .onConflictDoUpdate({
      target: knowledgeMastery.id,
      set: {
        attemptCount: sql`excluded.attempt_count`,
        accuracyScore: sql`excluded.accuracy_score`,
        status: sql`excluded.status`,
        updatedAt: sql`excluded.updated_at`,
      },
    })
    .run()
}

export async function gradePracticeAttempt(params: {
  database: AppDatabase
  gateway: MagpieGateway
  courseId: string
  problemId: string
  userAnswerText: string
  userAnswerImageDataUrl?: string
  signal?: AbortSignal
}): Promise<{
  attemptId: string
  verdict: AttemptVerdict
  feedbackMarkdown: string
  detectedWeaknesses: Array<typeof weaknessLedger.$inferSelect>
}> {
  params.signal?.throwIfAborted()

  const { database, gateway, courseId, problemId, userAnswerText } = params
  const prob = database.db.select().from(problems).where(eq(problems.id, problemId)).get()
  if (!prob || prob.courseId !== courseId) {
    throw new Error(`Problem not found in course: ${problemId}`)
  }

  const rawLinkedNodeIds = parseStringArrayJson(prob.nodeIdsJson)
  const linkedNodeRows =
    rawLinkedNodeIds.length > 0
      ? database.db
          .select({ id: courseNodes.id, title: courseNodes.title })
          .from(courseNodes)
          .where(and(eq(courseNodes.courseId, courseId), inArray(courseNodes.id, rawLinkedNodeIds)))
          .all()
      : []
  const nodeMap = new Map(linkedNodeRows.map(n => [n.id, n]))
  const linkedNodeIds = rawLinkedNodeIds.filter(id => nodeMap.has(id))
  const linkedNodes = linkedNodeIds.map(id => nodeMap.get(id)!)

  const savedImage = await saveUserAttemptImage(database, courseId, params.userAnswerImageDataUrl)

  let committed = false
  try {
    params.signal?.throwIfAborted()

    const contentParts: ChatContentPart[] = [
      {
        type: 'text',
        text: [
          `题目：《习题 ${prob.problemCode}》`,
          `题干：${prob.stemMarkdown}`,
          prob.visualDescription ? `图解说明：${prob.visualDescription}` : '',
          prob.answerMarkdown ? `已知参考答案：${prob.answerMarkdown}` : '',
          prob.solutionMarkdown ? `已知解析：${prob.solutionMarkdown}` : '',
          linkedNodes.length > 0 ? `关联章节节点：${linkedNodes.map(n => `${n.id} (${n.title})`).join('; ')}` : '',
          `学生提交解答文本：${userAnswerText || '（见附带手写解题截图）'}`,
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ]

    const cropAbs = resolveSafeRelPath(database.dataDir, prob.cropImageRelPath)
    if (cropAbs !== undefined) {
      contentParts.push({ type: 'text', text: '[原题题目与图示]' })
      contentParts.push({
        type: 'image_url',
        image_url: { url: await encodeImageForGateway(cropAbs, 1280) },
      })
    }

    if (savedImage.safeDataUrl !== undefined) {
      contentParts.push({ type: 'text', text: '[学生手写解答截图]' })
      contentParts.push({ type: 'image_url', image_url: { url: savedImage.safeDataUrl } })
    }

    params.signal?.throwIfAborted()

    const { data } = await gateway.chatCompletionJson(
      {
        role: 'reasoning',
        messages: [
          { role: 'system', content: practiceGradingSystemPrompt },
          { role: 'user', content: contentParts },
        ],
        cacheKey: `unicourse:practice:${courseId}`,
        timeoutMs: 120_000,
      },
      gradeOutputSchema,
    )

    params.signal?.throwIfAborted()

    const extraNodeIds = data.detectedWeaknesses
      .map(w => w.nodeId)
      .filter((id): id is string => hasText(id) && !nodeMap.has(id))
    if (extraNodeIds.length > 0) {
      const extraRows = database.db
        .select({ id: courseNodes.id, title: courseNodes.title })
        .from(courseNodes)
        .where(and(eq(courseNodes.courseId, courseId), inArray(courseNodes.id, [...new Set(extraNodeIds)])))
        .all()
      for (const row of extraRows) {
        nodeMap.set(row.id, row)
      }
    }

    const now = new Date().toISOString()
    const attemptId = randomUUID()
    const courseNodeIds = new Set(nodeMap.keys())

    const detectedWeaknessRows = database.sqlite.transaction(() => {
      if (!prob.solutionMarkdown && data.cleanSolutionMarkdown) {
        database.db
          .update(problems)
          .set({ solutionMarkdown: data.cleanSolutionMarkdown })
          .where(eq(problems.id, prob.id))
          .run()
      }

      const weaknesses = recordDetectedWeaknesses({
        database,
        courseId,
        detected: data.detectedWeaknesses,
        courseNodeIds,
        defaultNodeId: linkedNodeIds[0] ?? null,
        now,
      })
      updateKnowledgeMastery(database, courseId, linkedNodeIds, data.verdict, now)

      database.db
        .insert(practiceAttempts)
        .values({
          id: attemptId,
          courseId,
          problemId: prob.id,
          userAnswerText,
          userAnswerImageRelPath: savedImage.relPath,
          verdict: data.verdict,
          feedbackMarkdown: data.feedbackMarkdown,
          detectedWeaknessIdsJson: JSON.stringify(weaknesses.map(w => w.id)),
          createdAt: now,
        })
        .run()

      return weaknesses
    })()

    committed = true
    return {
      attemptId,
      verdict: data.verdict,
      feedbackMarkdown: data.feedbackMarkdown,
      detectedWeaknesses: detectedWeaknessRows,
    }
  } finally {
    if (!committed && savedImage.absPath !== undefined) {
      await unlink(savedImage.absPath).catch(() => {})
    }
  }
}

async function verifyProblemIfNumeric(
  item: z.infer<typeof generatedProblemSchema>,
  signal?: AbortSignal,
): Promise<MathVerificationResult> {
  return item.requiresNumericVerification || hasText(item.verificationCode.trim())
    ? verifyMathWithJsAsync(item.verificationCode, signal ? { signal } : undefined)
    : { passed: true, computed: {} }
}

export async function generateTargetedProblem(params: {
  database: AppDatabase
  gateway: MagpieGateway
  courseId: string
  weaknessId?: string
  nodeId?: string
  focusPrompt?: string
  signal?: AbortSignal
}): Promise<{
  problem: typeof problems.$inferSelect
  verificationComputed: Record<string, unknown>
}> {
  params.signal?.throwIfAborted()

  const { database, gateway, courseId } = params
  const weakness = hasText(params.weaknessId)
    ? database.db
        .select()
        .from(weaknessLedger)
        .where(and(eq(weaknessLedger.id, params.weaknessId), eq(weaknessLedger.courseId, courseId)))
        .get()
    : undefined

  if (hasText(params.weaknessId) && !weakness) {
    throw new Error(`Weakness not found in course: ${params.weaknessId}`)
  }

  const targetNodeId = params.nodeId ?? weakness?.nodeId ?? null
  const targetNode = hasText(targetNodeId)
    ? database.db
        .select()
        .from(courseNodes)
        .where(and(eq(courseNodes.id, targetNodeId), eq(courseNodes.courseId, courseId)))
        .get()
    : undefined

  if (hasText(params.nodeId) && !targetNode) {
    throw new Error(`Course node not found in course: ${params.nodeId}`)
  }

  const aiCountRow = database.db
    .select({ count: sql<number>`count(*)` })
    .from(problems)
    .where(and(eq(problems.courseId, courseId), eq(problems.origin, 'ai_generated')))
    .get()
  const aiCount = Number(aiCountRow?.count ?? 0)

  let selectedSampleIds: string[]
  if (targetNode) {
    const corpusMeta = database.db
      .select({ id: problems.id, nodeIdsJson: problems.nodeIdsJson })
      .from(problems)
      .where(and(eq(problems.courseId, courseId), eq(problems.origin, 'corpus')))
      .all()
    selectedSampleIds = []
    for (const row of corpusMeta) {
      if (parseStringArrayJson(row.nodeIdsJson).includes(targetNode.id)) {
        selectedSampleIds.push(row.id)
        if (selectedSampleIds.length >= 2) {
          break
        }
      }
    }
  } else {
    selectedSampleIds = database.db
      .select({ id: problems.id })
      .from(problems)
      .where(and(eq(problems.courseId, courseId), eq(problems.origin, 'corpus')))
      .limit(2)
      .all()
      .map(r => r.id)
  }

  const sampleRows =
    selectedSampleIds.length > 0
      ? database.db
          .select({
            id: problems.id,
            problemCode: problems.problemCode,
            stemMarkdown: problems.stemMarkdown,
            visualDescription: problems.visualDescription,
            answerMarkdown: problems.answerMarkdown,
          })
          .from(problems)
          .where(and(eq(problems.courseId, courseId), inArray(problems.id, selectedSampleIds)))
          .all()
      : []
  const sampleById = new Map(sampleRows.map(s => [s.id, s]))
  const anchorSamples = selectedSampleIds
    .map(id => sampleById.get(id))
    .filter((s): s is NonNullable<typeof s> => s !== undefined)

  const suggestedCode = `AI-${aiCount + 1}`

  const promptParts: ChatContentPart[] = [
    {
      type: 'text',
      text: [
        weakness ? `目标薄弱点：${weakness.title}\n错误模式细节：${weakness.errorPattern}` : '',
        targetNode
          ? `所属课程节点：${targetNode.title}\n核心公式/模板：${targetNode.keyFormulasJson}\n内容摘要：${targetNode.summary}`
          : '',
        hasText(params.focusPrompt) ? `额外侧重指令：${params.focusPrompt}` : '',
        anchorSamples.length > 0
          ? `本课程真题风格参考：\n${anchorSamples
              .map(
                s =>
                  `- 习题 ${s.problemCode}: ${s.stemMarkdown}\n  图解: ${s.visualDescription}\n  答案: ${s.answerMarkdown}`,
              )
              .join('\n')}`
          : '',
        `建议 problemCode："${suggestedCode}"（或带上对应章节号如 "AI-8-${aiCount + 1}"）。`,
      ]
        .filter(Boolean)
        .join('\n'),
    },
  ]

  const cacheKey = `unicourse:practice:${courseId}`
  const generationMessages: ChatMessageInput[] = [
    { role: 'system', content: targetedProblemSystemPrompt },
    { role: 'user', content: promptParts },
  ]

  let candidate = await gateway.chatCompletionJson(
    {
      role: 'reasoning',
      messages: [...generationMessages],
      cacheKey,
      timeoutMs: 120_000,
    },
    generatedProblemSchema,
  )

  params.signal?.throwIfAborted()
  let verification = await verifyProblemIfNumeric(candidate.data, params.signal)
  for (let retry = 0; retry < 2 && !verification.passed; retry += 1) {
    params.signal?.throwIfAborted()
    generationMessages.push(
      { role: 'assistant', content: JSON.stringify(candidate.data) },
      {
        role: 'user',
        content: `你的 verificationCode 在 JS 数值沙箱验算中失败：${verification.error}。请核查物理公式、单位换算和 answerMarkdown 数值精度，修正后重新输出完整 JSON。`,
      },
    )
    candidate = await gateway.chatCompletionJson(
      {
        role: 'reasoning',
        messages: [...generationMessages],
        cacheKey,
        timeoutMs: 120_000,
      },
      generatedProblemSchema,
    )
    verification = await verifyProblemIfNumeric(candidate.data, params.signal)
  }

  if (!verification.passed) {
    throw new Error(`AI generated problem failed math verification after retries: ${verification.error}`)
  }

  const problemId = randomUUID()
  const nodeIds = targetNode ? [targetNode.id] : []
  const now = new Date().toISOString()

  const inserted = database.sqlite.transaction(() => {
    database.db
      .insert(problems)
      .values({
        id: problemId,
        courseId,
        sourceId: null,
        nodeIdsJson: JSON.stringify(nodeIds),
        origin: 'ai_generated',
        problemCode: candidate.data.problemCode,
        stemMarkdown: candidate.data.stemMarkdown,
        visualDescription: candidate.data.visualDescription,
        cropImageRelPath: null,
        pageNumber: null,
        bboxJson: null,
        answerMarkdown: candidate.data.answerMarkdown,
        solutionMarkdown: candidate.data.solutionMarkdown,
        verificationCode: candidate.data.verificationCode,
        targetWeaknessId: weakness?.id ?? null,
        createdAt: now,
      })
      .run()

    if (targetNode && hasText(targetNode.sourceId)) {
      database.db
        .insert(nodeAnchors)
        .values({
          id: randomUUID(),
          courseId,
          nodeId: targetNode.id,
          sourceId: targetNode.sourceId,
          unitType: 'problem',
          unitId: problemId,
          relation: 'exercise',
        })
        .run()
    }

    return database.db.select().from(problems).where(eq(problems.id, problemId)).get()!
  })()

  await indexCourseRecords(database, gateway, [
    {
      courseId,
      unitId: problemId,
      unitType: 'problem',
      codeHints: [candidate.data.problemCode],
      textContent: `AI突破题 ${candidate.data.problemCode}\n${candidate.data.stemMarkdown}\n${candidate.data.answerMarkdown}`,
      visualContent: candidate.data.visualDescription,
    },
  ])

  return { problem: inserted, verificationComputed: verification.computed }
}
