import type { AppDatabase } from '../db/database.ts'
import type { ChatContentPart, ChatMessageInput } from '../gateway/client.ts'
import { asc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { chatMessages, courseNodes, sources } from '../db/schema.ts'
import { sliceRawAudioClip } from '../ingest/media.ts'
import { orderCourseTreeNodes } from '../ingest/node-linker.ts'
import { encodeImageForGateway } from '../ingest/pdf.ts'
import { resolveSafeRelPath, resolveSafeRenderedPagePath } from './paths.ts'

export type PersistedMediaDescriptor =
  | {
      kind: 'rendered_page'
      label: string
      sourceId: string
      pageNumber: number
      imageRelPath: string | null
      maxWidth: number
    }
  | {
      kind: 'problem_crop'
      label: string
      cropImageRelPath: string
      maxWidth: number
    }
  | {
      kind: 'audio_clip'
      label: string
      assetRelPath: string
      startSec: number
      endSec: number
    }

export type PersistedWireEntry =
  | { kind: 'message'; message: ChatMessageInput }
  | { kind: 'media_user'; introText: string; descriptors: PersistedMediaDescriptor[] }

type CachedMediaEntry =
  | { kind: 'image'; dataUrl: string; byteSize: number }
  | { kind: 'audio'; base64: string; format: 'wav' | 'mp3'; byteSize: number }

export const maxSkeletonSourcesChars = 4_000
export const maxSkeletonNodesChars = 12_000
const maxEpochChars = 160_000
const maxEpochMedia = 18

const maxCachedMediaEntries = 64
const maxCachedMediaBytes = 48 * 1024 * 1024
const mediaCache = new Map<string, CachedMediaEntry>()
let cachedMediaBytes = 0

const qaSystemPrompt = [
  '你是大学课程（预习/复习/答疑）的高密度学术 Agent。',
  '严格准则：',
  '1. 严禁角色扮演、寒暄、设问自答或复读废话，直接讲清概念边界、公式/规则适用条件、关键辨析与推导或写作翻译框架。',
  '2. 先查骨架再检索：先检查系统提示中的 [课程资料与章节骨架]；若目标资料、章节或页码已直接可见，立刻调用 searchCourseMaterials、lookupProblems 或 inspectOriginalPages，仅在需要下钻更深的三级子节点或公式摘要时再调用 browseCourseTree；需要核实公式符号、图形箭头、模板排版或位图题干时，务必调用 inspectOriginalPages 看原图；搜索到课堂录音/视频片段时，务必调用 listenRawAudioClip 直接听取原始音频再引述教师原话。',
  '3. 涉及任何数值或定量计算时，必须调用 verifyMathWithJs 验算，确保答案精准无误。',
  '4. 明确区分三类信息：使用小标题或清晰标记分开呈现「资料依据」「参考答案」（若有）「解析与思路」；数学公式用 LaTeX ($...$ / $$...$$)，语言/模板类精准保留原文例句与翻译要点。',
  '5. 严禁编造页码、题号或时间戳。只能对你通过工具实际读到的有效 ID 插入如下内联引用标记：',
  '   - 课件/教材页：[[cite:page:<sourceId>:<pageNumber>]]',
  '   - 题目：[[cite:problem:<problemId>]]',
  '   - 音视频片段：[[cite:media:<sourceId>:<startSec>-<endSec>]]',
  '6. 若所选资料中未包含某个结论或存在版本冲突，如实说明缺失与分歧，不要用通用常识伪装成课程原话。',
].join('\n')

const webSearchEnabledPrompt = [
  '7. 联网检索（webSearch）：课程内部问题仍以课程检索工具为主；仅当课程资料未覆盖、需要最新外部资料/论文/规范或用户明确要求联网检索时，再调用 webSearch 补充外部信息。',
  '8. 必须将外部网页结果与课程资料依据明确区分呈现，不得把外部网页结论混同为课程原话；引用网页来源时使用标准 Markdown 链接 [网页标题](https://...)，严禁对网页 URL 编造 [[cite:...]] 标记。',
].join('\n')

const webSearchDisabledPrompt =
  '7. 当前未开启实时联网检索（webSearch 不可用）。若用户明确要求实时联网查询或需要最新外部网页资料，请如实说明当前未开启联网检索，并提示用户前往「设置 -> 联网检索 (Exa)」填写 Exa API 密钥后即可启用。'

const persistedMediaDescriptorSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('rendered_page'),
    label: z.string(),
    sourceId: z.string(),
    pageNumber: z.number().int().min(1),
    imageRelPath: z.string().nullable(),
    maxWidth: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('problem_crop'),
    label: z.string(),
    cropImageRelPath: z.string(),
    maxWidth: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('audio_clip'),
    label: z.string(),
    assetRelPath: z.string(),
    startSec: z.number().finite().min(0),
    endSec: z.number().finite().min(0),
  }),
])

