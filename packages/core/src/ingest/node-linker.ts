import type { SourceKind } from '../config/settings.ts'
import type { AppDatabase, FtsUpsertEntry } from '../db/database.ts'
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { hasText } from '../config/settings.ts'
import { answerRecords, courseNodes, problems, sources } from '../db/schema.ts'
import { normalizeProblemCode, segmentForFts } from '../retrieval/tokenizer.ts'
import { buildFtsEntry } from './indexing.ts'

const chineseNumeralMap: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
  十一: 11,
  十二: 12,
  十三: 13,
  十四: 14,
  十五: 15,
}

const sourceKindPriority: Record<SourceKind, number> = {
  textbook: 1,
  slides: 2,
  notes: 3,
  homework: 4,
  exam: 5,
  answer_key: 6,
  audio: 7,
  video: 8,
}

export interface NodeAnchorRelation {
  id: string
  parentId: string | null
}

export interface NodeContentHints {
  codeHint?: string
  sourceTitle?: string
  keywords: string[]
  textSnippet: string
  limit?: number
}

export interface CourseTreeNodeMetrics {
  activeWeaknessCount: number
  problemCount: number
  anchoredEvidenceCount: number
}

const chinesePartNumbers = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']
const subPartPattern = /\([a-z0-9]+\)$/i
const zhNumericCollator = new Intl.Collator('zh-Hans-CN', { numeric: true })

function tokenizeTerms(text: string): string[] {
  return segmentForFts(text)
    .toLowerCase()
    .split(/\s+/)
    .filter(t => t.length >= 2)
}

export function matchAnswerCode(problemCode: string, answerCode: string): boolean {
  const normP = normalizeProblemCode(problemCode)
  const normA = normalizeProblemCode(answerCode)
  if (normP === normA) {
    return true
  }
  if (subPartPattern.test(normP) && subPartPattern.test(normA)) {
    return false
  }
  const baseP = normP.replace(subPartPattern, '')
  const baseA = normA.replace(subPartPattern, '')
  return Boolean(baseP && baseP === baseA)
}

export function createProblemLookupByCode<T extends { problemCode: string }>(
  records: readonly T[],
): (answerCode: string) => T[] {
  interface ProblemBucket {
    all: T[]
    noSubpart: T[]
    bySubpart: Map<string, T[]>
  }
  const buckets = new Map<string, ProblemBucket>()

  for (const record of records) {
    const norm = normalizeProblemCode(record.problemCode)
    const hasSubpart = subPartPattern.test(norm)
    const base = hasSubpart ? norm.replace(subPartPattern, '') : norm
    if (!base) {
      continue
    }
    let bucket = buckets.get(base)
    if (!bucket) {
      bucket = { all: [], noSubpart: [], bySubpart: new Map() }
      buckets.set(base, bucket)
    }
    bucket.all.push(record)
    if (hasSubpart) {
      const list = bucket.bySubpart.get(norm)
      if (list) {
        list.push(record)
      } else {
        bucket.bySubpart.set(norm, [record])
      }
    } else {
      bucket.noSubpart.push(record)
    }
  }

  return (answerCode: string): T[] => {
    const norm = normalizeProblemCode(answerCode)
    const hasSubpart = subPartPattern.test(norm)
    const base = hasSubpart ? norm.replace(subPartPattern, '') : norm
    if (!base) {
      return []
    }
    const bucket = buckets.get(base)
    if (!bucket) {
      return []
    }
    if (!hasSubpart) {
      return bucket.all
    }
    const exactSub = bucket.bySubpart.get(norm)
    if (!exactSub || exactSub.length === 0) {
      return bucket.noSubpart
    }
    if (bucket.noSubpart.length === 0) {
      return exactSub
    }
    return [...bucket.noSubpart, ...exactSub]
  }
}

