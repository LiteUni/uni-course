import type { StudyPlanMode } from '../config/settings.ts'
import type { AppDatabase } from '../db/database.ts'
import type { ChatContentPart, MagpieGateway } from '../gateway/client.ts'
import type { CornellModule, CornellRow, StudyNoteRecord, StudyNoteSummary } from './types.ts'
import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { createTargetedCitationValidator } from '../agent/citations.ts'
import { resolveSafeRenderedPagePath } from '../agent/paths.ts'
import { hasText } from '../config/settings.ts'
import { parseJsonArray, parseStringArrayJson } from '../db/json.ts'
import { courseNodes, courses, evidenceUnits, problems, sources, studyNotes, weaknessLedger } from '../db/schema.ts'
import { collectSubtreeNodeIds, compareProblemsNaturally, orderCourseTreeNodes } from '../ingest/node-linker.ts'
import { encodeImageForGateway } from '../ingest/pdf.ts'
import { segmentForFts } from '../retrieval/tokenizer.ts'
import { noteAnnotationPromptGuide } from './annotations.ts'
import { studyNoteGenerationSchema } from './types.ts'

const sqlInChunkSize = 400
const maxNotePromptChars = 180_000
const noteContextPriorityKeys = ['nodes', 'activeWeaknesses', 'problems', 'evidencePages', 'mediaSegments'] as const

const studyNoteSystemPrompt = [
  '请把用户消息中的课程多模态资料（教材/课件页、课堂音视频片段、笔记、习题与薄弱点账本）整理成一份高密度、可直接用于预习与考前复习的「康奈尔双栏自学讲义」。',
  '根据用户 JSON 中的 `mode` 字段执行对应模式规范：',
  '当 `mode` 为 `"preview"`（「预习讲义」模式）时：',
  '1. 以问题驱动搭建认知骨架，先点出与前置章节的衔接概念/公式与引入动机，再逐步展开定义、规则/定理成立条件与核心思路。',
  '2. 模块末尾附 1 个 `self_test`（入门自测）模块（3–5 题，含概念辨析与基础应用），每道题提供精炼 `answerMarkdown` 方便自检。',
  '当 `mode` 为 `"review"`（「复习讲义」模式）时：',
  '1. 高密度浓缩全章考点，把 `activeWeaknesses` 错题薄弱点直接转化为 `:::pitfall` 易错警示与 `[[ring:...]]` 概念辨析。',
  '2. 结合课堂或笔记要点（标 `[[wave:...]]`）与例题/范例模块（`kind: "examples"`，保留完整题干条件、关键步骤/句型与精确答案/译文）。',
  '3. 末尾必须提供 1 个 `self_test`（综合自测）模块（4–6 题，覆盖概念判断、推导或读写译应用），每行均附完整 `answerMarkdown`。',
  '',
  '康奈尔双栏结构规范：',
  '- 将知识拆分为 4–16 个连续编号模块（`number` 为 `"01"`, `"02"`, ...，按课程资料体量自适应：单节预习 4–7 个，多讲综合复习 8–16 个），`title` 简明有力，`subtitle` 标注所属章节、专题或讲次（如 `12/04 · 化学平衡`、`第 8 章 · 应力状态` 或 `写作模板 · 现象解释`）。',
  '- 每个 `row` 对应一个可遮挡自测的最小知识单元：`cueTitle`（2–6 字锚点词）+ `cueQuestion`（直击本质的提问，使用中文全角问号 `？`）+ `noteMarkdown`（右栏精炼笔记）。',
  '- 理工科公式使用标准 LaTeX（`$...$` 或 `$$...$$`，标准态上标统一用 `^{\\ominus}` 如 `\\Delta_{\\mathrm{r}} G_{\\mathrm{m}}^{\\ominus}`、`K^{\\ominus}`、`p^{\\ominus}`），语言类保留核心句型模板、搭配与地道例句；中文语境下全角标点规范，不要写任何开场白、废话或空洞口号；严格保留精确前提条件、公式、数值及例题与自测题完整求解过程，严禁编造未出现的实验数据。',
  noteAnnotationPromptGuide,
  '只允许引用用户消息 JSON 中真实存在的 `sourceId`、`pageNumber`、`problemId` 与时间范围，格式为 `[[cite:page:<sourceId>:<pageNumber>]]`、`[[cite:media:<sourceId>:<startSec>-<endSec>]]`、`[[cite:problem:<problemId>]]`，直接附于对应句末（不要加"详见"等过渡词），严禁编造。',
  '',
  '严格输出如下 JSON（不要包含 JSON 之外的任何说明文字）：',
  '{"title":string,"subtitle":string,"modules":[{"number":string,"title":string,"subtitle":string,"kind":"concept"|"examples"|"self_test","nodeId":string|null,"rows":[{"cueTitle":string,"cueQuestion":string,"noteMarkdown":string,"answerMarkdown":string}]}]}',
].join('\n')