const toolCallSchema = z.object({
  id: z.string(),
  type: z.literal('function'),
  function: z.object({
    name: z.string(),
    arguments: z.string(),
  }),
})

const contentPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image_url'), image_url: z.object({ url: z.string() }) }),
  z.object({
    type: z.literal('input_audio'),
    input_audio: z.object({ data: z.string(), format: z.enum(['wav', 'mp3']) }),
  }),
])

const persistedWireEntrySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('message'),
    message: z.object({
      role: z.enum(['system', 'user', 'assistant', 'tool']),
      content: z.union([z.string(), z.array(contentPartSchema)]).nullable(),
      tool_calls: z.array(toolCallSchema).optional(),
      tool_call_id: z.string().optional(),
      reasoning_content: z.string().nullable().optional(),
    }),
  }),
  z.object({
    kind: z.literal('media_user'),
    introText: z.string(),
    descriptors: z.array(persistedMediaDescriptorSchema),
  }),
])

const persistedWireEntriesSchema = z.array(persistedWireEntrySchema)

function mediaCacheKey(dataDir: string, desc: PersistedMediaDescriptor): string {
  switch (desc.kind) {
    case 'rendered_page':
      return `${dataDir}\0rendered_page\0${desc.sourceId}\0${desc.pageNumber}\0${desc.imageRelPath ?? ''}\0${desc.maxWidth}`
    case 'problem_crop':
      return `${dataDir}\0problem_crop\0${desc.cropImageRelPath}\0${desc.maxWidth}`
    case 'audio_clip':
      return `${dataDir}\0audio_clip\0${desc.assetRelPath}\0${desc.startSec}\0${desc.endSec}`
  }
}

function readCachedMedia(dataDir: string, desc: PersistedMediaDescriptor): CachedMediaEntry | undefined {
  const key = mediaCacheKey(dataDir, desc)
  const entry = mediaCache.get(key)
  if (!entry) {
    return undefined
  }
  mediaCache.delete(key)
  mediaCache.set(key, entry)
  return entry
}

function writeCachedMedia(dataDir: string, desc: PersistedMediaDescriptor, entry: CachedMediaEntry): void {
  if (entry.byteSize > maxCachedMediaBytes) {
    return
  }
  const key = mediaCacheKey(dataDir, desc)
  const existing = mediaCache.get(key)
  if (existing) {
    cachedMediaBytes -= existing.byteSize
    mediaCache.delete(key)
  }
  while (
    (mediaCache.size >= maxCachedMediaEntries || cachedMediaBytes + entry.byteSize > maxCachedMediaBytes) &&
    mediaCache.size > 0
  ) {
    const first = mediaCache.entries().next()
    if (first.done) {
      break
    }
    const [oldestKey, oldest] = first.value
    cachedMediaBytes = Math.max(0, cachedMediaBytes - oldest.byteSize)
    mediaCache.delete(oldestKey)
  }
  mediaCache.set(key, entry)
  cachedMediaBytes += entry.byteSize
}