export function buildAnswerLookupIndex<T extends { problemCode: string; normalizedCode?: string }>(
  records: readonly T[],
): (problemCode: string) => T[] {
  const byExactNorm = new Map<string, T[]>()
  const byNormalizedCode = new Map<string, T[]>()
  const byBaseCode = new Map<string, T[]>()

  const pushBucket = (map: Map<string, T[]>, key: string, item: T) => {
    if (!key) {
      return
    }
    const list = map.get(key)
    if (list) {
      list.push(item)
    } else {
      map.set(key, [item])
    }
  }

  for (const record of records) {
    const exactNorm = record.normalizedCode ?? normalizeProblemCode(record.problemCode)
    const computedNorm = normalizeProblemCode(record.problemCode)
    pushBucket(byExactNorm, exactNorm, record)
    pushBucket(byNormalizedCode, computedNorm, record)
    pushBucket(byBaseCode, computedNorm.replace(subPartPattern, ''), record)
  }

  return (problemCode: string): T[] => {
    const norm = normalizeProblemCode(problemCode)
    const exact = byExactNorm.get(norm)
    if (exact && exact.length > 0) {
      return exact
    }
    const base = norm.replace(subPartPattern, '')
    if (!base) {
      return []
    }
    if (subPartPattern.test(norm)) {
      return byNormalizedCode.get(base) ?? []
    }
    return byBaseCode.get(base) ?? []
  }
}

export function createMergedAnswerResolver<T extends { answerMarkdown: string }>(
  lookup: (problemCode: string) => T[],
): (problemCode: string) => string {
  const joinedCache = new Map<readonly T[], string>()
  return (problemCode: string): string => {
    const matches = lookup(problemCode)
    if (matches.length === 0) {
      return ''
    }
    let joined = joinedCache.get(matches)
    if (joined === undefined) {
      joined = matches.length === 1 ? matches[0]!.answerMarkdown : matches.map(m => m.answerMarkdown).join('\n\n')
      joinedCache.set(matches, joined)
    }
    return joined
  }
}

export function computeSubtreeIndex(orderedNodes: readonly NodeAnchorRelation[]): Map<string, Set<string>> {
  const childrenByParent = buildChildrenByParent(orderedNodes)
  const cache = new Map<string, Set<string>>()

  function collect(nodeId: string, visiting = new Set<string>()): Set<string> {
    const cached = cache.get(nodeId)
    if (cached) {
      return cached
    }
    const result = new Set<string>([nodeId])
    if (visiting.has(nodeId)) {
      return result
    }
    visiting.add(nodeId)
    for (const child of childrenByParent.get(nodeId) ?? []) {
      for (const descendantId of collect(child.id, visiting)) {
        result.add(descendantId)
      }
    }
    cache.set(nodeId, result)
    return result
  }

  for (const node of orderedNodes) {
    collect(node.id)
  }
  return cache
}

