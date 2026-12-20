import type { AppDatabase } from '../db/database.ts'
import type { MagpieGateway } from '../gateway/client.ts'
import type { IndexableRecord } from './indexing.ts'
import { randomUUID } from 'node:crypto'
import { copyFile } from 'node:fs/promises'
import path from 'node:path'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { resolveSafeChildPath } from '../config/paths.ts'
import { answerRecords, problems, sources } from '../db/schema.ts'
import { normalizeProblemCode } from '../retrieval/tokenizer.ts'
import { indexCourseRecords } from './indexing.ts'
import {
  buildAnswerLookupIndex,
  createMergedAnswerResolver,
  createProblemLookupByCode,
  matchAnswerCode,
  prepareCourseNodeMatcher,
} from './node-linker.ts'
import {
  cropNormalizedRegions,
  encodeImageForGateway,
  extractAndRenderPdfPages,
  getPdfPageCount,
  renderPdfPagesToPng,
  safeImageExtension,
  sanitizeNativeText,
} from './pdf.ts'

const detectedProblemsPageSchema = z.object({
  problems: z.array(
    z.object({
      problemCode: z.string().min(1),
      bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
      stemMarkdown: z.string().min(1),
      visualDescription: z.string().default(''),
      topicKeywords: z.array(z.string()).default([]),
    }),
  ),
})

const detectedAnswersPageSchema = z.object({
  answers: z.array(
    z.object({
      problemCode: z.string().min(1),
      answerMarkdown: z.string().min(1),
      isMarked: z.boolean().default(false),
    }),
  ),
})

export interface ProblemIngestOptions {
  database: AppDatabase
  gateway: MagpieGateway
  source: typeof sources.$inferSelect
  onProgress?: (message: string) => void
  signal?: AbortSignal
}

function nowIso(): string {
  return new Date().toISOString()
}

export async function ingestProblemsOrAnswers(options: ProblemIngestOptions): Promise<void> {
  const { database, source, signal } = options
  if (signal?.aborted) {
    throw new Error('Problem ingestion aborted')
  }
  const assetAbsPath = resolveSafeChildPath(database.dataDir, source.assetRelPath)
  const ext = path.extname(assetAbsPath).toLowerCase()
  const rendersDir = database.ensureSubdir(path.join('renders', source.id))

  let renderedPages: Array<{ pageNumber: number; pngPath: string }> = []
  let nativeHints: string[] = []

  if (ext === '.pdf') {
    const pageCount = await getPdfPageCount(assetAbsPath, signal)
    if (source.kind === 'answer_key') {
      renderedPages = await renderPdfPagesToPng(assetAbsPath, rendersDir, 150, signal)
    } else {
      const { nativeTexts, renderedPages: pages } = await extractAndRenderPdfPages(
        assetAbsPath,
        rendersDir,
        pageCount,
        150,
        signal,
      )
      nativeHints = nativeTexts.map(text => sanitizeNativeText(text).slice(0, 800))
      renderedPages = pages
    }
    database.db.update(sources).set({ pageCount }).where(eq(sources.id, source.id)).run()
  } else {
    const pngDest = resolveSafeChildPath(rendersDir, `page-1${safeImageExtension(assetAbsPath)}`)
    await copyFile(assetAbsPath, pngDest)
    renderedPages = [{ pageNumber: 1, pngPath: pngDest }]
    database.db.update(sources).set({ pageCount: 1 }).where(eq(sources.id, source.id)).run()
  }

  if (source.kind === 'answer_key') {
    await extractAndLinkAnswers(options, renderedPages)
    return
  }

  await extractAndStoreProblems(options, renderedPages, nativeHints)
}