export function setCachedImageDataUrl(
  dataDir: string,
  desc: Extract<PersistedMediaDescriptor, { kind: 'rendered_page' | 'problem_crop' }>,
  dataUrl: string,
): void {
  writeCachedMedia(dataDir, desc, { kind: 'image', dataUrl, byteSize: dataUrl.length })
}

export function setCachedAudioClip(
  dataDir: string,
  desc: Extract<PersistedMediaDescriptor, { kind: 'audio_clip' }>,
  clip: { base64: string; format: 'wav' | 'mp3' },
): void {
  writeCachedMedia(dataDir, desc, {
    kind: 'audio',
    base64: clip.base64,
    format: clip.format,
    byteSize: clip.base64.length,
  })
}

function sanitizeLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim()
}

function joinLinesWithinBudget(lines: readonly string[], maxChars: number): string {
  const kept: string[] = []
  let total = 0
  for (const line of lines) {
    const added = kept.length > 0 ? line.length + 1 : line.length
    if (total + added > maxChars) {
      break
    }
    kept.push(line)
    total += added
  }
  return kept.join('\n')
}

function formatSourceDurationOrPages(source: typeof sources.$inferSelect): string {
  if (source.pageCount > 0) {
    return `${source.pageCount}页`
  }
  if (source.durationSec > 0) {
    return `${Math.round(source.durationSec)}秒`
  }
  return '-'
}

function formatNodeSkeletonSection(orderedNodes: ReadonlyArray<typeof courseNodes.$inferSelect>): string {
  const topLevelNodes = orderedNodes.filter(node => node.level <= 2)
  if (topLevelNodes.length === 0) {
    return ''
  }
  const allLines = topLevelNodes.map(
    node =>
      `- ${node.id} | L${node.level} | src=${node.sourceId ?? '-'} | p=${node.pageStart ?? '-'}-${node.pageEnd ?? '-'} | ${sanitizeLine(node.title)}`,
  )
  const full = allLines.join('\n')
  if (full.length <= maxSkeletonNodesChars) {
    return full
  }

  const selectedIndices = new Set<number>()
  let usedChars = 0
  const trySelect = (index: number): boolean => {
    const lineLen = allLines[index]!.length
    const added = selectedIndices.size > 0 ? lineLen + 1 : lineLen
    if (usedChars + added > maxSkeletonNodesChars) {
      return false
    }
    selectedIndices.add(index)
    usedChars += added
    return true
  }

  let allLevel1NodesFit = true
  for (let i = 0; i < topLevelNodes.length; i += 1) {
    if (topLevelNodes[i]!.level <= 1 && !trySelect(i)) {
      allLevel1NodesFit = false
      break
    }
  }
  if (allLevel1NodesFit) {
    for (let i = 0; i < topLevelNodes.length; i += 1) {
      if (topLevelNodes[i]!.level === 2 && !trySelect(i)) {
        break
      }
    }
  }

  return allLines.filter((_line, i) => selectedIndices.has(i)).join('\n')
}

export function buildQaSystemPrompt(
  database: AppDatabase,
  course: { id: string; name: string; term: string },
  enableWebSearch: boolean,
): string {
  const webSearchRules = enableWebSearch ? webSearchEnabledPrompt : webSearchDisabledPrompt
  const base = `${qaSystemPrompt}\n${webSearchRules}\n\n当前课程：${course.name} ${course.term}`.trim()

  const courseSources = database.db
    .select()
    .from(sources)
    .where(eq(sources.courseId, course.id))
    .orderBy(asc(sources.createdAt), asc(sources.id))
    .all()
  const rawNodes = database.db
    .select()
    .from(courseNodes)
    .where(eq(courseNodes.courseId, course.id))
    .orderBy(asc(courseNodes.orderIndex), asc(courseNodes.id))
    .all()
  const orderedNodes = orderCourseTreeNodes(rawNodes, courseSources)

  if (courseSources.length === 0 && orderedNodes.length === 0) {
    return base
  }

  const sections: string[] = []
  if (courseSources.length > 0) {
    const sourceLines = courseSources.map(
      source =>
        `- ${source.id} | ${source.kind} | ${sanitizeLine(source.title)} | ${formatSourceDurationOrPages(source)}`,
    )
    const formattedSources = joinLinesWithinBudget(sourceLines, maxSkeletonSourcesChars)
    if (formattedSources) {
      sections.push(`课程资料：\n${formattedSources}`)
    }
  }

  const formattedNodes = formatNodeSkeletonSection(orderedNodes)
  if (formattedNodes) {
    sections.push(`课程章节：\n${formattedNodes}`)
  }

  return sections.length > 0 ? `${base}\n\n[课程资料与章节骨架]\n${sections.join('\n\n')}` : base
}