export function aggregateCourseTreeMetrics(params: {
  nodes: readonly NodeAnchorRelation[]
  weaknessCountByNodeId: ReadonlyMap<string, number>
  anchorCountByNodeId: ReadonlyMap<string, number>
  problemIndicesByNodeId: ReadonlyMap<string, readonly number[]>
}): Map<string, CourseTreeNodeMetrics> {
  const { nodes, weaknessCountByNodeId, anchorCountByNodeId, problemIndicesByNodeId } = params
  const metricsByNodeId = new Map<string, CourseTreeNodeMetrics>()
  if (nodes.length === 0) {
    return metricsByNodeId
  }

  const nodeIds = new Set(nodes.map(n => n.id))
  const childrenByParent = buildChildrenByParent(nodes, nodeIds)
  const treeChildrenByNodeId = new Map<string, string[]>()
  const visited = new Set<string>()
  const postorder: string[] = []

  const dfsStack: Array<{ nodeId: string; expanded: boolean }> = []
  const enqueueRoot = (rootId: string) => {
    if (visited.has(rootId)) {
      return
    }
    visited.add(rootId)
    dfsStack.push({ nodeId: rootId, expanded: false })
    while (dfsStack.length > 0) {
      const top = dfsStack[dfsStack.length - 1]!
      if (!top.expanded) {
        top.expanded = true
        const rawChildren = childrenByParent.get(top.nodeId)
        if (rawChildren && rawChildren.length > 0) {
          const acceptedChildren: string[] = []
          for (const child of rawChildren) {
            if (!visited.has(child.id)) {
              visited.add(child.id)
              acceptedChildren.push(child.id)
              dfsStack.push({ nodeId: child.id, expanded: false })
            }
          }
          if (acceptedChildren.length > 0) {
            treeChildrenByNodeId.set(top.nodeId, acceptedChildren)
          }
        }
      } else {
        dfsStack.pop()
        postorder.push(top.nodeId)
      }
    }
  }

  for (const root of childrenByParent.get('__root__') ?? []) {
    enqueueRoot(root.id)
  }
  for (const node of nodes) {
    enqueueRoot(node.id)
  }

  const problemSetByNodeId = new Map<string, Set<number>>()
  for (const nodeId of postorder) {
    let activeWeaknessCount = weaknessCountByNodeId.get(nodeId) ?? 0
    let anchoredEvidenceCount = anchorCountByNodeId.get(nodeId) ?? 0

    const ownProblems = problemIndicesByNodeId.get(nodeId)
    let mergedProblems = ownProblems && ownProblems.length > 0 ? new Set<number>(ownProblems) : undefined

    const children = treeChildrenByNodeId.get(nodeId)
    if (children) {
      for (const childId of children) {
        const childMetrics = metricsByNodeId.get(childId)!
        activeWeaknessCount += childMetrics.activeWeaknessCount
        anchoredEvidenceCount += childMetrics.anchoredEvidenceCount

        const childProblems = problemSetByNodeId.get(childId)
        if (childProblems) {
          problemSetByNodeId.delete(childId)
          if (!mergedProblems) {
            mergedProblems = childProblems
          } else if (childProblems.size > mergedProblems.size) {
            for (const idx of mergedProblems) {
              childProblems.add(idx)
            }
            mergedProblems = childProblems
          } else {
            for (const idx of childProblems) {
              mergedProblems.add(idx)
            }
          }
        }
      }
    }

    if (mergedProblems) {
      problemSetByNodeId.set(nodeId, mergedProblems)
    }
    metricsByNodeId.set(nodeId, {
      activeWeaknessCount,
      problemCount: mergedProblems ? mergedProblems.size : 0,
      anchoredEvidenceCount,
    })
  }

  return metricsByNodeId
}

function extractChapterNumber(text: string): number | undefined {
  const trimmed = text.trim()
  const numMatch = trimmed.match(/^(?:第\s*)?(\d+)\s*[章讲次\-.．、]/u)
  if (numMatch) {
    return Number(numMatch[1])
  }
  const namedMatch = trimmed.match(/^(?:材力|第)\s*(\d+)/u)
  if (namedMatch) {
    return Number(namedMatch[1])
  }
  const codeMatch = trimmed.match(/^(\d+)\s*[-–—.．]\s*\d+/u)
  if (codeMatch) {
    return Number(codeMatch[1])
  }
  const cnMatch = trimmed.match(/^(?:第\s*)?([一二三四五六七八九十]+)\s*[、.．章讲]/u)
  if (cnMatch) {
    return chineseNumeralMap[cnMatch[1]!]
  }
  return undefined
}

function extractSourceOrderKey(source: { kind: string; title: string; originalFilename: string; createdAt: string }): {
  kindRank: number
  chapter: number | undefined
  part: number
} {
  const kindRank = sourceKindPriority[source.kind as SourceKind] ?? 99
  const titleMatch = source.title.match(/^(?:材力|第)\s*(\d+)/u)
  const fallbackMatch = source.originalFilename.match(/^(?:材力|第)\s*(\d+)/u)
  const chapterToken = titleMatch?.[1] ?? fallbackMatch?.[1]
  const partMatch = source.title.match(/[-–](\d+)$/) ?? source.originalFilename.match(/[-–](\d+)\.[^.]+$/)
  return {
    kindRank,
    chapter: hasText(chapterToken) ? Number(chapterToken) : extractChapterNumber(source.title),
    part: partMatch ? Number(partMatch[1]) : 0,
  }
}

