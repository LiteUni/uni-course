import type { AppDatabase } from '../db/database.ts'
import type { ChatContentPart, MagpieGateway } from '../gateway/client.ts'
import type { IndexableRecord } from './indexing.ts'
import { randomUUID } from 'node:crypto'
import { copyFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { resolveSafeChildPath } from '../config/paths.ts'
import { hasText } from '../config/settings.ts'
import { sources } from '../db/schema.ts'
import { extractDocxMarkdown } from './docx.ts'
import { extractHtmlNoteMarkdown } from './html.ts'
import { indexCourseRecords } from './indexing.ts'
import { prepareCourseNodeMatcher } from './node-linker.ts'
import {
  containsPuaChars,
  encodeImageForGateway,
  extractAndRenderPdfPages,
  getPdfPageCount,
  safeImageExtension,
  sanitizeNativeText,
} from './pdf.ts'

const batchTreeSchema = z.object({
  nodes: z.array(
    z.object({
      tempId: z.string().optional(),
      existingNodeId: z.string().nullable().optional(),
      parentTempId: z.string().nullable().optional(),
      level: z.number().int().min(1).max(4),
      kind: z.enum(['chapter', 'section', 'concept', 'derivation', 'example']),
      title: z.string().default(''),
      summary: z.string().default(''),
      keyFormulas: z.array(z.string()).default([]),
      prerequisites: z.array(z.string()).default([]),
      pageStart: z.number().int().min(1),
      pageEnd: z.number().int().min(1),
    }),
  ),
  pages: z.array(
    z.object({
      pageNumber: z.number().int().min(1),
      nodeTempId: z.string().nullable().optional(),
      title: z.string().default(''),
      markdownText: z.string().default(''),
      visualDescription: z.string().default(''),
    }),
  ),
})

const singleNoteImageSchema = z.object({
  title: z.string().min(1),
  markdownText: z.string(),
  visualDescription: z.string().default(''),
  keywords: z.array(z.string()).default([]),
})

export interface TreeIngestOptions {
  database: AppDatabase
  gateway: MagpieGateway
  source: typeof sources.$inferSelect
  onProgress?: (message: string) => void
  signal?: AbortSignal
}

interface OutlineNodeEntry {
  id: string
  parentId: string | null
  level: number
  kind: string
  title: string
  pageStart: number | null
  pageEnd: number | null
}

const maxNoteChunkChars = 600
const promptOutlineFilterThreshold = 48
const promptRecentNodeWindow = 20

interface PromptOutlineProjection {
  olderHighLevel: OutlineNodeEntry[]
  recentWindow: OutlineNodeEntry[]
}

function pushPromptOutlineEntry(
  projection: PromptOutlineProjection,
  allOutline: OutlineNodeEntry[],
  entry: OutlineNodeEntry,
): void {
  const prevLen = allOutline.length
  allOutline.push(entry)
  if (allOutline.length <= promptOutlineFilterThreshold) {
    return
  }
  if (prevLen === promptOutlineFilterThreshold) {
    const splitAt = allOutline.length - promptRecentNodeWindow
    for (let i = 0; i < splitAt; i += 1) {
      if (allOutline[i]!.level <= 2) {
        projection.olderHighLevel.push(allOutline[i]!)
      }
    }
    projection.recentWindow.push(...allOutline.slice(splitAt))
    return
  }
  projection.recentWindow.push(entry)
  if (projection.recentWindow.length > promptRecentNodeWindow) {
    const aged = projection.recentWindow.shift()!
    if (aged.level <= 2) {
      projection.olderHighLevel.push(aged)
    }
  }
}

function resolveOutlineNodeId(
  refId: string | null | undefined,
  tempIdToDbId: ReadonlyMap<string, string>,
  existingOutlineById: ReadonlyMap<string, OutlineNodeEntry>,
): string | null {
  if (!hasText(refId)) {
    return null
  }
  return tempIdToDbId.get(refId) ?? (existingOutlineById.has(refId) ? refId : null)
}

function prepareTreeStatements(database: AppDatabase) {
  return {
    insertNode: database.sqlite.prepare<unknown[]>(
      'INSERT INTO course_nodes(id, course_id, source_id, parent_id, order_index, level, kind, title, summary, key_formulas_json, prerequisites_json, page_start, page_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    updateNodeSpanAndSummary: database.sqlite.prepare<unknown[]>(
      'UPDATE course_nodes SET page_end = ?, summary = ? WHERE id = ?',
    ),
    updateNodeSpan: database.sqlite.prepare<unknown[]>('UPDATE course_nodes SET page_end = ? WHERE id = ?'),
    insertMastery: database.sqlite.prepare<unknown[]>(
      'INSERT INTO knowledge_mastery(id, course_id, node_id, status, accuracy_score, attempt_count, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ),
    insertEvidence: database.sqlite.prepare<unknown[]>(
      'INSERT INTO evidence_units(id, course_id, source_id, node_id, kind, title, page_number, markdown_text, visual_description, raw_native_text, has_pua_chars, image_rel_path, generator_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    insertAnchor: database.sqlite.prepare<unknown[]>(
      'INSERT INTO node_anchors(id, course_id, node_id, source_id, unit_type, unit_id, relation) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ),
  }
}

type TreeStatements = ReturnType<typeof prepareTreeStatements>

function persistEvidenceWithAnchors(params: {
  stmts: TreeStatements
  source: typeof sources.$inferSelect
  primaryNodeId: string | null
  anchorNodeIds: readonly string[]
  relation: string
  kind: string
  title: string
  pageNumber: number
  markdownText: string
  visualDescription: string
  rawNativeText: string
  hasPuaChars: boolean
  imageRelPath?: string
  generatorModel: string
  indexQueue: IndexableRecord[]
  indexTextContent: string
  indexVisualContent?: string
}): void {
  const unitId = randomUUID()
  params.stmts.insertEvidence.run(
    unitId,
    params.source.courseId,
    params.source.id,
    params.primaryNodeId,
    params.kind,
    params.title,
    params.pageNumber,
    params.markdownText,
    params.visualDescription,
    params.rawNativeText,
    params.hasPuaChars ? 1 : 0,
    params.imageRelPath ?? null,
    params.generatorModel,
  )

  for (const nodeId of params.anchorNodeIds) {
    params.stmts.insertAnchor.run(
      randomUUID(),
      params.source.courseId,
      nodeId,
      params.source.id,
      'evidence',
      unitId,
      params.relation,
    )
  }

  params.indexQueue.push({
    courseId: params.source.courseId,
    unitId,
    unitType: 'evidence',
    codeHints: [],
    textContent: params.indexTextContent,
    ...(params.indexVisualContent !== undefined ? { visualContent: params.indexVisualContent } : {}),
  })
}

function buildBatchTreePrompt(
  source: typeof sources.$inferSelect,
  firstPage: number,
  lastPage: number,
  pageCount: number,
  existingOutline: readonly OutlineNodeEntry[],
  projection: PromptOutlineProjection,
): string {
  const promptOutline =
    existingOutline.length > promptOutlineFilterThreshold
      ? [...projection.olderHighLevel, ...projection.recentWindow]
      : existingOutline

  return [
    `你正在为大学课程资料《${source.title}》（类型: ${source.kind}）构建 PageIndex 层级语义目录树并逐页转录完整知识内容。`,
    `当前处理第 ${firstPage} 到第 ${lastPage} 页（全书/全资料共 ${pageCount} 页）。`,
    promptOutline.length > 0
      ? `已建立的前序目录树节点:\n${JSON.stringify(promptOutline)}`
      : '当前为起始页批次，请特别识别目录页（如有）并建立顶层章节节点。',
    '',
    '要求:',
    '1. 理工科资料若原生文字层中的数学/希腊符号（如 σ, τ, ε, ρ, α_0, Δ）损坏为 □，务必依据页面图像用标准 LaTeX ($...$ 或 $$...$$) 还原全部公式、下标、符号与适用条件；语言/文科/备考资料需完整保留核心句型模板、高频词汇搭配、真题或模拟题题干、范文与译文对照及解析要点。',
    '2. nodes 数组: 每项必须包含 {"tempId":"n1","existingNodeId":null,"parentTempId":null,"level":1,"kind":"chapter"|"section"|"concept"|"derivation"|"example","title":string,"summary":string,"keyFormulas":string[],"prerequisites":string[],"pageStart":number,"pageEnd":number}。仅输出本批新出现或需更新页码跨度(填 existingNodeId 并保留唯一 tempId)的节点；挂载到已有节点时把 parentTempId 设为该 existing id，挂载到本批新建节点时填其 tempId。level 1=章/大专题, 2=节/题型, 3=核心概念/定理/句型模板/例题。keyFormulas 字段在理工科填核心公式、在语言/人文学科填核心句型或规则模板。',
    '3. pages 数组: 每项必须包含 {"pageNumber":number,"nodeTempId":string|null,"title":string,"markdownText":string,"visualDescription":string}。必须严格覆盖本批每一页并填写非空 title 与完整 markdownText；有图示、表格或版面结构时，在 visualDescription 中详述所有图示（受力图、坐标系、曲线趋势、几何标注尺寸、表格或作文评分结构图）。',
    '4. 仅输出符合上述字段名的严格 JSON 对象 {"nodes":[...],"pages":[...]}。',
  ].join('\n')
}

function persistBatchOutlineNodes(params: {
  stmts: TreeStatements
  source: typeof sources.$inferSelect
  pageCount: number
  batchNodes: z.infer<typeof batchTreeSchema>['nodes']
  tempIdToDbId: Map<string, string>
  existingOutline: OutlineNodeEntry[]
  promptProjection: PromptOutlineProjection
  existingOutlineById: Map<string, OutlineNodeEntry>
  indexQueue: IndexableRecord[]
  orderCounter: number
}): number {
  let orderCounter = params.orderCounter
  const now = new Date().toISOString()

  for (const node of params.batchNodes) {
    const clampedStart = Math.max(1, Math.min(params.pageCount, node.pageStart))
    const clampedEnd = Math.max(clampedStart, Math.min(params.pageCount, node.pageEnd))
    const nodeTempKey = hasText(node.tempId)
      ? node.tempId
      : hasText(node.existingNodeId)
        ? node.existingNodeId
        : randomUUID()
    const existingNode = hasText(node.existingNodeId) ? params.existingOutlineById.get(node.existingNodeId) : undefined
    if (existingNode) {
      params.tempIdToDbId.set(nodeTempKey, existingNode.id)
      const updatedEnd = Math.max(existingNode.pageEnd ?? clampedEnd, clampedEnd)
      existingNode.pageEnd = updatedEnd
      if (node.summary) {
        params.stmts.updateNodeSpanAndSummary.run(updatedEnd, node.summary, existingNode.id)
      } else {
        params.stmts.updateNodeSpan.run(updatedEnd, existingNode.id)
      }
      continue
    }

    const dbNodeId = randomUUID()
    params.tempIdToDbId.set(nodeTempKey, dbNodeId)
    const resolvedParentId = resolveOutlineNodeId(node.parentTempId, params.tempIdToDbId, params.existingOutlineById)
    const nodeTitle = hasText(node.title) ? node.title : `第 ${clampedStart} 页节点`

    orderCounter += 1
    params.stmts.insertNode.run(
      dbNodeId,
      params.source.courseId,
      params.source.id,
      resolvedParentId,
      orderCounter,
      node.level,
      node.kind,
      nodeTitle,
      node.summary,
      JSON.stringify(node.keyFormulas),
      JSON.stringify(node.prerequisites),
      clampedStart,
      clampedEnd,
    )

    params.stmts.insertMastery.run(randomUUID(), params.source.courseId, dbNodeId, 'unseen', 0, 0, now)

    const entry: OutlineNodeEntry = {
      id: dbNodeId,
      parentId: resolvedParentId,
      level: node.level,
      kind: node.kind,
      title: nodeTitle,
      pageStart: clampedStart,
      pageEnd: clampedEnd,
    }
    pushPromptOutlineEntry(params.promptProjection, params.existingOutline, entry)
    params.existingOutlineById.set(dbNodeId, entry)

    params.indexQueue.push({
      courseId: params.source.courseId,
      unitId: dbNodeId,
      unitType: 'node',
      codeHints: [],
      textContent: `${nodeTitle}\n${node.summary}\n${node.keyFormulas.join('\n')}`,
    })
  }

  return orderCounter
}

function persistBatchPages(params: {
  stmts: TreeStatements
  dataDir: string
  source: typeof sources.$inferSelect
  batch: Array<{ pageNumber: number; pngPath: string }>
  batchPages: z.infer<typeof batchTreeSchema>['pages']
  nativeTexts: readonly string[]
  tempIdToDbId: ReadonlyMap<string, string>
  existingOutline: readonly OutlineNodeEntry[]
  existingOutlineById: ReadonlyMap<string, OutlineNodeEntry>
  pageRelation: string
  modelUsed: string
  indexQueue: IndexableRecord[]
}): void {
  const pageByNum = new Map(params.batch.map(p => [p.pageNumber, p]))
  const coveredPages = new Set<number>()
  let lastResolvedNodeId: string | null = params.existingOutline.at(-1)?.id ?? null

  for (const pageOut of params.batchPages) {
    const rendered = pageByNum.get(pageOut.pageNumber)
    if (!rendered || coveredPages.has(pageOut.pageNumber)) {
      continue
    }
    coveredPages.add(pageOut.pageNumber)
    const pageTitle = hasText(pageOut.title) ? pageOut.title : `第 ${pageOut.pageNumber} 页`
    const rawNative = params.nativeTexts[pageOut.pageNumber - 1] ?? ''
    const resolvedNodeId = resolveOutlineNodeId(pageOut.nodeTempId, params.tempIdToDbId, params.existingOutlineById)
    if (hasText(resolvedNodeId)) {
      lastResolvedNodeId = resolvedNodeId
    }

    persistEvidenceWithAnchors({
      stmts: params.stmts,
      source: params.source,
      primaryNodeId: resolvedNodeId,
      anchorNodeIds: hasText(resolvedNodeId) ? [resolvedNodeId] : [],
      relation: params.pageRelation,
      kind: 'page',
      title: pageTitle,
      pageNumber: pageOut.pageNumber,
      markdownText: pageOut.markdownText,
      visualDescription: pageOut.visualDescription,
      rawNativeText: rawNative,
      hasPuaChars: containsPuaChars(rawNative),
      imageRelPath: path.relative(params.dataDir, rendered.pngPath),
      generatorModel: params.modelUsed,
      indexQueue: params.indexQueue,
      indexTextContent: `${params.source.title} P${pageOut.pageNumber} ${pageTitle}\n${pageOut.markdownText}`,
      indexVisualContent: pageOut.visualDescription ? `${pageTitle}\n${pageOut.visualDescription}` : '',
    })
  }

  // Backfill any page omitted by the VLM response so every page remains inspectable and indexed
  for (const rendered of params.batch) {
    if (coveredPages.has(rendered.pageNumber)) {
      continue
    }
    const rawNative = params.nativeTexts[rendered.pageNumber - 1] ?? ''
    const sanitized = sanitizeNativeText(rawNative)
    const fallbackTitle = `第 ${rendered.pageNumber} 页`
    persistEvidenceWithAnchors({
      stmts: params.stmts,
      source: params.source,
      primaryNodeId: lastResolvedNodeId,
      anchorNodeIds: hasText(lastResolvedNodeId) ? [lastResolvedNodeId] : [],
      relation: params.pageRelation,
      kind: 'page',
      title: fallbackTitle,
      pageNumber: rendered.pageNumber,
      markdownText: sanitized,
      visualDescription: '',
      rawNativeText: rawNative,
      hasPuaChars: containsPuaChars(rawNative),
      imageRelPath: path.relative(params.dataDir, rendered.pngPath),
      generatorModel: `${params.modelUsed}:fallback`,
      indexQueue: params.indexQueue,
      indexTextContent: `${params.source.title} P${rendered.pageNumber} ${fallbackTitle}\n${sanitized}`,
    })
  }
}

async function ingestPdfTree(options: TreeIngestOptions, assetAbsPath: string): Promise<void> {
  const { database, gateway, source, onProgress, signal } = options
  if (signal?.aborted) {
    throw new Error('PDF tree ingestion aborted')
  }
  onProgress?.(`读取 PDF 页数与原生文本: ${source.title}`)
  const pageCount = await getPdfPageCount(assetAbsPath, signal)
  const rendersDir = database.ensureSubdir(path.join('renders', source.id))
  onProgress?.(`渲染 ${pageCount} 页原图用于 PageIndex 视觉建树`)

  const { nativeTexts, renderedPages } = await extractAndRenderPdfPages(
    assetAbsPath,
    rendersDir,
    pageCount,
    150,
    signal,
  )

  const anyPua = nativeTexts.some(t => containsPuaChars(t))
  database.db.update(sources).set({ pageCount, puaWarning: anyPua }).where(eq(sources.id, source.id)).run()

  const stmts = prepareTreeStatements(database)
  const batchSize = pageCount > 40 ? 6 : 4
  const tempIdToDbId = new Map<string, string>()
  const existingOutline: OutlineNodeEntry[] = []
  const promptProjection: PromptOutlineProjection = { olderHighLevel: [], recentWindow: [] }
  const existingOutlineById = new Map<string, OutlineNodeEntry>()
  const indexQueue: IndexableRecord[] = []
  const pageRelation = source.kind === 'notes' ? 'note' : 'explains'
  let orderCounter = 0

  for (let start = 0; start < renderedPages.length; start += batchSize) {
    if (signal?.aborted) {
      throw new Error('PDF tree ingestion aborted')
    }
    const batch = renderedPages.slice(start, start + batchSize)
    const firstPage = batch[0]!.pageNumber
    const lastPage = batch[batch.length - 1]!.pageNumber
    onProgress?.(`PageIndex 视觉建树与内容解析: 第 ${firstPage}-${lastPage} / ${pageCount} 页`)

    const encodedImages = await Promise.all(batch.map(async page => encodeImageForGateway(page.pngPath, 1080)))
    const contentParts: ChatContentPart[] = [
      {
        type: 'text',
        text: buildBatchTreePrompt(source, firstPage, lastPage, pageCount, existingOutline, promptProjection),
      },
    ]

    for (let i = 0; i < batch.length; i += 1) {
      const page = batch[i]!
      const rawNative = nativeTexts[page.pageNumber - 1] ?? ''
      const sanitized = sanitizeNativeText(rawNative)
      contentParts.push({
        type: 'text',
        text: `--- 第 ${page.pageNumber} 页 (原生文本提示${containsPuaChars(rawNative) ? ', 含PUA乱码请以图片为准' : ''}) ---\n${sanitized.slice(0, 1200)}`,
      })
      contentParts.push({ type: 'image_url', image_url: { url: encodedImages[i]! } })
    }

    const { data, modelUsed } = await gateway.chatCompletionJson(
      {
        role: 'ingest',
        messages: [{ role: 'user', content: contentParts }],
        timeoutMs: 180_000,
        ...(signal ? { signal } : {}),
      },
      batchTreeSchema,
    )

    if (signal?.aborted) {
      throw new Error('PDF tree ingestion aborted')
    }

    const persistBatchTx = database.sqlite.transaction(() => {
      orderCounter = persistBatchOutlineNodes({
        stmts,
        source,
        pageCount,
        batchNodes: data.nodes,
        tempIdToDbId,
        existingOutline,
        promptProjection,
        existingOutlineById,
        indexQueue,
        orderCounter,
      })

      persistBatchPages({
        stmts,
        dataDir: database.dataDir,
        source,
        batch,
        batchPages: data.pages,
        nativeTexts,
        tempIdToDbId,
        existingOutline,
        existingOutlineById,
        pageRelation,
        modelUsed,
        indexQueue,
      })
    })

    persistBatchTx()
    for (const page of batch) {
      nativeTexts[page.pageNumber - 1] = ''
    }
  }

  onProgress?.(`正在建立全文与多模态向量索引 (${indexQueue.length} 单元)`)
  await indexCourseRecords(database, gateway, indexQueue, signal)
}

export async function ingestDocumentTree(options: TreeIngestOptions): Promise<void> {
  const { database, source, onProgress, signal } = options
  if (signal?.aborted) {
    throw new Error('Document ingestion aborted')
  }
  const assetAbsPath = resolveSafeChildPath(database.dataDir, source.assetRelPath)
  const ext = path.extname(assetAbsPath).toLowerCase()

  if (ext === '.md' || ext === '.txt') {
    onProgress?.(`解析 Markdown/文本笔记: ${source.title}`)
    await ingestParsedTextNotes(options, await readFile(assetAbsPath, 'utf8'))
    return
  }

  if (ext === '.html' || ext === '.htm') {
    onProgress?.(`解析 HTML 课程摘要: ${source.title}`)
    await ingestParsedTextNotes(options, extractHtmlNoteMarkdown(await readFile(assetAbsPath, 'utf8')))
    return
  }

  if (ext === '.docx') {
    onProgress?.(`解析 Word 文档结构与正文: ${source.title}`)
    const docxBuffer = await readFile(assetAbsPath)
    await ingestParsedTextNotes(options, extractDocxMarkdown(docxBuffer))
    return
  }

  if (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp') {
    await ingestImageNote(options, assetAbsPath)
    return
  }

  await ingestPdfTree(options, assetAbsPath)
}

function splitNoteBodyIntoChunks(text: string, maxChars = maxNoteChunkChars): string[] {
  const trimmed = text.trim()
  if (!hasText(trimmed)) {
    return []
  }
  if (trimmed.length <= maxChars) {
    return [trimmed]
  }

  const chunks: string[] = []
  let current = ''

  const appendUnits = (units: string[], joiner: string) => {
    for (const unit of units) {
      if (unit.length > maxChars) {
        if (hasText(current)) {
          chunks.push(current.trim())
          current = ''
        }
        for (let i = 0; i < unit.length; i += maxChars) {
          chunks.push(unit.slice(i, i + maxChars))
        }
        continue
      }
      const sepLen = hasText(current) ? joiner.length : 0
      if (hasText(current) && current.length + sepLen + unit.length > maxChars) {
        chunks.push(current.trim())
        current = unit
      } else {
        current = hasText(current) ? `${current}${joiner}${unit}` : unit
      }
    }
  }

  for (const rawPara of trimmed.split(/\n{2,}/)) {
    const para = rawPara.trim()
    if (!hasText(para)) {
      continue
    }
    if (para.length <= maxChars) {
      appendUnits([para], '\n\n')
      continue
    }
    const lines = para.split('\n').filter(l => hasText(l.trim()))
    if (lines.length > 1) {
      appendUnits(lines, '\n')
    } else {
      appendUnits(para.split(/(?<=[。！？；])/).filter(Boolean), '')
    }
  }
  if (hasText(current)) {
    chunks.push(current.trim())
  }
  return chunks
}

function parseMarkdownNoteBlocks(
  content: string,
  sourceTitle: string,
): Array<{ title: string; level: number; body: string }> {
  const blocks: Array<{ title: string; level: number; body: string }> = []
  let currentTitle = sourceTitle
  let currentLevel = 1
  const bodyLines: string[] = []

  const flush = () => {
    const text = bodyLines.join('\n').trim()
    bodyLines.length = 0
    if (!hasText(text)) {
      return
    }
    const parts = splitNoteBodyIntoChunks(text)
    for (let idx = 0; idx < parts.length; idx += 1) {
      const part = parts[idx]!
      const title = parts.length > 1 ? `${currentTitle} (${idx + 1}/${parts.length})` : currentTitle
      blocks.push({ title, level: currentLevel, body: part })
    }
  }

  let pos = 0
  while (pos <= content.length) {
    const nl = content.indexOf('\n', pos)
    const rawEnd = nl === -1 ? content.length : nl
    const lineEnd = rawEnd > pos && content.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd
    const line = content.slice(pos, lineEnd)
    const trimmed = line.trim()

    if (!/^#{4,6}\s+\*{0,2}文档部分内容由AI生成/.test(trimmed)) {
      const hashMatch = trimmed.match(/^(?:>\s*)?(#{1,3})\s+(\S.*)$/)
      if (hashMatch) {
        flush()
        currentLevel = hashMatch[1]!.length
        currentTitle = hashMatch[2]!.replace(/^\*\*(.+)\*\*$/, '$1').trim()
      } else {
        const timestampMatch = trimmed.match(/^\*\*(\d{1,2}:\d{2}(?::\d{2})?)\*\*$/)
        if (timestampMatch) {
          flush()
          currentLevel = 2
          currentTitle = `${sourceTitle} [${timestampMatch[1]!}]`
        } else {
          const speakerMatch = trimmed.match(/^\*\*(?:教师|发言人\d*)\s+(\d{1,2}:\d{2}(?::\d{2})?)\*\*$/)
          if (speakerMatch) {
            flush()
            currentLevel = 2
            currentTitle = `${sourceTitle} [${speakerMatch[1]!}]`
            bodyLines.push(trimmed)
          } else {
            bodyLines.push(line)
          }
        }
      }
    }

    if (nl === -1) {
      break
    }
    pos = nl + 1
  }
  flush()

  if (blocks.length === 0 && hasText(content.trim())) {
    const parts = splitNoteBodyIntoChunks(content.trim())
    for (let idx = 0; idx < parts.length; idx += 1) {
      const title = parts.length > 1 ? `${sourceTitle} (${idx + 1}/${parts.length})` : sourceTitle
      blocks.push({ title, level: 1, body: parts[idx]! })
    }
  }
  return blocks
}

async function ingestParsedTextNotes(options: TreeIngestOptions, content: string): Promise<void> {
  const { database, gateway, source, signal } = options
  if (signal?.aborted) {
    throw new Error('Note ingestion aborted')
  }
  const blocks = parseMarkdownNoteBlocks(content, source.title)
  const matchNodes = prepareCourseNodeMatcher(database, source.courseId)
  const existingCourseHasNodes = matchNodes !== undefined

  const preparedBlocks = blocks.map((block, idx) => {
    const order = idx + 1
    const matchedNodeIds = matchNodes
      ? matchNodes({
          keywords: [block.title],
          textSnippet: block.body,
          limit: 2,
        })
      : []

    let nodeId = matchedNodeIds[0] ?? null
    const createNode = !hasText(nodeId) && !existingCourseHasNodes
    if (createNode) {
      nodeId = randomUUID()
    }
    const anchorNodeIds = matchedNodeIds.length > 0 ? matchedNodeIds : hasText(nodeId) ? [nodeId] : []
    return { block, order, nodeId, createNode, anchorNodeIds }
  })

  const stmts = prepareTreeStatements(database)
  const indexQueue: IndexableRecord[] = []

  const persistNotesTx = database.sqlite.transaction(() => {
    database.db.update(sources).set({ pageCount: blocks.length }).where(eq(sources.id, source.id)).run()

    for (const item of preparedBlocks) {
      if (item.createNode && item.nodeId !== null) {
        stmts.insertNode.run(
          item.nodeId,
          source.courseId,
          source.id,
          null,
          item.order,
          item.block.level,
          'concept',
          item.block.title,
          item.block.body.slice(0, 200),
          '[]',
          '[]',
          null,
          null,
        )
      }

      persistEvidenceWithAnchors({
        stmts,
        source,
        primaryNodeId: item.nodeId,
        anchorNodeIds: item.anchorNodeIds,
        relation: 'note',
        kind: 'note_block',
        title: item.block.title,
        pageNumber: item.order,
        markdownText: item.block.body,
        visualDescription: '',
        rawNativeText: item.block.body,
        hasPuaChars: false,
        generatorModel: 'markdown-parser',
        indexQueue,
        indexTextContent: `${source.title} ${item.block.title}\n${item.block.body}`,
      })
    }
  })

  persistNotesTx()
  await indexCourseRecords(database, gateway, indexQueue, signal)
}

async function ingestImageNote(options: TreeIngestOptions, filePath: string): Promise<void> {
  const { database, gateway, source, onProgress, signal } = options
  if (signal?.aborted) {
    throw new Error('Image note ingestion aborted')
  }
  onProgress?.(`多模态识别图片笔记: ${source.title}`)
  const rendersDir = database.ensureSubdir(path.join('renders', source.id))
  const destPath = resolveSafeChildPath(rendersDir, `page-1${safeImageExtension(filePath)}`)
  await copyFile(filePath, destPath)

  const imgUrl = await encodeImageForGateway(destPath, 1600)
  const { data, modelUsed } = await gateway.chatCompletionJson(
    {
      role: 'ingest',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '请完整识别这份手写或截图课程笔记，还原所有中文批注与 LaTeX 公式，并描述其中的图解结构。仅输出 JSON: {"title": string, "markdownText": string, "visualDescription": string, "keywords": string[]}',
            },
            { type: 'image_url', image_url: { url: imgUrl } },
          ],
        },
      ],
      ...(signal ? { signal } : {}),
    },
    singleNoteImageSchema,
  )

  if (signal?.aborted) {
    throw new Error('Image note ingestion aborted')
  }

  const matchNodes = prepareCourseNodeMatcher(database, source.courseId)
  const matched = matchNodes
    ? matchNodes({
        keywords: data.keywords,
        textSnippet: data.markdownText,
        limit: 2,
      })
    : []

  const stmts = prepareTreeStatements(database)
  const indexQueue: IndexableRecord[] = []
  const persistImageTx = database.sqlite.transaction(() => {
    database.db.update(sources).set({ pageCount: 1 }).where(eq(sources.id, source.id)).run()
    persistEvidenceWithAnchors({
      stmts,
      source,
      primaryNodeId: matched[0] ?? null,
      anchorNodeIds: matched,
      relation: 'note',
      kind: 'page',
      title: data.title,
      pageNumber: 1,
      markdownText: data.markdownText,
      visualDescription: data.visualDescription,
      rawNativeText: '',
      hasPuaChars: false,
      imageRelPath: path.relative(database.dataDir, destPath),
      generatorModel: modelUsed,
      indexQueue,
      indexTextContent: `${source.title} ${data.title}\n${data.markdownText}`,
      indexVisualContent: data.visualDescription,
    })
  })

  persistImageTx()
  await indexCourseRecords(database, gateway, indexQueue, signal)
}
