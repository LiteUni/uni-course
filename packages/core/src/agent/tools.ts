import type { AppDatabase } from '../db/database.ts'
import type { ChatContentPart, ChatToolDefinition, MagpieGateway } from '../gateway/client.ts'
import type { PersistedMediaDescriptor } from './transcript.ts'
import { Buffer } from 'node:buffer'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { hasText } from '../config/settings.ts'
import { parseStringArrayJson } from '../db/json.ts'
import { courseNodes, evidenceUnits, problems, sources } from '../db/schema.ts'
import { sliceRawAudioClip } from '../ingest/media.ts'
import { collectSubtreeNodeIds, compareProblemsNaturally, orderCourseTreeNodes } from '../ingest/node-linker.ts'
import { encodeImageForGateway } from '../ingest/pdf.ts'
import { hybridSearch } from '../retrieval/hybrid.ts'
import { normalizeProblemCode } from '../retrieval/tokenizer.ts'
import { exaSearchCategories, redactSecret, searchExaWeb } from './exa.ts'
import { verifyMathWithJsAsync } from './math-sandbox.ts'
import { resolveSafeRelPath, resolveSafeRenderedPagePath } from './paths.ts'
import { setCachedAudioClip, setCachedImageDataUrl } from './transcript.ts'

export interface AgentTraceStep {
  tool: string
  summary: string
}

export interface ToolRunContext {
  database: AppDatabase
  gateway: MagpieGateway
  courseId: string
  queuedMediaParts: ChatContentPart[]
  queuedMediaDescriptors?: PersistedMediaDescriptor[]
  remainingMediaParts?: number
  imageDataUrlCache?: Map<string, string>
  scopeSourceIds?: string[]
  onTrace?: (step: AgentTraceStep) => void
  signal?: AbortSignal
}

const maxToolArgsBytes = 64 * 1024
const maxToolOutputBytes = 48 * 1024
const maxCachedImages = 24
const maxCachedImageBytes = 16 * 1024 * 1024
const maxSearchQueryChars = 1000
const maxKeywordChars = 200
const maxSourceFilterCount = 50
const maxPagesPerInspect = 4
const maxAudioClipDurationSec = 60

interface ImageCacheState {
  order: string[]
  bytes: Map<string, number>
  totalBytes: number
}

const imageCacheStates = new WeakMap<Map<string, string>, ImageCacheState>()

export const qaToolDefinitions: ChatToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'browseCourseTree',
      description:
        '浏览课程的 PageIndex 层级章节目录树（含章节节点 ID、页码范围、核心公式和前置依赖），用于先确定知识位置再定向精查',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '可选筛选关键词，留空返回全课骨架树' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'searchCourseMaterials',
      description: '三路混合检索（PageIndex节点 + FTS5分词/题号 + sqlite-vec语义向量），定位课件页、课堂录音片段和习题',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number' },
          sourceIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspectOriginalPages',
      description:
        '读取指定资料 ID 与页码的高清原图进入多模态上下文（用于确认公式符号、受力图箭头、题目数据，每次最多 4 页）',
      parameters: {
        type: 'object',
        properties: {
          sourceId: { type: 'string' },
          pages: { type: 'array', items: { type: 'number' } },
        },
        required: ['sourceId', 'pages'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'listenRawAudioClip',
      description:
        '切取课堂录音或视频的指定时间段原始音频流直接送入模型听取（每次最多 60 秒，用于核实教师口述细节、口误纠正与重音强调）',
      parameters: {
        type: 'object',
        properties: {
          sourceId: { type: 'string' },
          startSec: { type: 'number' },
          endSec: { type: 'number' },
        },
        required: ['sourceId', 'startSec', 'endSec'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'lookupProblems',
      description: '按题号或章节节点 ID 检索结构化题库及已关联的参考答案',
      parameters: {
        type: 'object',
        properties: {
          problemCode: { type: 'string' },
          nodeId: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verifyMathWithJs',
      description:
        '在安全 JS 沙箱中执行数值方程与公式验算（内置 Math, assertClose, degToRad, radToDeg, record），确保推导与答案计算零错误',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: '纯数值计算的 JavaScript 函数体' },
        },
        required: ['code'],
      },
    },
  },
]