export function compareSourcesNaturally(
  a: { kind: string; title: string; originalFilename: string; createdAt: string },
  b: { kind: string; title: string; originalFilename: string; createdAt: string },
): number {
  const ka = extractSourceOrderKey(a)
  const kb = extractSourceOrderKey(b)
  if (ka.kindRank !== kb.kindRank) {
    return ka.kindRank - kb.kindRank
  }
  if (ka.chapter !== undefined && kb.chapter !== undefined && ka.chapter !== kb.chapter) {
    return ka.chapter - kb.chapter
  }
  if (ka.chapter !== undefined && kb.chapter === undefined) {
    return -1
  }
  if (ka.chapter === undefined && kb.chapter !== undefined) {
    return 1
  }
  if (ka.part !== kb.part) {
    return ka.part - kb.part
  }
  const titleCmp = zhNumericCollator.compare(a.title, b.title)
  return titleCmp !== 0 ? titleCmp : a.createdAt.localeCompare(b.createdAt)
}

function extractProblemChapterHint(codeHint?: string, sourceTitle?: string): number | undefined {
  if (hasText(codeHint)) {
    const numMatch = codeHint.trim().match(/^(?:习题|例题|题|题目|作业|Problem|Ex\.?)?\s*(\d+)\s*[-–—.．]/iu)
    if (numMatch) {
      return Number(numMatch[1])
    }
  }
  if (hasText(sourceTitle)) {
    const srcMatch = sourceTitle.match(/(?:第|材力)\s*(\d+)/u)
    if (srcMatch) {
      return Number(srcMatch[1])
    }
  }
  return hasText(codeHint) ? extractChapterNumber(codeHint) : undefined
}

export function orderCourseTreeNodes<T extends typeof courseNodes.$inferSelect>(
  rawNodes: T[],
  courseSources: Array<typeof sources.$inferSelect>,
): T[] {
  if (rawNodes.length === 0) {
    return []
  }

  const sortedSources = [...courseSources].sort(compareSourcesNaturally)
  const sourceRank = new Map(sortedSources.map((s, idx) => [s.id, idx]))
  const sourceById = new Map(sortedSources.map(s => [s.id, s]))

  const rawNodeIds = new Set(rawNodes.map(n => n.id))
  const childrenByParent = buildChildrenByParent(rawNodes, rawNodeIds)

  for (const bucket of childrenByParent.values()) {
    bucket.sort((a, b) => {
      const rankDiff = (sourceRank.get(a.sourceId ?? '') ?? 999) - (sourceRank.get(b.sourceId ?? '') ?? 999)
      return rankDiff !== 0 ? rankDiff : a.orderIndex - b.orderIndex
    })
  }

  const ordered: T[] = []
  const visited = new Set<string>()
  function appendSubtree(parentKey: string) {
    const children = childrenByParent.get(parentKey)
    if (!children) {
      return
    }
    for (const child of children) {
      if (visited.has(child.id)) {
        continue
      }
      visited.add(child.id)
      ordered.push(child)
      appendSubtree(child.id)
    }
  }
  appendSubtree('__root__')
  for (const node of rawNodes) {
    if (!visited.has(node.id)) {
      visited.add(node.id)
      ordered.push(node)
    }
  }

  const rootTitleCounts = new Map<string, Set<string>>()
  for (const node of ordered) {
    if (node.level !== 1 || !hasText(node.sourceId)) {
      continue
    }
    const key = node.title.trim()
    const set = rootTitleCounts.get(key) ?? new Set<string>()
    set.add(node.sourceId)
    rootTitleCounts.set(key, set)
  }

  const seenPartCount = new Map<string, number>()
  return ordered.map(node => {
    if (node.level !== 1 || !hasText(node.sourceId)) {
      return node
    }
    const key = node.title.trim()
    const sourcesWithTitle = rootTitleCounts.get(key)
    if (!sourcesWithTitle || sourcesWithTitle.size <= 1) {
      return node
    }
    const nextIndex = (seenPartCount.get(key) ?? 0) + 1
    seenPartCount.set(key, nextIndex)
    const src = sourceById.get(node.sourceId)
    const partMatch = src?.title.match(/[-–](\d+)$/)
    const partNumber = partMatch ? Number(partMatch[1]) : nextIndex
    const partLabel = chinesePartNumbers[partNumber - 1] ?? String(partNumber)
    return { ...node, title: `${node.title}（${partLabel}）` }
  })
}