interface NoteContextPayload {
  course: { name: string; term: string }
  mode: StudyPlanMode
  focusNote: string
  nodes: unknown[]
  evidencePages: unknown[]
  mediaSegments: unknown[]
  problems: unknown[]
  activeWeaknesses: unknown[]
}

function isSplitSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) {
    return false
  }
  // UTF-16 surrogate bounds in decimal so oxfmt and oxlint agree
  const prev = text.charCodeAt(index - 1)
  const next = text.charCodeAt(index)
  return prev >= 55_296 && prev <= 56_319 && next >= 56_320 && next <= 57_343
}

function buildBoundedNotePayloadJson(payload: NoteContextPayload): string {
  const maxPayloadChars = maxNotePromptChars - studyNoteSystemPrompt.length
  const fullPayloadJson = JSON.stringify(payload)
  if (fullPayloadJson.length <= maxPayloadChars) {
    return fullPayloadJson
  }

  const buildEmptyPayload = (focusNote: string): NoteContextPayload => ({
    course: payload.course,
    mode: payload.mode,
    focusNote,
    nodes: [],
    evidencePages: [],
    mediaSegments: [],
    problems: [],
    activeWeaknesses: [],
  })
  const emptyPayloadLength = (focusNote: string) => JSON.stringify(buildEmptyPayload(focusNote)).length

  let focusNote = payload.focusNote
  let remainingChars = maxPayloadChars - emptyPayloadLength(focusNote)
  if (remainingChars < 0 && focusNote.length > 0) {
    let low = 0
    let high = focusNote.length
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      // Snap split pairs forward so every tested prefix stays valid and monotone in JSON length
      const end = isSplitSurrogatePair(focusNote, mid) ? mid + 1 : mid
      if (emptyPayloadLength(focusNote.slice(0, end)) <= maxPayloadChars) {
        low = end
      } else {
        high = mid - 1
      }
    }
    focusNote = focusNote.slice(0, low)
    remainingChars = maxPayloadChars - emptyPayloadLength(focusNote)
  }

  const packed = buildEmptyPayload(focusNote)
  if (remainingChars > 0) {
    for (const key of noteContextPriorityKeys) {
      const target = packed[key]
      for (const entry of payload[key]) {
        const entryCost = JSON.stringify(entry).length + (target.length > 0 ? 1 : 0)
        if (entryCost <= remainingChars) {
          target.push(entry)
          remainingChars -= entryCost
        }
      }
    }
  }
  return JSON.stringify(packed)
}