export const webSearchToolDefinition: ChatToolDefinition = {
  type: 'function',
  function: {
    name: 'webSearch',
    description:
      '使用 Exa 语义搜索引擎检索互联网学术资料、论文、技术文档与外部背景知识（当课程资料未覆盖或用户要求联网查询时调用）',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '清晰的检索查询词' },
        numResults: { type: 'number', minimum: 1, maximum: 8, description: '返回结果数量（1-8，默认 5）' },
        category: {
          type: 'string',
          enum: [...exaSearchCategories],
          description: '可选资料类别筛选',
        },
        includeDomains: {
          type: 'array',
          items: { type: 'string' },
          description: '可选限定域名列表',
        },
      },
      required: ['query'],
    },
  },
}

export function getQaToolDefinitions(options?: { enableWebSearch?: boolean }): ChatToolDefinition[] {
  return [...qaToolDefinitions, ...(options?.enableWebSearch === true ? [webSearchToolDefinition] : [])]
}

const inspectPagesArgsSchema = z.object({
  sourceId: z.string().trim().min(1),
  pages: z.array(z.number().int().min(1)).min(1).max(maxPagesPerInspect),
})

const listenAudioArgsSchema = z
  .object({
    sourceId: z.string().trim().min(1),
    startSec: z.number().finite().min(0),
    endSec: z.number().finite().min(0),
  })
  .refine(data => data.endSec > data.startSec, {
    message: 'endSec must be greater than startSec',
  })

const webSearchArgsSchema = z.object({
  query: z.string().trim().min(1).max(maxSearchQueryChars),
  numResults: z.number().int().min(1).max(8).optional(),
  category: z.enum(exaSearchCategories).optional(),
  includeDomains: z.array(z.string()).max(20).optional(),
})

function hasMediaSlot(ctx: ToolRunContext): boolean {
  return ctx.remainingMediaParts === undefined || ctx.remainingMediaParts >= 2
}

function consumeMediaSlot(ctx: ToolRunContext): boolean {
  if (!hasMediaSlot(ctx)) {
    return false
  }
  if (ctx.remainingMediaParts !== undefined) {
    ctx.remainingMediaParts -= 2
  }
  return true
}

function getImageCacheState(cache: Map<string, string>): ImageCacheState {
  let state = imageCacheStates.get(cache)
  if (!state) {
    state = { order: [], bytes: new Map(), totalBytes: 0 }
    imageCacheStates.set(cache, state)
  }
  return state
}

async function encodeImageCached(ctx: ToolRunContext, absPath: string, maxWidth: number): Promise<string> {
  const cache = ctx.imageDataUrlCache
  const key = `${absPath}:${maxWidth}`
  const cached = cache?.get(key)
  if (cached !== undefined) {
    if (cache) {
      // Track recency separately so cache hits avoid extra Map.set calls
      const state = getImageCacheState(cache)
      const idx = state.order.indexOf(key)
      if (idx !== -1) {
        state.order.splice(idx, 1)
        state.order.push(key)
      }
    }
    return cached
  }
  const dataUrl = await encodeImageForGateway(absPath, maxWidth)
  if (cache) {
    const entryBytes = dataUrl.length
    if (entryBytes <= maxCachedImageBytes) {
      const state = getImageCacheState(cache)
      while (
        (cache.size >= maxCachedImages || state.totalBytes + entryBytes > maxCachedImageBytes) &&
        state.order.length > 0
      ) {
        const oldestKey = state.order.shift()!
        const oldestBytes = state.bytes.get(oldestKey) ?? 0
        state.bytes.delete(oldestKey)
        state.totalBytes = Math.max(0, state.totalBytes - oldestBytes)
        cache.delete(oldestKey)
      }
      cache.set(key, dataUrl)
      state.order.push(key)
      state.bytes.set(key, entryBytes)
      state.totalBytes += entryBytes
    }
  }
  return dataUrl
}