export function collectSubtreeNodeIds(allNodes: readonly NodeAnchorRelation[], rootIds: Iterable<string>): Set<string> {
  const childrenByParent = buildChildrenByParent(allNodes)

  const collected = new Set<string>()
  const queue: string[] = []
  for (const id of rootIds) {
    if (hasText(id) && !collected.has(id)) {
      collected.add(id)
      queue.push(id)
    }
  }
  let head = 0
  while (head < queue.length) {
    const current = queue[head++]!
    for (const child of childrenByParent.get(current) ?? []) {
      if (!collected.has(child.id)) {
        collected.add(child.id)
        queue.push(child.id)
      }
    }
  }
  return collected
}

function buildChildrenByParent<T extends NodeAnchorRelation>(
  nodes: readonly T[],
  validParentIds?: ReadonlySet<string>,
): Map<string, T[]> {
  const childrenByParent = new Map<string, T[]>()
  for (const node of nodes) {
    const hasValidParent = hasText(node.parentId) && (!validParentIds || validParentIds.has(node.parentId))
    const parentKey = hasValidParent ? node.parentId! : '__root__'
    const bucket = childrenByParent.get(parentKey)
    if (bucket) {
      bucket.push(node)
    } else {
      childrenByParent.set(parentKey, [node])
    }
  }
  return childrenByParent
}

function extractProblemSortKey(
  problem: { origin: string; problemCode: string; sourceId: string | null },
  sourceTitleById: Map<string, string>,
): { originRank: number; chapter: number; number: number; subPart: string } {
  const originRank = problem.origin === 'corpus' ? 0 : 1
  const norm = normalizeProblemCode(problem.problemCode)
  const codeMatch = norm.match(/^(\d+)[-–—.](\d+)/)
  if (codeMatch) {
    return {
      originRank,
      chapter: Number(codeMatch[1]),
      number: Number(codeMatch[2]),
      subPart: norm.slice(codeMatch[0].length),
    }
  }
  const sourceTitle = hasText(problem.sourceId) ? sourceTitleById.get(problem.sourceId) : undefined
  const inferredChapter = extractProblemChapterHint(problem.problemCode, sourceTitle) ?? 999
  return {
    originRank,
    chapter: inferredChapter,
    number: 0,
    subPart: norm,
  }
}

export function compareProblemsNaturally(
  a: { origin: string; problemCode: string; sourceId: string | null; createdAt: string },
  b: { origin: string; problemCode: string; sourceId: string | null; createdAt: string },
  sourceTitleById: Map<string, string>,
): number {
  const ka = extractProblemSortKey(a, sourceTitleById)
  const kb = extractProblemSortKey(b, sourceTitleById)
  if (ka.originRank !== kb.originRank) {
    return ka.originRank - kb.originRank
  }
  if (ka.chapter !== kb.chapter) {
    return ka.chapter - kb.chapter
  }
  if (ka.number !== kb.number) {
    return ka.number - kb.number
  }
  const subCmp = zhNumericCollator.compare(ka.subPart, kb.subPart)
  if (subCmp !== 0) {
    return subCmp
  }
  const codeCmp = zhNumericCollator.compare(a.problemCode, b.problemCode)
  return codeCmp !== 0 ? codeCmp : a.createdAt.localeCompare(b.createdAt)
}