export function stripReasoningContent(message: ChatMessageInput): ChatMessageInput {
  if (message.role !== 'assistant') {
    return message
  }
  return {
    role: 'assistant',
    content: message.content,
    ...(message.tool_calls !== undefined ? { tool_calls: message.tool_calls } : {}),
  }
}

function parseRowWireEntries(row: {
  role: string
  contentMarkdown: string
  wireMessagesJson: string
}): PersistedWireEntry[] {
  const fallback: PersistedWireEntry[] = [
    {
      kind: 'message',
      message: {
        role: row.role === 'assistant' ? 'assistant' : 'user',
        content: row.contentMarkdown,
      },
    },
  ]

  if (row.wireMessagesJson === '[]' || row.wireMessagesJson.trim() === '') {
    return fallback
  }

  let raw: unknown
  try {
    raw = JSON.parse(row.wireMessagesJson)
  } catch {
    return fallback
  }

  const parsed = persistedWireEntriesSchema.safeParse(raw)
  if (!parsed.success || parsed.data.length === 0) {
    return fallback
  }

  return parsed.data.map((entry): PersistedWireEntry => {
    if (entry.kind === 'media_user') {
      return {
        kind: 'media_user',
        introText: entry.introText,
        descriptors: entry.descriptors,
      }
    }
    const msg = entry.message
    return {
      kind: 'message',
      message: stripReasoningContent({
        role: msg.role,
        content: msg.content,
        ...(msg.tool_calls !== undefined ? { tool_calls: msg.tool_calls } : {}),
        ...(msg.tool_call_id !== undefined ? { tool_call_id: msg.tool_call_id } : {}),
      }),
    }
  })
}

function measureEntries(entries: readonly PersistedWireEntry[]): { chars: number; media: number } {
  let chars = 0
  let media = 0
  for (const entry of entries) {
    if (entry.kind === 'media_user') {
      chars += entry.introText.length
      for (const desc of entry.descriptors) {
        chars += desc.label.length
      }
      media += entry.descriptors.length
      continue
    }
    const content = entry.message.content
    if (typeof content === 'string') {
      chars += content.length
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part.type === 'text') {
          chars += part.text.length
        }
      }
    }
    if (entry.message.tool_calls) {
      chars += JSON.stringify(entry.message.tool_calls).length
    }
  }
  return { chars, media }
}

export function selectStickyEpochStart(
  sizes: ReadonlyArray<{ chars: number; media: number }>,
  limits: { maxChars?: number; maxMedia?: number } = {},
): number {
  const maxChars = limits.maxChars ?? maxEpochChars
  const maxMedia = limits.maxMedia ?? maxEpochMedia
  let epochStart = 0
  let epochChars = 0
  let epochMedia = 0

  for (let i = 0; i < sizes.length; i += 1) {
    const current = sizes[i]!
    epochChars += current.chars
    epochMedia += current.media

    if (i > epochStart && (epochChars > maxChars || epochMedia > maxMedia)) {
      const prev = sizes[i - 1]!
      const prevPairFits = prev.chars + current.chars <= maxChars && prev.media + current.media <= maxMedia
      epochStart = prevPairFits ? Math.max(epochStart + 1, i - 1) : i

      epochChars = 0
      epochMedia = 0
      for (let j = epochStart; j <= i; j += 1) {
        epochChars += sizes[j]!.chars
        epochMedia += sizes[j]!.media
      }
    }
  }

  return epochStart
}