function serializeBoundedArrayJson(items: readonly unknown[]): string {
  if (items.length === 0) {
    return '[]'
  }
  let totalBytes = 2
  const fragments: string[] = []
  for (const item of items) {
    const encoded = JSON.stringify(item)
    const itemBytes = Buffer.byteLength(encoded, 'utf8') + (fragments.length > 0 ? 1 : 0)
    if (totalBytes + itemBytes > maxToolOutputBytes) {
      break
    }
    fragments.push(encoded)
    totalBytes += itemBytes
  }
  return `[${fragments.join(',')}]`
}

function runBrowseCourseTree(ctx: ToolRunContext, args: Record<string, unknown>): string {
  const keyword =
    typeof args['keyword'] === 'string' ? args['keyword'].trim().slice(0, maxKeywordChars).toLowerCase() : ''
  const scopeSet = ctx.scopeSourceIds && ctx.scopeSourceIds.length > 0 ? new Set(ctx.scopeSourceIds) : undefined

  const rawNodes = ctx.database.db.select().from(courseNodes).where(eq(courseNodes.courseId, ctx.courseId)).all()
  const scopedNodes = scopeSet ? rawNodes.filter(n => hasText(n.sourceId) && scopeSet.has(n.sourceId)) : rawNodes
  const courseSources = ctx.database.db.select().from(sources).where(eq(sources.courseId, ctx.courseId)).all()
  const scopedSources = scopeSet ? courseSources.filter(s => scopeSet.has(s.id)) : courseSources
  const orderedNodes = orderCourseTreeNodes(scopedNodes, scopedSources)

  const sourceTitleById = new Map(scopedSources.map(s => [s.id, s.title]))
  const sourceTitleLowerById = keyword ? new Map(scopedSources.map(s => [s.id, s.title.toLowerCase()])) : undefined
  const childCountByParent = new Map<string, number>()
  for (const node of orderedNodes) {
    if (hasText(node.parentId)) {
      childCountByParent.set(node.parentId, (childCountByParent.get(node.parentId) ?? 0) + 1)
    }
  }

  const selected: typeof orderedNodes = []
  if (keyword) {
    for (const n of orderedNodes) {
      const srcTitleLower = hasText(n.sourceId) ? (sourceTitleLowerById?.get(n.sourceId) ?? '') : ''
      if (
        n.title.toLowerCase().includes(keyword) ||
        n.summary.toLowerCase().includes(keyword) ||
        n.keyFormulasJson.toLowerCase().includes(keyword) ||
        srcTitleLower.includes(keyword)
      ) {
        selected.push(n)
        if (selected.length >= 120) {
          break
        }
      }
    }
  } else if (orderedNodes.length > 80) {
    for (const n of orderedNodes) {
      if (n.level <= 2) {
        selected.push(n)
        if (selected.length >= 120) {
          break
        }
      }
    }
  } else {
    for (const n of orderedNodes) {
      selected.push(n)
      if (selected.length >= 120) {
        break
      }
    }
  }

  const payload = selected.map(n => ({
    nodeId: n.id,
    parentId: n.parentId,
    sourceId: n.sourceId,
    sourceTitle: hasText(n.sourceId) ? (sourceTitleById.get(n.sourceId) ?? '') : '',
    level: n.level,
    kind: n.kind,
    title: n.title,
    summary: n.summary.slice(0, 300),
    keyFormulas: parseStringArrayJson(n.keyFormulasJson),
    childCount: childCountByParent.get(n.id) ?? 0,
    pageStart: n.pageStart,
    pageEnd: n.pageEnd,
  }))

  ctx.onTrace?.({
    tool: 'browseCourseTree',
    summary: `浏览 PageIndex 章节树（返回 ${payload.length} / ${orderedNodes.length} 个节点）`,
  })

  return serializeBoundedArrayJson(payload)
}