interface NodeMatcherRow {
  id: string
  parentId: string | null
  level: number
  orderIndex: number
  title: string
  summary: string
}

function createCourseNodeMatcher(allNodes: readonly NodeMatcherRow[]) {
  const chapterByNodeId = new Map<string, number | undefined>()
  const nodeById = new Map(allNodes.map(n => [n.id, n]))
  const visiting = new Set<string>()

  function resolveChapter(nodeId: string): number | undefined {
    if (chapterByNodeId.has(nodeId)) {
      return chapterByNodeId.get(nodeId)
    }
    if (visiting.has(nodeId)) {
      return undefined
    }
    const node = nodeById.get(nodeId)
    if (!node) {
      return undefined
    }
    visiting.add(nodeId)
    let resolved: number | undefined
    // Prefer the root chapter ancestor so sections like "1、引言" inherit their chapter instead of matching chapter 1
    if (hasText(node.parentId)) {
      resolved = resolveChapter(node.parentId)
    }
    if (resolved === undefined) {
      resolved = extractChapterNumber(node.title)
    }
    visiting.delete(nodeId)
    chapterByNodeId.set(nodeId, resolved)
    return resolved
  }

  const nodesByChapter = new Map<number, number[]>()
  const postingsByTerm = new Map<string, Array<{ nodeIdx: number; weight: number }>>()
  const nodeMeta = allNodes.map((node, nodeIdx) => {
    const chapter = resolveChapter(node.id)
    if (chapter !== undefined) {
      const chapBucket = nodesByChapter.get(chapter)
      if (chapBucket) {
        chapBucket.push(nodeIdx)
      } else {
        nodesByChapter.set(chapter, [nodeIdx])
      }
    }

    const termCounts = new Map<string, number>()
    for (const term of tokenizeTerms(`${node.title} ${node.summary}`)) {
      termCounts.set(term, (termCounts.get(term) ?? 0) + 1)
    }
    for (const [term, count] of termCounts) {
      let postings = postingsByTerm.get(term)
      if (!postings) {
        postings = []
        postingsByTerm.set(term, postings)
      }
      postings.push({ nodeIdx, weight: count * 2 })
    }

    return { nodeId: node.id, level: node.level, orderIndex: node.orderIndex }
  })

  const scores = new Float64Array(allNodes.length)
  const touchedIndices: number[] = []

  const isHigherRanked = (aIdx: number, bIdx: number): boolean => {
    const scoreDiff = scores[aIdx]! - scores[bIdx]!
    if (scoreDiff !== 0) {
      return scoreDiff > 0
    }
    const a = nodeMeta[aIdx]!
    const b = nodeMeta[bIdx]!
    if (a.level !== b.level) {
      return a.level > b.level
    }
    if (a.orderIndex !== b.orderIndex) {
      return a.orderIndex < b.orderIndex
    }
    return aIdx < bIdx
  }

  return (hints: NodeContentHints): string[] => {
    const limit = hints.limit ?? 3
    if (limit <= 0) {
      return []
    }

    const chapterHint = extractProblemChapterHint(hints.codeHint, hints.sourceTitle)
    const queryTerms = new Set(tokenizeTerms(`${hints.keywords.join(' ')} ${hints.textSnippet.slice(0, 400)}`))

    const addScore = (nodeIdx: number, delta: number) => {
      if (scores[nodeIdx] === 0) {
        touchedIndices.push(nodeIdx)
      }
      scores[nodeIdx] = scores[nodeIdx]! + delta
    }

    if (chapterHint !== undefined) {
      const chapNodes = nodesByChapter.get(chapterHint)
      if (chapNodes) {
        for (const nodeIdx of chapNodes) {
          addScore(nodeIdx, 6)
        }
      }
    }

    for (const term of queryTerms) {
      const postings = postingsByTerm.get(term)
      if (!postings) {
        continue
      }
      for (const posting of postings) {
        addScore(posting.nodeIdx, posting.weight)
      }
    }

    if (touchedIndices.length === 0) {
      return []
    }

    for (const nodeIdx of touchedIndices) {
      if (nodeMeta[nodeIdx]!.level >= 2) {
        scores[nodeIdx] = scores[nodeIdx]! + 0.5
      }
    }

    let selectedIds: string[]
    if (limit >= touchedIndices.length) {
      touchedIndices.sort((a, b) => (isHigherRanked(a, b) ? -1 : 1))
      selectedIds = touchedIndices.map(idx => nodeMeta[idx]!.nodeId)
    } else {
      const topIndices: number[] = []
      for (const idx of touchedIndices) {
        if (topIndices.length < limit || isHigherRanked(idx, topIndices[topIndices.length - 1]!)) {
          let insertAt = topIndices.length
          if (insertAt === limit) {
            insertAt -= 1
          }
          while (insertAt > 0 && isHigherRanked(idx, topIndices[insertAt - 1]!)) {
            topIndices[insertAt] = topIndices[insertAt - 1]!
            insertAt -= 1
          }
          topIndices[insertAt] = idx
        }
      }
      selectedIds = topIndices.map(idx => nodeMeta[idx]!.nodeId)
    }

    for (const idx of touchedIndices) {
      scores[idx] = 0
    }
    touchedIndices.length = 0
    return selectedIds
  }
}