async function extractAndStoreProblems(
  options: ProblemIngestOptions,
  renderedPages: Array<{ pageNumber: number; pngPath: string }>,
  nativeHints: string[],
): Promise<void> {
  const { database, gateway, source, onProgress, signal } = options
  const cropsDir = database.ensureSubdir(path.join('crops', source.id))
  const existingAnswers = database.db
    .select({
      problemCode: answerRecords.problemCode,
      normalizedCode: answerRecords.normalizedCode,
      answerMarkdown: answerRecords.answerMarkdown,
    })
    .from(answerRecords)
    .where(eq(answerRecords.courseId, source.courseId))
    .all()
  const resolveMergedAnswer = createMergedAnswerResolver(buildAnswerLookupIndex(existingAnswers))
  const matchNodes = prepareCourseNodeMatcher(database, source.courseId)
  const indexQueue: IndexableRecord[] = []

  const insertProblemStmt = database.sqlite.prepare(
    'INSERT INTO problems(id, course_id, source_id, node_ids_json, origin, problem_code, stem_markdown, visual_description, crop_image_rel_path, page_number, bbox_json, answer_markdown, solution_markdown, verification_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const insertAnchorStmt = database.sqlite.prepare(
    'INSERT INTO node_anchors(id, course_id, node_id, source_id, unit_type, unit_id, relation) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )

  for (const page of renderedPages) {
    if (signal?.aborted) {
      throw new Error('Problem ingestion aborted')
    }
    onProgress?.(`多模态拆题与题图定位: ${source.title} 第 ${page.pageNumber}/${renderedPages.length} 页`)
    const imgUrl = await encodeImageForGateway(page.pngPath, 1440)
    const nativeHint = nativeHints[page.pageNumber - 1] ?? ''

    const { data } = await gateway.chatCompletionJson(
      {
        role: 'ingest',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: [
                  `请从这份《${source.title}》第 ${page.pageNumber} 页中精确拆分每一道完整题目。`,
                  '重要提示：很多试卷或作业 PDF 的题干、受力图或图表是贴入页面的扫描/截图位图（原生文本可能缺失或不完整），必须直接从页面图像读取完整题干文字、所有图上数值/箭头/尺寸或阅读材料、写作/翻译要求！',
                  nativeHint ? `原生文本提示:\n${nativeHint}` : '',
                  '',
                  '输出严格 JSON: {"problems":[...]}，每项字段:',
                  '- problemCode: 规范题号，如 "8-7"、"8-8(b)"、"Part II-1"、"写作-2016-12"；若遇到无数字题号综述题，请冠以来源标识如 "作业6-一" 以免重名',
                  '- bbox: [ymin, xmin, ymax, xmax]，0 到 1000 归一化坐标，必须完整框住该题的题号、全部文字与对应配图/图表',
                  '- stemMarkdown: 完整题目文本 + 图上已知量/图表信息与求解或作答要求，公式用 LaTeX ($...$)',
                  '- visualDescription: 详细描述图中的几何形状、约束、载荷大小与方向、截面尺寸，或图表数据与版面结构（无配图可留空）',
                  '- topicKeywords: 2-5 个考点关键词',
                ].join('\n'),
              },
              { type: 'image_url', image_url: { url: imgUrl } },
            ],
          },
        ],
        timeoutMs: 120_000,
        ...(signal ? { signal } : {}),
      },
      detectedProblemsPageSchema,
    )

    if (signal?.aborted) {
      throw new Error('Problem ingestion aborted')
    }

    const preparedItems = data.problems.map(item => {
      const problemId = randomUUID()
      const cropPath = path.join(cropsDir, `${problemId}.png`)
      const matchedNodeIds = matchNodes
        ? matchNodes({
            codeHint: item.problemCode,
            sourceTitle: source.title,
            keywords: item.topicKeywords,
            textSnippet: `${item.stemMarkdown} ${item.visualDescription}`,
            limit: 2,
          })
        : []
      const linkedAnswer = resolveMergedAnswer(item.problemCode)
      const cropRelPath = path.relative(database.dataDir, cropPath)
      const createdAt = nowIso()

      indexQueue.push({
        courseId: source.courseId,
        unitId: problemId,
        unitType: 'problem',
        codeHints: [item.problemCode, source.title],
        textContent: `题目 ${item.problemCode} (${source.title})\n${item.stemMarkdown}\n${linkedAnswer}`,
        visualContent: item.visualDescription,
      })

      return {
        item,
        problemId,
        cropPath,
        cropRelPath,
        matchedNodeIds,
        nodeIdsJson: JSON.stringify(matchedNodeIds),
        bboxJson: JSON.stringify(item.bbox),
        linkedAnswer,
        createdAt,
      }
    })

    await cropNormalizedRegions(
      page.pngPath,
      preparedItems.map(entry => ({ bbox: entry.item.bbox, outputPngPath: entry.cropPath })),
    )

    const persistPageTx = database.sqlite.transaction(() => {
      for (const entry of preparedItems) {
        insertProblemStmt.run(
          entry.problemId,
          source.courseId,
          source.id,
          entry.nodeIdsJson,
          'corpus',
          entry.item.problemCode,
          entry.item.stemMarkdown,
          entry.item.visualDescription,
          entry.cropRelPath,
          page.pageNumber,
          entry.bboxJson,
          entry.linkedAnswer,
          '',
          '',
          entry.createdAt,
        )
        for (const nodeId of entry.matchedNodeIds) {
          insertAnchorStmt.run(randomUUID(), source.courseId, nodeId, source.id, 'problem', entry.problemId, 'exercise')
        }
      }
    })

    persistPageTx()
  }

  onProgress?.(`正在为 ${indexQueue.length} 道题目建立检索索引`)
  await indexCourseRecords(database, gateway, indexQueue, signal)
}