async function runSearchCourseMaterials(ctx: ToolRunContext, args: Record<string, unknown>): Promise<string> {
  const query = typeof args['query'] === 'string' ? args['query'].trim().slice(0, maxSearchQueryChars) : ''
  const rawLimit = typeof args['limit'] === 'number' && Number.isFinite(args['limit']) ? Math.trunc(args['limit']) : 8
  const limit = Math.min(16, Math.max(1, rawLimit))
  const requestedSourceIds = Array.isArray(args['sourceIds'])
    ? args['sourceIds'].filter((x): x is string => typeof x === 'string' && hasText(x)).slice(0, maxSourceFilterCount)
    : undefined

  let effectiveSourceIds = requestedSourceIds
  if (ctx.scopeSourceIds && ctx.scopeSourceIds.length > 0) {
    const scopeSet = new Set(ctx.scopeSourceIds)
    effectiveSourceIds =
      requestedSourceIds && requestedSourceIds.length > 0
        ? requestedSourceIds.filter(id => scopeSet.has(id))
        : ctx.scopeSourceIds
    if (effectiveSourceIds.length === 0) {
      ctx.onTrace?.({
        tool: 'searchCourseMaterials',
        summary: `检索“${query}”，命中 0 条多模态证据`,
      })
      return '[]'
    }
  }

  const hits = await hybridSearch(ctx.database, ctx.gateway, {
    courseId: ctx.courseId,
    query,
    limit,
    ...(effectiveSourceIds ? { sourceIds: effectiveSourceIds } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  })

  ctx.onTrace?.({
    tool: 'searchCourseMaterials',
    summary: `检索“${query}”，命中 ${hits.length} 条多模态证据`,
  })

  return serializeBoundedArrayJson(hits)
}

async function runInspectOriginalPages(ctx: ToolRunContext, args: Record<string, unknown>): Promise<string> {
  const parsedResult = inspectPagesArgsSchema.safeParse(args)
  if (!parsedResult.success) {
    return JSON.stringify({ error: `Invalid arguments for inspectOriginalPages: ${parsedResult.error.message}` })
  }
  const parsed = parsedResult.data
  if (/[/\\]/.test(parsed.sourceId) || parsed.sourceId.includes('..')) {
    return JSON.stringify({ error: `Invalid sourceId: ${parsed.sourceId}` })
  }
  const src = ctx.database.db.select().from(sources).where(eq(sources.id, parsed.sourceId)).get()
  if (!src || src.courseId !== ctx.courseId) {
    return JSON.stringify({ error: `未找到资料 ${parsed.sourceId}` })
  }
  if (ctx.scopeSourceIds && ctx.scopeSourceIds.length > 0 && !ctx.scopeSourceIds.includes(src.id)) {
    return JSON.stringify({ error: `资料 ${parsed.sourceId} 不在当前限定范围内` })
  }

  const targetPages = [...new Set(parsed.pages)].slice(0, maxPagesPerInspect)
  const pageEvidenceRows = ctx.database.db
    .select({
      pageNumber: evidenceUnits.pageNumber,
      markdownText: evidenceUnits.markdownText,
      hasPuaChars: evidenceUnits.hasPuaChars,
      imageRelPath: evidenceUnits.imageRelPath,
    })
    .from(evidenceUnits)
    .where(and(eq(evidenceUnits.sourceId, src.id), inArray(evidenceUnits.pageNumber, targetPages)))
    .all()
  const evidenceByPage = new Map(pageEvidenceRows.map(u => [u.pageNumber, u]))

  const loadedPages: Array<{ pageNumber: number; markdownText: string; hasPuaChars: boolean }> = []
  let attachedImageCount = 0
  for (const pageNum of targetPages) {
    ctx.signal?.throwIfAborted()
    const ev = evidenceByPage.get(pageNum)
    if (hasMediaSlot(ctx)) {
      const resolvedPath = resolveSafeRenderedPagePath(ctx.database.dataDir, src.id, pageNum, ev?.imageRelPath)
      if (resolvedPath !== undefined && consumeMediaSlot(ctx)) {
        const dataUrl = await encodeImageCached(ctx, resolvedPath, 1500)
        const label = `[高清原图] 来源《${src.title}》(sourceId=${src.id}) 第 ${pageNum} 页:`
        const descriptor: PersistedMediaDescriptor = {
          kind: 'rendered_page',
          label,
          sourceId: src.id,
          pageNumber: pageNum,
          imageRelPath: ev?.imageRelPath ?? null,
          maxWidth: 1500,
        }
        setCachedImageDataUrl(ctx.database.dataDir, descriptor, dataUrl)
        ctx.queuedMediaParts.push({ type: 'text', text: label }, { type: 'image_url', image_url: { url: dataUrl } })
        ctx.queuedMediaDescriptors?.push(descriptor)
        attachedImageCount += 1
      }
    }

    loadedPages.push({
      pageNumber: pageNum,
      markdownText: (ev?.markdownText ?? '').slice(0, 4000),
      hasPuaChars: ev?.hasPuaChars ?? src.puaWarning,
    })
  }

  ctx.onTrace?.({
    tool: 'inspectOriginalPages',
    summary: `翻阅《${src.title}》第 ${targetPages.join(', ')} 页原图`,
  })

  return JSON.stringify({
    sourceId: src.id,
    sourceTitle: src.title,
    loadedPages,
    note:
      attachedImageCount > 0
        ? '原图已加入随后的多模态消息中，请直接观察公式符号和受力图细节'
        : '已返回页面文本摘要（未附带更多原图或附件配额已满）',
  })
}

async function runListenRawAudioClip(ctx: ToolRunContext, args: Record<string, unknown>): Promise<string> {
  const parsedResult = listenAudioArgsSchema.safeParse(args)
  if (!parsedResult.success) {
    return JSON.stringify({ error: `Invalid arguments for listenRawAudioClip: ${parsedResult.error.message}` })
  }
  const parsed = parsedResult.data
  const src = ctx.database.db.select().from(sources).where(eq(sources.id, parsed.sourceId)).get()
  if (!src || src.courseId !== ctx.courseId || (src.kind !== 'audio' && src.kind !== 'video')) {
    return JSON.stringify({ error: `未找到音视频资料 ${parsed.sourceId}` })
  }
  if (ctx.scopeSourceIds && ctx.scopeSourceIds.length > 0 && !ctx.scopeSourceIds.includes(src.id)) {
    return JSON.stringify({ error: `音视频资料 ${parsed.sourceId} 不在当前限定范围内` })
  }
  const absPath = resolveSafeRelPath(ctx.database.dataDir, src.assetRelPath)
  if (absPath === undefined) {
    return JSON.stringify({ error: `音视频文件路径无效或不存在: ${parsed.sourceId}` })
  }
  if (!consumeMediaSlot(ctx)) {
    return JSON.stringify({
      sourceId: src.id,
      sourceTitle: src.title,
      note: '当前会话多模态附件配额已满，未能附带原始音频切片',
    })
  }

  const clip = await sliceRawAudioClip({
    assetPath: absPath,
    startSec: parsed.startSec,
    endSec: parsed.endSec,
    maxDurationSec: maxAudioClipDurationSec,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  })

  const label = `[原始课堂音频片段] 来源《${src.title}》(sourceId=${src.id}) ${clip.actualStartSec.toFixed(1)}s - ${clip.actualEndSec.toFixed(1)}s:`
  const descriptor: PersistedMediaDescriptor = {
    kind: 'audio_clip',
    label,
    assetRelPath: src.assetRelPath,
    startSec: clip.actualStartSec,
    endSec: clip.actualEndSec,
  }
  setCachedAudioClip(ctx.database.dataDir, descriptor, { base64: clip.base64, format: clip.format })
  ctx.queuedMediaParts.push(
    { type: 'text', text: label },
    { type: 'input_audio', input_audio: { data: clip.base64, format: clip.format } },
  )
  ctx.queuedMediaDescriptors?.push(descriptor)

  ctx.onTrace?.({
    tool: 'listenRawAudioClip',
    summary: `切取《${src.title}》原始音频 ${Math.round(clip.actualStartSec)}s-${Math.round(clip.actualEndSec)}s 送入推理`,
  })

  return JSON.stringify({
    sourceId: src.id,
    sourceTitle: src.title,
    actualStartSec: clip.actualStartSec,
    actualEndSec: clip.actualEndSec,
    note: '原始音频切片已送入随后的多模态消息中，请直接倾听教师原话与纠错细节',
  })
}

async function runLookupProblems(ctx: ToolRunContext, args: Record<string, unknown>): Promise<string> {
  const code =
    typeof args['problemCode'] === 'string' ? normalizeProblemCode(args['problemCode'].slice(0, maxKeywordChars)) : ''
  const nodeId = typeof args['nodeId'] === 'string' ? args['nodeId'].trim() : ''
  const scopeSet = ctx.scopeSourceIds && ctx.scopeSourceIds.length > 0 ? new Set(ctx.scopeSourceIds) : undefined

  const whereCondition = scopeSet
    ? and(eq(problems.courseId, ctx.courseId), inArray(problems.sourceId, [...scopeSet]))
    : eq(problems.courseId, ctx.courseId)

  const probMetaRows = ctx.database.db
    .select({
      id: problems.id,
      sourceId: problems.sourceId,
      nodeIdsJson: problems.nodeIdsJson,
      origin: problems.origin,
      problemCode: problems.problemCode,
      createdAt: problems.createdAt,
    })
    .from(problems)
    .where(whereCondition)
    .all()

  const courseSources = ctx.database.db
    .select({ id: sources.id, title: sources.title })
    .from(sources)
    .where(eq(sources.courseId, ctx.courseId))
    .all()
  const sourceTitleById = new Map(courseSources.map(s => [s.id, s.title]))
  const targetNodeIds = hasText(nodeId)
    ? collectSubtreeNodeIds(
        ctx.database.db
          .select({ id: courseNodes.id, parentId: courseNodes.parentId })
          .from(courseNodes)
          .where(eq(courseNodes.courseId, ctx.courseId))
          .all(),
        [nodeId],
      )
    : undefined

  const matchedMeta = probMetaRows
    .filter(p => {
      if (code && !normalizeProblemCode(p.problemCode).includes(code)) {
        return false
      }
      if (targetNodeIds && !parseStringArrayJson(p.nodeIdsJson).some(id => targetNodeIds.has(id))) {
        return false
      }
      return true
    })
    .sort((a, b) => compareProblemsNaturally(a, b, sourceTitleById))

  const topMeta = matchedMeta.slice(0, 10)
  const topIds = topMeta.map(p => p.id)
  const topDetailRows =
    topIds.length > 0
      ? ctx.database.db
          .select({
            id: problems.id,
            pageNumber: problems.pageNumber,
            stemMarkdown: problems.stemMarkdown,
            visualDescription: problems.visualDescription,
            answerMarkdown: problems.answerMarkdown,
            cropImageRelPath: problems.cropImageRelPath,
          })
          .from(problems)
          .where(and(eq(problems.courseId, ctx.courseId), inArray(problems.id, topIds)))
          .all()
      : []
  const detailById = new Map(topDetailRows.map(d => [d.id, d]))
  const matched = topMeta.flatMap(m => {
    const detail = detailById.get(m.id)
    return detail ? [{ ...m, ...detail }] : []
  })

  for (const prob of matched.slice(0, 2)) {
    ctx.signal?.throwIfAborted()
    const cropAbs = resolveSafeRelPath(ctx.database.dataDir, prob.cropImageRelPath)
    if (cropAbs !== undefined) {
      if (!consumeMediaSlot(ctx)) {
        break
      }
      const url = await encodeImageCached(ctx, cropAbs, 1280)
      const label = `[题目原图] 习题 ${prob.problemCode} (problemId=${prob.id}):`
      const descriptor: PersistedMediaDescriptor = {
        kind: 'problem_crop',
        label,
        cropImageRelPath: prob.cropImageRelPath!,
        maxWidth: 1280,
      }
      setCachedImageDataUrl(ctx.database.dataDir, descriptor, url)
      ctx.queuedMediaParts.push({ type: 'text', text: label }, { type: 'image_url', image_url: { url } })
      ctx.queuedMediaDescriptors?.push(descriptor)
    }
  }

  ctx.onTrace?.({
    tool: 'lookupProblems',
    summary: `查找题库（命中 ${matchedMeta.length} 道题目）`,
  })

  return serializeBoundedArrayJson(
    matched.map(p => ({
      problemId: p.id,
      sourceId: p.sourceId,
      problemCode: p.problemCode,
      origin: p.origin,
      pageNumber: p.pageNumber,
      stemMarkdown: p.stemMarkdown.slice(0, 2000),
      visualDescription: p.visualDescription.slice(0, 1000),
      answerMarkdown: p.answerMarkdown.slice(0, 2000),
    })),
  )
}

async function runVerifyMath(ctx: ToolRunContext, args: Record<string, unknown>): Promise<string> {
  const code = typeof args['code'] === 'string' ? args['code'] : ''
  const result = await verifyMathWithJsAsync(code, ctx.signal ? { signal: ctx.signal } : undefined)
  ctx.onTrace?.({
    tool: 'verifyMathWithJs',
    summary: result.passed
      ? `数值验算通过: ${JSON.stringify(result.computed).slice(0, 80)}`
      : `数值验算报错: ${result.error}`,
  })
  return JSON.stringify(result)
}

async function runWebSearch(ctx: ToolRunContext, args: Record<string, unknown>): Promise<string> {
  const parsedResult = webSearchArgsSchema.safeParse(args)
  if (!parsedResult.success) {
    return JSON.stringify({ error: `Invalid arguments for webSearch: ${parsedResult.error.message}` })
  }
  const parsed = parsedResult.data
  const exaApiKey = ctx.database.getGatewaySettings().exaApiKey.trim()
  if (!hasText(exaApiKey)) {
    const msg = '未配置 Exa API 密钥，请在设置中填写 Exa API 密钥后再使用联网检索'
    ctx.onTrace?.({ tool: 'webSearch', summary: msg })
    return JSON.stringify({ error: msg })
  }

  try {
    const hits = await searchExaWeb({
      apiKey: exaApiKey,
      query: parsed.query,
      ...(parsed.numResults !== undefined ? { numResults: parsed.numResults } : {}),
      ...(parsed.category !== undefined ? { category: parsed.category } : {}),
      ...(parsed.includeDomains !== undefined ? { includeDomains: parsed.includeDomains } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
    ctx.onTrace?.({
      tool: 'webSearch',
      summary: `Exa 联网检索“${parsed.query}”，命中 ${hits.length} 条网页结果`,
    })
    return JSON.stringify({ query: parsed.query, results: hits })
  } catch (error) {
    ctx.signal?.throwIfAborted()
    const rawMsg = error instanceof Error ? error.message : String(error)
    const msg = redactSecret(rawMsg, exaApiKey)
    ctx.onTrace?.({
      tool: 'webSearch',
      summary: `Exa 联网检索失败: ${msg}`,
    })
    return JSON.stringify({ error: msg })
  }
}

const qaToolHandlers: Record<string, (ctx: ToolRunContext, args: Record<string, unknown>) => Promise<string> | string> =
  {
    browseCourseTree: runBrowseCourseTree,
    searchCourseMaterials: runSearchCourseMaterials,
    inspectOriginalPages: runInspectOriginalPages,
    listenRawAudioClip: runListenRawAudioClip,
    lookupProblems: runLookupProblems,
    verifyMathWithJs: runVerifyMath,
    webSearch: runWebSearch,
  }

export async function executeQaTool(ctx: ToolRunContext, toolName: string, rawArgs: string): Promise<string> {
  ctx.signal?.throwIfAborted()

  if (Buffer.byteLength(rawArgs, 'utf8') > maxToolArgsBytes) {
    return JSON.stringify({ error: `Arguments for ${toolName} exceed maximum size` })
  }

  let args: Record<string, unknown> = {}
  try {
    const parsed: unknown = rawArgs.trim() ? JSON.parse(rawArgs) : {}
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return JSON.stringify({ error: `Invalid JSON arguments for ${toolName}: expected object` })
    }
    args = parsed as Record<string, unknown>
  } catch (error) {
    return JSON.stringify({
      error: `Invalid JSON arguments for ${toolName}: ${error instanceof Error ? error.message : String(error)}`,
    })
  }

  if (!Object.hasOwn(qaToolHandlers, toolName)) {
    return JSON.stringify({ error: `Unknown tool: ${toolName}` })
  }
  const handler = qaToolHandlers[toolName]!
  const output = await handler(ctx, args)

  ctx.signal?.throwIfAborted()

  if (Buffer.byteLength(output, 'utf8') > maxToolOutputBytes) {
    return JSON.stringify({ error: `Tool ${toolName} output exceeds maximum size` })
  }
  return output
}