export function prepareCourseNodeMatcher(
  database: AppDatabase,
  courseId: string,
): ((hints: NodeContentHints) => string[]) | undefined {
  const allNodes = database.db
    .select({
      id: courseNodes.id,
      parentId: courseNodes.parentId,
      level: courseNodes.level,
      orderIndex: courseNodes.orderIndex,
      title: courseNodes.title,
      summary: courseNodes.summary,
    })
    .from(courseNodes)
    .where(eq(courseNodes.courseId, courseId))
    .all()
  if (allNodes.length === 0) {
    return undefined
  }
  return createCourseNodeMatcher(allNodes)
}

export function matchCourseNodesForContent(database: AppDatabase, courseId: string, hints: NodeContentHints): string[] {
  const matcher = prepareCourseNodeMatcher(database, courseId)
  return matcher ? matcher(hints) : []
}

export function relinkCourseMaterials(
  database: AppDatabase,
  courseId: string,
): { relinkedProblems: number; linkedAnswers: number } {
  const corpusProblems = database.db
    .select({
      id: problems.id,
      sourceId: problems.sourceId,
      problemCode: problems.problemCode,
      nodeIdsJson: problems.nodeIdsJson,
      stemMarkdown: problems.stemMarkdown,
      visualDescription: problems.visualDescription,
      answerMarkdown: problems.answerMarkdown,
    })
    .from(problems)
    .where(and(eq(problems.courseId, courseId), eq(problems.origin, 'corpus')))
    .all()

  if (corpusProblems.length === 0) {
    return { relinkedProblems: 0, linkedAnswers: 0 }
  }

  const courseSources = database.db
    .select({ id: sources.id, title: sources.title })
    .from(sources)
    .where(eq(sources.courseId, courseId))
    .all()
  const sourceTitleById = new Map(courseSources.map(s => [s.id, s.title]))
  const matchNodes = prepareCourseNodeMatcher(database, courseId)
  const existingAnswers = database.db
    .select({
      problemCode: answerRecords.problemCode,
      normalizedCode: answerRecords.normalizedCode,
      answerMarkdown: answerRecords.answerMarkdown,
    })
    .from(answerRecords)
    .where(eq(answerRecords.courseId, courseId))
    .all()
  const resolveMergedAnswer = createMergedAnswerResolver(buildAnswerLookupIndex(existingAnswers))

  let relinkedProblems = 0
  let linkedAnswers = 0
  const ftsUpdates: FtsUpsertEntry[] = []
  const anchorResets: Array<{ problemId: string; sourceId: string | null; nodeIds: string[] }> = []
  const problemUpdates: Array<{
    problemId: string
    nodeIdsJson: string
    answerMarkdown: string | undefined
    nodesChanged: boolean
  }> = []

  for (const prob of corpusProblems) {
    const srcTitle = hasText(prob.sourceId) ? sourceTitleById.get(prob.sourceId) : undefined
    const matchedNodeIds = matchNodes
      ? matchNodes({
          codeHint: prob.problemCode,
          ...(srcTitle !== undefined ? { sourceTitle: srcTitle } : {}),
          keywords: [],
          textSnippet: `${prob.stemMarkdown} ${prob.visualDescription}`,
          limit: 2,
        })
      : []

    const mergedAnswer = resolveMergedAnswer(prob.problemCode)
    const nextNodeIdsJson = JSON.stringify(matchedNodeIds)
    const nodesChanged = prob.nodeIdsJson !== nextNodeIdsJson
    const answerChanged = hasText(mergedAnswer) && mergedAnswer !== prob.answerMarkdown

    if (nodesChanged) {
      relinkedProblems += 1
      anchorResets.push({ problemId: prob.id, sourceId: prob.sourceId, nodeIds: matchedNodeIds })
    }
    if (nodesChanged || answerChanged) {
      problemUpdates.push({
        problemId: prob.id,
        nodeIdsJson: nextNodeIdsJson,
        answerMarkdown: answerChanged ? mergedAnswer : undefined,
        nodesChanged,
      })
    }
    if (answerChanged) {
      linkedAnswers += 1
      const textContent = `题目 ${prob.problemCode} (${srcTitle ?? ''})\n${prob.stemMarkdown}\n${mergedAnswer}`
      ftsUpdates.push(
        buildFtsEntry({
          courseId,
          unitId: prob.id,
          unitType: 'problem',
          codeHints: [prob.problemCode, ...(srcTitle !== undefined ? [srcTitle] : [])],
          textContent,
          visualContent: prob.visualDescription,
        }),
      )
    }
  }

  if (problemUpdates.length > 0) {
    const deleteAnchorsStmt = database.sqlite.prepare(
      "DELETE FROM node_anchors WHERE unit_type = 'problem' AND unit_id = ?",
    )
    const insertAnchorStmt = database.sqlite.prepare(
      'INSERT INTO node_anchors(id, course_id, node_id, source_id, unit_type, unit_id, relation) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const updateProblemNodesStmt = database.sqlite.prepare('UPDATE problems SET node_ids_json = ? WHERE id = ?')
    const updateProblemAnswerStmt = database.sqlite.prepare('UPDATE problems SET answer_markdown = ? WHERE id = ?')
    const updateProblemFullStmt = database.sqlite.prepare(
      'UPDATE problems SET node_ids_json = ?, answer_markdown = ? WHERE id = ?',
    )

    const applyRelinkTx = database.sqlite.transaction(() => {
      for (const reset of anchorResets) {
        deleteAnchorsStmt.run(reset.problemId)
        if (hasText(reset.sourceId)) {
          for (const nodeId of reset.nodeIds) {
            insertAnchorStmt.run(randomUUID(), courseId, nodeId, reset.sourceId, 'problem', reset.problemId, 'exercise')
          }
        }
      }
      for (const upd of problemUpdates) {
        if (upd.nodesChanged && upd.answerMarkdown !== undefined) {
          updateProblemFullStmt.run(upd.nodeIdsJson, upd.answerMarkdown, upd.problemId)
        } else if (upd.answerMarkdown !== undefined) {
          updateProblemAnswerStmt.run(upd.answerMarkdown, upd.problemId)
        } else if (upd.nodesChanged) {
          updateProblemNodesStmt.run(upd.nodeIdsJson, upd.problemId)
        }
      }
    })

    applyRelinkTx()
  }

  database.upsertFtsBatch(ftsUpdates)

  return { relinkedProblems, linkedAnswers }
}