function parseNoteRow(row: typeof studyNotes.$inferSelect): StudyNoteRecord {
  return {
    id: row.id,
    courseId: row.courseId,
    nodeId: row.nodeId,
    scopeNodeIds: parseStringArrayJson(row.scopeNodeIdsJson),
    mode: row.mode as StudyPlanMode,
    title: row.title,
    subtitle: row.subtitle,
    modules: parseJsonArray<CornellModule>(row.modulesJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function listStudyNotes(database: AppDatabase, courseId: string): StudyNoteSummary[] {
  const rows = database.db
    .select({
      id: studyNotes.id,
      courseId: studyNotes.courseId,
      nodeId: studyNotes.nodeId,
      scopeNodeIdsJson: studyNotes.scopeNodeIdsJson,
      mode: studyNotes.mode,
      title: studyNotes.title,
      subtitle: studyNotes.subtitle,
      moduleCount: studyNotes.moduleCount,
      createdAt: studyNotes.createdAt,
      updatedAt: studyNotes.updatedAt,
    })
    .from(studyNotes)
    .where(eq(studyNotes.courseId, courseId))
    .orderBy(desc(studyNotes.updatedAt))
    .all()

  return rows.map(row => ({
    id: row.id,
    courseId: row.courseId,
    nodeId: row.nodeId,
    scopeNodeIds: parseStringArrayJson(row.scopeNodeIdsJson),
    mode: row.mode as StudyPlanMode,
    title: row.title,
    subtitle: row.subtitle,
    moduleCount: row.moduleCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }))
}

export function getStudyNote(database: AppDatabase, noteId: string): StudyNoteRecord | undefined {
  const row = database.db.select().from(studyNotes).where(eq(studyNotes.id, noteId)).get()
  return row ? parseNoteRow(row) : undefined
}

export function deleteStudyNote(database: AppDatabase, noteId: string): boolean {
  return database.db.delete(studyNotes).where(eq(studyNotes.id, noteId)).run().changes > 0
}

function sampleEvidenceEvenlyBySource<T extends { sourceId: string }>(
  items: T[],
  limit: number,
  sourceOrder: Map<string, number>,
  scoreItem?: (item: T) => number,
): T[] {
  if (items.length <= limit) {
    return items
  }
  const bySource = new Map<string, T[]>()
  const ordinalByItem = new Map<T, number>()
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    ordinalByItem.set(item, i)
    const bucket = bySource.get(item.sourceId)
    if (bucket) {
      bucket.push(item)
    } else {
      bySource.set(item.sourceId, [item])
    }
  }
  const groups = [...bySource.entries()]
    .sort((a, b) => (sourceOrder.get(a[0]) ?? 999) - (sourceOrder.get(b[0]) ?? 999))
    .map(([, group]) => group)

  const selected: T[] = []
  if (scoreItem) {
    const rankedGroups = groups.map(group =>
      group
        .map((item, origIdx) => ({ item, origIdx, score: scoreItem(item) }))
        .sort((a, b) => b.score - a.score || a.origIdx - b.origIdx),
    )
    const cursors = Array.from<number>({ length: rankedGroups.length }).fill(0)
    while (selected.length < limit) {
      let progressed = false
      for (let g = 0; g < rankedGroups.length && selected.length < limit; g += 1) {
        const idx = cursors[g]!
        const group = rankedGroups[g]!
        if (idx < group.length) {
          selected.push(group[idx]!.item)
          cursors[g] = idx + 1
          progressed = true
        }
      }
      if (!progressed) {
        break
      }
    }
    return selected.sort((a, b) => (ordinalByItem.get(a) ?? 0) - (ordinalByItem.get(b) ?? 0))
  }

  // Uniformly sample chronological items from each source so early and late parts of a lecture both appear
  let remainingLimit = limit
  let remainingGroups = groups.length
  const chosenPerGroup = groups.map(group => {
    const share = Math.max(1, Math.ceil(remainingLimit / remainingGroups))
    const quota = Math.min(group.length, share)
    remainingLimit -= quota
    remainingGroups -= 1
    if (quota === group.length) {
      return group
    }
    const picked: T[] = []
    for (let i = 0; i < quota; i += 1) {
      picked.push(group[Math.floor((i * group.length) / quota)]!)
    }
    return picked
  })
  for (const chunk of chosenPerGroup) {
    for (const item of chunk) {
      if (selected.length < limit) {
        selected.push(item)
      }
    }
  }
  return selected
}

function hydrateSelectedEvidenceBodies(
  database: AppDatabase,
  courseId: string,
  ids: readonly string[],
): Map<string, { markdownText: string; visualDescription: string }> {
  const map = new Map<string, { markdownText: string; visualDescription: string }>()
  for (let i = 0; i < ids.length; i += sqlInChunkSize) {
    const chunk = ids.slice(i, i + sqlInChunkSize)
    const rows = database.db
      .select({
        id: evidenceUnits.id,
        markdownText: evidenceUnits.markdownText,
        visualDescription: evidenceUnits.visualDescription,
      })
      .from(evidenceUnits)
      .where(and(eq(evidenceUnits.courseId, courseId), inArray(evidenceUnits.id, chunk)))
      .all()
    for (const row of rows) {
      map.set(row.id, { markdownText: row.markdownText, visualDescription: row.visualDescription })
    }
  }
  return map
}

function fetchEvidencePreviewPrefixes(
  database: AppDatabase,
  courseId: string,
  ids: readonly string[],
): Map<string, string> {
  const map = new Map<string, string>()
  for (let i = 0; i < ids.length; i += sqlInChunkSize) {
    const chunk = ids.slice(i, i + sqlInChunkSize)
    const rows = database.db
      .select({
        id: evidenceUnits.id,
        preview: sql<string>`substr(${evidenceUnits.markdownText}, 1, 400)`,
      })
      .from(evidenceUnits)
      .where(and(eq(evidenceUnits.courseId, courseId), inArray(evidenceUnits.id, chunk)))
      .all()
    for (const row of rows) {
      map.set(row.id, row.preview)
    }
  }
  return map
}

async function encodeVisionPagesConcurrent<T extends { imgPath: string }>(
  pages: readonly T[],
  concurrency: number,
): Promise<string[]> {
  const results = Array.from<string>({ length: pages.length })
  let nextIdx = 0
  const workerCount = Math.min(concurrency, pages.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < pages.length) {
        const idx = nextIdx
        nextIdx += 1
        results[idx] = await encodeImageForGateway(pages[idx]!.imgPath, 1280)
      }
    }),
  )
  return results
}