function isEnoentError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function rehydrateMediaParts(
  database: AppDatabase,
  descriptors: readonly PersistedMediaDescriptor[],
  signal?: AbortSignal,
): Promise<ChatContentPart[]> {
  const parts: ChatContentPart[] = []
  for (const desc of descriptors) {
    signal?.throwIfAborted()
    const cached = readCachedMedia(database.dataDir, desc)
    if (cached) {
      if (cached.kind === 'image') {
        parts.push({ type: 'text', text: desc.label }, { type: 'image_url', image_url: { url: cached.dataUrl } })
      } else {
        parts.push(
          { type: 'text', text: desc.label },
          { type: 'input_audio', input_audio: { data: cached.base64, format: cached.format } },
        )
      }
      continue
    }

    const resolvedPath =
      desc.kind === 'rendered_page'
        ? resolveSafeRenderedPagePath(database.dataDir, desc.sourceId, desc.pageNumber, desc.imageRelPath)
        : resolveSafeRelPath(database.dataDir, desc.kind === 'problem_crop' ? desc.cropImageRelPath : desc.assetRelPath)
    if (resolvedPath === undefined) {
      parts.push({ type: 'text', text: `${desc.label} [原附件已移除]` })
      continue
    }

    try {
      if (desc.kind === 'audio_clip') {
        const clip = await sliceRawAudioClip({
          assetPath: resolvedPath,
          startSec: desc.startSec,
          endSec: desc.endSec,
          ...(signal ? { signal } : {}),
        })
        setCachedAudioClip(database.dataDir, desc, { base64: clip.base64, format: clip.format })
        parts.push(
          { type: 'text', text: desc.label },
          { type: 'input_audio', input_audio: { data: clip.base64, format: clip.format } },
        )
      } else {
        const dataUrl = await encodeImageForGateway(resolvedPath, desc.maxWidth)
        setCachedImageDataUrl(database.dataDir, desc, dataUrl)
        parts.push({ type: 'text', text: desc.label }, { type: 'image_url', image_url: { url: dataUrl } })
      }
    } catch (error) {
      signal?.throwIfAborted()
      if (isEnoentError(error)) {
        parts.push({ type: 'text', text: `${desc.label} [原附件已移除]` })
        continue
      }
      throw error
    }
  }
  return parts
}

export async function loadRehydratedHistory(
  database: AppDatabase,
  threadId: string,
  signal?: AbortSignal,
): Promise<ChatMessageInput[]> {
  const rows = database.db
    .select({
      role: chatMessages.role,
      contentMarkdown: chatMessages.contentMarkdown,
      wireMessagesJson: chatMessages.wireMessagesJson,
    })
    .from(chatMessages)
    .where(eq(chatMessages.threadId, threadId))
    .orderBy(asc(chatMessages.createdAt), asc(sql`rowid`))
    .all()

  const turns: Array<{ entries: PersistedWireEntry[]; chars: number; media: number }> = []
  let pendingUserEntries: PersistedWireEntry[] | undefined

  for (const row of rows) {
    if (row.role === 'user') {
      pendingUserEntries = parseRowWireEntries(row)
      continue
    }
    if (row.role === 'assistant' && pendingUserEntries) {
      const entries = [...pendingUserEntries, ...parseRowWireEntries(row)]
      const { chars, media } = measureEntries(entries)
      turns.push({ entries, chars, media })
      pendingUserEntries = undefined
    }
  }

  if (turns.length === 0) {
    return []
  }

  const epochStart = selectStickyEpochStart(turns)
  const historyMessages: ChatMessageInput[] = []
  for (let i = epochStart; i < turns.length; i += 1) {
    for (const entry of turns[i]!.entries) {
      if (entry.kind === 'message') {
        historyMessages.push(entry.message)
      } else {
        const mediaParts = await rehydrateMediaParts(database, entry.descriptors, signal)
        historyMessages.push({
          role: 'user',
          content: [{ type: 'text', text: entry.introText }, ...mediaParts],
        })
      }
    }
  }
  return historyMessages
}