async function extractAndLinkAnswers(
  options: ProblemIngestOptions,
  renderedPages: Array<{ pageNumber: number; pngPath: string }>,
): Promise<void> {
  const { database, gateway, source, onProgress, signal } = options
  const courseProblems = database.db
    .select({
      id: problems.id,
      problemCode: problems.problemCode,
      answerMarkdown: problems.answerMarkdown,
    })
    .from(problems)
    .where(and(eq(problems.courseId, source.courseId), eq(problems.origin, 'corpus')))
    .all()
  const problemById = new Map(courseProblems.map(p => [p.id, p]))
  const findCandidateProblems = createProblemLookupByCode(courseProblems)

  const insertAnswerStmt = database.sqlite.prepare(
    'INSERT INTO answer_records(id, course_id, source_id, problem_code, normalized_code, answer_markdown, is_marked) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const updateProblemAnswerStmt = database.sqlite.prepare('UPDATE problems SET answer_markdown = ? WHERE id = ?')

  for (const page of renderedPages) {
    if (signal?.aborted) {
      throw new Error('Answer key ingestion aborted')
    }
    onProgress?.(`识别参考答案并关联题号: ${source.title} 第 ${page.pageNumber}/${renderedPages.length} 页`)
    const imgUrl = await encodeImageForGateway(page.pngPath, 1600)

    const { data } = await gateway.chatCompletionJson(
      {
        role: 'ingest',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: [
                  '请识别此参考答案页面中的每一道题号及对应完整解答/结果。',
                  '若某题被勾选（如蓝笔打勾 ✓）、圈出或标注，将 isMarked 设为 true；如遇到大题包含多个小问 (a)/(b)/(c)，请尽量拆分为独立条目（例如 "8-8(b)"）或保留准确子题号。',
                  '所有数学符号与答案用标准 LaTeX 写出（如 $\\sigma_1 = 69.7\\text{ MPa}, \\alpha_0 = -23.7^\\circ$）。',
                  '仅输出 JSON: {"answers":[{"problemCode":string,"answerMarkdown":string,"isMarked":boolean}]}',
                ].join('\n'),
              },
              { type: 'image_url', image_url: { url: imgUrl } },
            ],
          },
        ],
        timeoutMs: 120_000,
        ...(signal ? { signal } : {}),
      },
      detectedAnswersPageSchema,
    )

    if (signal?.aborted) {
      throw new Error('Answer key ingestion aborted')
    }

    const answerRows: Array<{
      id: string
      problemCode: string
      normalizedCode: string
      answerMarkdown: string
      isMarked: number
    }> = []
    const additionsByProblem = new Map<string, string[]>()

    for (const ans of data.answers) {
      const normalized = normalizeProblemCode(ans.problemCode)
      answerRows.push({
        id: randomUUID(),
        problemCode: ans.problemCode,
        normalizedCode: normalized,
        answerMarkdown: ans.answerMarkdown,
        isMarked: ans.isMarked ? 1 : 0,
      })
      for (const prob of findCandidateProblems(ans.problemCode)) {
        if (matchAnswerCode(prob.problemCode, ans.problemCode)) {
          let list = additionsByProblem.get(prob.id)
          if (!list) {
            list = []
            additionsByProblem.set(prob.id, list)
          }
          list.push(ans.answerMarkdown)
        }
      }
    }

    const mergedUpdates: Array<{ problemId: string; mergedAnswer: string }> = []
    for (const [problemId, additions] of additionsByProblem) {
      const prob = problemById.get(problemId)!
      const prefix = prob.answerMarkdown ? [prob.answerMarkdown, ...additions] : additions
      mergedUpdates.push({ problemId, mergedAnswer: prefix.join('\n\n') })
    }

    const persistAnswersTx = database.sqlite.transaction(() => {
      for (const row of answerRows) {
        insertAnswerStmt.run(
          row.id,
          source.courseId,
          source.id,
          row.problemCode,
          row.normalizedCode,
          row.answerMarkdown,
          row.isMarked,
        )
      }
      for (const upd of mergedUpdates) {
        updateProblemAnswerStmt.run(upd.mergedAnswer, upd.problemId)
      }
    })

    persistAnswersTx()
    for (const upd of mergedUpdates) {
      problemById.get(upd.problemId)!.answerMarkdown = upd.mergedAnswer
    }
  }
}