export async function generateStudyNote(params: {
  database: AppDatabase
  gateway: MagpieGateway
  courseId: string
  mode: StudyPlanMode
  scopeNodeIds?: string[]
  focusNote?: string
}): Promise<StudyNoteRecord> {
  const { database, gateway, courseId, mode } = params
  const course = database.db
    .select({ name: courses.name, term: courses.term })
    .from(courses)
    .where(eq(courses.id, courseId))
    .get()
  if (!course) {
    throw new Error(`Course not found: ${courseId}`)
  }

  const courseSources = database.db.select().from(sources).where(eq(sources.courseId, courseId)).all()
  const sourceTitleById = new Map(courseSources.map(s => [s.id, s.title]))
  const sourceKindById = new Map(courseSources.map(s => [s.id, s.kind]))
  const sourceOrderById = new Map(courseSources.map((s, idx) => [s.id, idx]))
  const rawNodes = database.db.select().from(courseNodes).where(eq(courseNodes.courseId, courseId)).all()
  const allNodes = orderCourseTreeNodes(rawNodes, courseSources)

  const requestedScope = (params.scopeNodeIds ?? []).filter(id => hasText(id))
  const scopeSet = requestedScope.length > 0 ? collectSubtreeNodeIds(allNodes, requestedScope) : undefined

  const activeWeaknesses = database.db
    .select({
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
    .filter(w => !scopeSet || !hasText(w.nodeId) || scopeSet.has(w.nodeId))

  const targetNodes = scopeSet
    ? allNodes.filter(n => scopeSet.has(n.id))
    : allNodes.length > 72
      ? allNodes.filter(n => n.level <= 2)
      : allNodes

  const allEvidenceMeta = database.db
    .select({
      id: evidenceUnits.id,
      sourceId: evidenceUnits.sourceId,
      nodeId: evidenceUnits.nodeId,
      kind: evidenceUnits.kind,
      title: evidenceUnits.title,
      pageNumber: evidenceUnits.pageNumber,
      timeStartSec: evidenceUnits.timeStartSec,
      timeEndSec: evidenceUnits.timeEndSec,
      hasPuaChars: evidenceUnits.hasPuaChars,
      imageRelPath: evidenceUnits.imageRelPath,
    })
    .from(evidenceUnits)
    .where(eq(evidenceUnits.courseId, courseId))
    .all()
  const scopedEvidence = scopeSet
    ? allEvidenceMeta.filter(u => hasText(u.nodeId) && scopeSet.has(u.nodeId))
    : allEvidenceMeta
  const evidencePool = scopedEvidence.length > 0 ? scopedEvidence : allEvidenceMeta

  const nonMediaUnits = evidencePool.filter(u => u.kind !== 'media_segment')
  const rawNoteUnits = nonMediaUnits.filter(u => u.kind === 'note_block' || sourceKindById.get(u.sourceId) === 'notes')
  const rawSlideOrBookUnits = nonMediaUnits.filter(
    u => u.kind !== 'note_block' && sourceKindById.get(u.sourceId) !== 'notes',
  )

  const noteUnits = sampleEvidenceEvenlyBySource(rawNoteUnits, 96, sourceOrderById)
  let slideOrBookUnits: typeof rawSlideOrBookUnits
  if (rawSlideOrBookUnits.length <= 120) {
    slideOrBookUnits = rawSlideOrBookUnits
  } else {
    const priorityTerms = new Set(
      segmentForFts(`${params.focusNote ?? ''} ${noteUnits.map(u => u.title).join(' ')}`)
        .toLowerCase()
        .split(/\s+/)
        .filter(t => t.length >= 2),
    )
    if (priorityTerms.size > 0) {
      const previewById = fetchEvidencePreviewPrefixes(
        database,
        courseId,
        rawSlideOrBookUnits.map(u => u.id),
      )
      slideOrBookUnits = sampleEvidenceEvenlyBySource(rawSlideOrBookUnits, 120, sourceOrderById, unit => {
        const text = `${unit.title} ${previewById.get(unit.id) ?? ''}`.toLowerCase()
        let hits = 0
        for (const term of priorityTerms) {
          if (text.includes(term)) {
            hits += 1
          }
        }
        return hits
      })
    } else {
      slideOrBookUnits = sampleEvidenceEvenlyBySource(rawSlideOrBookUnits, 120, sourceOrderById)
    }
  }
  const pageUnits = [...noteUnits, ...slideOrBookUnits]

  const rawMediaSegments = evidencePool
    .filter(u => u.kind === 'media_segment')
    .sort((a, b) => (a.timeStartSec ?? 0) - (b.timeStartSec ?? 0))
  const mediaSegments = sampleEvidenceEvenlyBySource(rawMediaSegments, 72, sourceOrderById)

  const selectedEvidenceIds = [...pageUnits, ...mediaSegments].map(u => u.id)
  const evidenceBodyById = hydrateSelectedEvidenceBodies(database, courseId, selectedEvidenceIds)

  const problemMetaRows = database.db
    .select({
      id: problems.id,
      origin: problems.origin,
      problemCode: problems.problemCode,
      sourceId: problems.sourceId,
      nodeIdsJson: problems.nodeIdsJson,
      createdAt: problems.createdAt,
    })
    .from(problems)
    .where(eq(problems.courseId, courseId))
    .all()

  const scopedProblemMeta = scopeSet
    ? problemMetaRows.filter(p => parseStringArrayJson(p.nodeIdsJson).some(id => scopeSet.has(id)))
    : problemMetaRows
  const topProblemsMeta = scopedProblemMeta.sort((a, b) => compareProblemsNaturally(a, b, sourceTitleById)).slice(0, 16)
  const topProblemIds = topProblemsMeta.map(p => p.id)
  const problemBodyRows =
    topProblemIds.length > 0
      ? database.db
          .select({
            id: problems.id,
            stemMarkdown: problems.stemMarkdown,
            answerMarkdown: problems.answerMarkdown,
            solutionMarkdown: problems.solutionMarkdown,
          })
          .from(problems)
          .where(and(eq(problems.courseId, courseId), inArray(problems.id, topProblemIds)))
          .all()
      : []
  const problemBodyById = new Map(problemBodyRows.map(r => [r.id, r]))

  const samplePagesForVision: Array<{ unit: (typeof pageUnits)[number]; imgPath: string }> = []
  for (const passPua of [true, false]) {
    for (const u of pageUnits) {
      if (u.hasPuaChars !== passPua) {
        continue
      }
      const imgPath = resolveSafeRenderedPagePath(database.dataDir, u.sourceId, u.pageNumber, u.imageRelPath)
      if (imgPath !== undefined) {
        samplePagesForVision.push({ unit: u, imgPath })
        if (samplePagesForVision.length >= 4) {
          break
        }
      }
    }
    if (samplePagesForVision.length >= 4) {
      break
    }
  }

  const contextPayload = {
    course: { name: course.name, term: course.term },
    mode,
    focusNote: params.focusNote ?? '',
    nodes: targetNodes.map(n => ({
      nodeId: n.id,
      parentId: n.parentId,
      level: n.level,
      kind: n.kind,
      title: n.title,
      summary: n.summary,
      keyFormulas: parseStringArrayJson(n.keyFormulasJson),
      prerequisites: parseStringArrayJson(n.prerequisitesJson),
      pageStart: n.pageStart,
      pageEnd: n.pageEnd,
    })),
    evidencePages: pageUnits.map(u => {
      const body = evidenceBodyById.get(u.id)
      return {
        sourceId: u.sourceId,
        sourceKind: sourceKindById.get(u.sourceId) ?? 'slides',
        sourceTitle: sourceTitleById.get(u.sourceId) ?? '',
        pageNumber: u.pageNumber,
        title: u.title,
        markdownText: (body?.markdownText ?? '').slice(0, 900),
        visualDescription: (body?.visualDescription ?? '').slice(0, 300),
      }
    }),
    mediaSegments: mediaSegments.map(m => {
      const body = evidenceBodyById.get(m.id)
      return {
        sourceId: m.sourceId,
        sourceTitle: sourceTitleById.get(m.sourceId) ?? '',
        title: m.title,
        startSec: m.timeStartSec,
        endSec: m.timeEndSec,
        summary: (body?.markdownText ?? '').slice(0, 450),
      }
    }),
    problems: topProblemsMeta.map(p => {
      const body = problemBodyById.get(p.id)
      return {
        problemId: p.id,
        problemCode: p.problemCode,
        origin: p.origin,
        stemMarkdown: (body?.stemMarkdown ?? '').slice(0, 500),
        answerMarkdown: (body?.answerMarkdown ?? '').slice(0, 500),
        solutionMarkdown: (body?.solutionMarkdown ?? '').slice(0, 600),
      }
    }),
    activeWeaknesses: activeWeaknesses.map(w => ({
      nodeId: w.nodeId,
      title: w.title,
      errorPattern: w.errorPattern,
      severity: w.severity,
    })),
  }

  const payloadJson = buildBoundedNotePayloadJson(contextPayload)

  const messageParts: ChatContentPart[] = [{ type: 'text', text: payloadJson }]
  if (samplePagesForVision.length > 0) {
    const encodedImages = await encodeVisionPagesConcurrent(samplePagesForVision, 2)
    for (let i = 0; i < samplePagesForVision.length; i += 1) {
      const page = samplePagesForVision[i]!
      messageParts.push(
        {
          type: 'text',
          text: `[原页参考] ${sourceTitleById.get(page.unit.sourceId) ?? ''} P${page.unit.pageNumber ?? 1}:`,
        },
        { type: 'image_url', image_url: { url: encodedImages[i]! } },
      )
    }
  }

  const { data } = await gateway.chatCompletionJson(
    {
      role: 'reasoning',
      messages: [
        { role: 'system', content: studyNoteSystemPrompt },
        { role: 'user', content: messageParts },
      ],
      cacheKey: `unicourse:notes:${courseId}`,
      maxTokens: 32_768,
      timeoutMs: 240_000,
    },
    studyNoteGenerationSchema,
  )

  const validNodeIds = new Set(allNodes.map(n => n.id))
  const allCitationTexts: string[] = []
  for (const mod of data.modules) {
    for (const row of mod.rows) {
      allCitationTexts.push(row.noteMarkdown)
      if (hasText(row.answerMarkdown)) {
        allCitationTexts.push(row.answerMarkdown)
      }
    }
  }
  const validateCitations = createTargetedCitationValidator(database, courseId, allCitationTexts)

  const validatedModules: CornellModule[] = data.modules.map((mod, idx) => {
    const moduleNumber = String(idx + 1).padStart(2, '0')
    const rows: CornellRow[] = mod.rows.map(row => {
      const noteCheck = validateCitations(row.noteMarkdown)
      const cleanAnswer = hasText(row.answerMarkdown) ? validateCitations(row.answerMarkdown).cleanMarkdown : undefined
      return {
        cueTitle: row.cueTitle.trim(),
        cueQuestion: row.cueQuestion.trim(),
        noteMarkdown: noteCheck.cleanMarkdown.trim(),
        ...(cleanAnswer !== undefined && cleanAnswer.trim().length > 0 ? { answerMarkdown: cleanAnswer.trim() } : {}),
      }
    })
    return {
      id: `m-${moduleNumber}`,
      number: moduleNumber,
      title: mod.title.trim(),
      subtitle: mod.subtitle.trim(),
      kind: mod.kind,
      nodeId: hasText(mod.nodeId) && validNodeIds.has(mod.nodeId) ? mod.nodeId : null,
      rows,
    }
  })

  const noteId = randomUUID()
  const now = new Date().toISOString()
  const primaryNodeId = requestedScope.length === 1 && validNodeIds.has(requestedScope[0]!) ? requestedScope[0]! : null

  database.db
    .insert(studyNotes)
    .values({
      id: noteId,
      courseId,
      nodeId: primaryNodeId,
      scopeNodeIdsJson: JSON.stringify(requestedScope),
      mode,
      title: data.title.trim(),
      subtitle: data.subtitle.trim(),
      modulesJson: JSON.stringify(validatedModules),
      moduleCount: validatedModules.length,
      createdAt: now,
      updatedAt: now,
    })
    .run()

  return {
    id: noteId,
    courseId,
    nodeId: primaryNodeId,
    scopeNodeIds: requestedScope,
    mode,
    title: data.title.trim(),
    subtitle: data.subtitle.trim(),
    modules: validatedModules,
    createdAt: now,
    updatedAt: now,
  }
}
