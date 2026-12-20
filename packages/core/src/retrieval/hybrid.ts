import type { AppDatabase, IndexedUnitType } from '../db/database.ts'
import type { MagpieGateway } from '../gateway/client.ts'
import { eq, inArray } from 'drizzle-orm'
import { hasText } from '../config/settings.ts'
import { parseStringArrayJson } from '../db/json.ts'
import { courseNodes, evidenceUnits, problems, sources } from '../db/schema.ts'
import { buildFtsMatchQueryWithVariants, extractProblemCodeVariants, normalizeProblemCode } from './tokenizer.ts'

const rrfRankConstant = 60
const maxHybridLimit = 100

export interface HybridSearchOptions {
  courseId: string
  query: string
  limit?: number
  sourceIds?: string[]
  nodeIds?: string[]
  unitTypes?: IndexedUnitType[]
  signal?: AbortSignal
}

export interface HybridSearchHit {
  unitId: string
  unitType: IndexedUnitType
  courseId: string
  sourceId: string | null
  sourceTitle: string
  sourceKind: string
  nodeId: string | null
  nodeTitle: string
  nodeFormulas: string[]
  title: string
  snippet: string
  pageNumber: number | null
  timeStartSec: number | null
  timeEndSec: number | null
  problemCode: string | null
  answerMarkdown: string | null
  cropImageRelPath: string | null
  rrfScore: number
  channels: string[]
}

interface RankBucket {
  unitId: string
  unitType: IndexedUnitType
  score: number
  channels: Set<string>
}

function hydrateRankedHits(
  database: AppDatabase,
  filteredRanked: readonly RankBucket[],
  options: HybridSearchOptions,
  limit: number,
): HybridSearchHit[] {
  const sourceFilter = options.sourceIds && options.sourceIds.length > 0 ? new Set(options.sourceIds) : undefined
  const nodeFilter = options.nodeIds && options.nodeIds.length > 0 ? new Set(options.nodeIds) : undefined
  const hasFilters = sourceFilter !== undefined || nodeFilter !== undefined
  const batchSize = hasFilters ? Math.max(limit * 3, 24) : Math.max(limit + 4, 16)

  const hydrated: HybridSearchHit[] = []
  const nodeCache = new Map<
    string,
    {
      row: {
        id: string
        courseId: string
        sourceId: string | null
        title: string
        summary: string
        pageStart: number | null
        timeStartSec: number | null
        timeEndSec: number | null
      }
      formulas: string[]
    }
  >()
  const sourceCache = new Map<string, { id: string; title: string; kind: string }>()

  for (let offset = 0; offset < filteredRanked.length && hydrated.length < limit; offset += batchSize) {
    const batch = filteredRanked.slice(offset, offset + batchSize)
    const evidenceIds: string[] = []
    const problemIds: string[] = []
    const directNodeIds: string[] = []

    for (const item of batch) {
      if (item.unitType === 'evidence') {
        evidenceIds.push(item.unitId)
      } else if (item.unitType === 'problem') {
        problemIds.push(item.unitId)
      } else {
        directNodeIds.push(item.unitId)
      }
    }

    const evidenceRows =
      evidenceIds.length > 0
        ? database.db
            .select({
              id: evidenceUnits.id,
              courseId: evidenceUnits.courseId,
              sourceId: evidenceUnits.sourceId,
              nodeId: evidenceUnits.nodeId,
              title: evidenceUnits.title,
              markdownText: evidenceUnits.markdownText,
              visualDescription: evidenceUnits.visualDescription,
              pageNumber: evidenceUnits.pageNumber,
              timeStartSec: evidenceUnits.timeStartSec,
              timeEndSec: evidenceUnits.timeEndSec,
            })
            .from(evidenceUnits)
            .where(inArray(evidenceUnits.id, evidenceIds))
            .all()
        : []
    const evidenceMap = new Map(evidenceRows.map(e => [e.id, e]))

    const problemRows =
      problemIds.length > 0
        ? database.db
            .select({
              id: problems.id,
              courseId: problems.courseId,
              sourceId: problems.sourceId,
              nodeIdsJson: problems.nodeIdsJson,
              origin: problems.origin,
              problemCode: problems.problemCode,
              stemMarkdown: problems.stemMarkdown,
              visualDescription: problems.visualDescription,
              answerMarkdown: problems.answerMarkdown,
              pageNumber: problems.pageNumber,
              cropImageRelPath: problems.cropImageRelPath,
            })
            .from(problems)
            .where(inArray(problems.id, problemIds))
            .all()
        : []
    const problemMap = new Map(problemRows.map(p => [p.id, { row: p, nodeIds: parseStringArrayJson(p.nodeIdsJson) }]))

    const neededNodeIds = new Set<string>()
    const neededSourceIds = new Set<string>()

    for (const nid of directNodeIds) {
      if (!nodeCache.has(nid)) {
        neededNodeIds.add(nid)
      }
    }
    for (const ev of evidenceRows) {
      if (sourceFilter && !sourceFilter.has(ev.sourceId)) {
        continue
      }
      if (nodeFilter && (!hasText(ev.nodeId) || !nodeFilter.has(ev.nodeId))) {
        continue
      }
      if (!sourceCache.has(ev.sourceId)) {
        neededSourceIds.add(ev.sourceId)
      }
      if (hasText(ev.nodeId) && !nodeCache.has(ev.nodeId)) {
        neededNodeIds.add(ev.nodeId)
      }
    }
    for (const { row: prob, nodeIds } of problemMap.values()) {
      if (sourceFilter && (!hasText(prob.sourceId) || !sourceFilter.has(prob.sourceId))) {
        continue
      }
      if (nodeFilter && !nodeIds.some(nid => nodeFilter.has(nid))) {
        continue
      }
      if (hasText(prob.sourceId) && !sourceCache.has(prob.sourceId)) {
        neededSourceIds.add(prob.sourceId)
      }
      const firstNodeId = nodeIds[0]
      if (hasText(firstNodeId) && !nodeCache.has(firstNodeId)) {
        neededNodeIds.add(firstNodeId)
      }
    }

    if (neededNodeIds.size > 0) {
      const nodeRows = database.db
        .select({
          id: courseNodes.id,
          courseId: courseNodes.courseId,
          sourceId: courseNodes.sourceId,
          title: courseNodes.title,
          summary: courseNodes.summary,
          keyFormulasJson: courseNodes.keyFormulasJson,
          pageStart: courseNodes.pageStart,
          timeStartSec: courseNodes.timeStartSec,
          timeEndSec: courseNodes.timeEndSec,
        })
        .from(courseNodes)
        .where(inArray(courseNodes.id, [...neededNodeIds]))
        .all()
      for (const n of nodeRows) {
        nodeCache.set(n.id, { row: n, formulas: parseStringArrayJson(n.keyFormulasJson) })
        if (hasText(n.sourceId) && !sourceCache.has(n.sourceId)) {
          neededSourceIds.add(n.sourceId)
        }
      }
    }

    if (neededSourceIds.size > 0) {
      const sourceRows = database.db
        .select({
          id: sources.id,
          title: sources.title,
          kind: sources.kind,
        })
        .from(sources)
        .where(inArray(sources.id, [...neededSourceIds]))
        .all()
      for (const s of sourceRows) {
        sourceCache.set(s.id, s)
      }
    }

    for (const entry of batch) {
      if (entry.unitType === 'evidence') {
        const ev = evidenceMap.get(entry.unitId)
        if (!ev) {
          continue
        }
        if (sourceFilter && !sourceFilter.has(ev.sourceId)) {
          continue
        }
        if (nodeFilter && (!hasText(ev.nodeId) || !nodeFilter.has(ev.nodeId))) {
          continue
        }
        const src = sourceCache.get(ev.sourceId)
        const parentNode = hasText(ev.nodeId) ? nodeCache.get(ev.nodeId) : undefined
        hydrated.push({
          unitId: ev.id,
          unitType: 'evidence',
          courseId: ev.courseId,
          sourceId: ev.sourceId,
          sourceTitle: src?.title ?? '未知来源',
          sourceKind: src?.kind ?? 'slides',
          nodeId: ev.nodeId,
          nodeTitle: parentNode?.row.title ?? '',
          nodeFormulas: parentNode?.formulas ?? [],
          title: ev.title,
          snippet: [ev.markdownText, ev.visualDescription].filter(Boolean).join('\n').slice(0, 700),
          pageNumber: ev.pageNumber,
          timeStartSec: ev.timeStartSec,
          timeEndSec: ev.timeEndSec,
          problemCode: null,
          answerMarkdown: null,
          cropImageRelPath: null,
          rrfScore: entry.score,
          channels: [...entry.channels],
        })
      } else if (entry.unitType === 'problem') {
        const probEntry = problemMap.get(entry.unitId)
        if (!probEntry) {
          continue
        }
        const { row: prob, nodeIds: probNodeIds } = probEntry
        if (sourceFilter && (!hasText(prob.sourceId) || !sourceFilter.has(prob.sourceId))) {
          continue
        }
        if (nodeFilter && !probNodeIds.some(nid => nodeFilter.has(nid))) {
          continue
        }
        const src = hasText(prob.sourceId) ? sourceCache.get(prob.sourceId) : undefined
        const firstNodeId = probNodeIds[0]
        const firstNode = hasText(firstNodeId) ? nodeCache.get(firstNodeId) : undefined
        hydrated.push({
          unitId: prob.id,
          unitType: 'problem',
          courseId: prob.courseId,
          sourceId: prob.sourceId,
          sourceTitle: src?.title ?? (prob.origin === 'ai_generated' ? 'AI 针对性突破题' : '题库'),
          sourceKind: src?.kind ?? 'homework',
          nodeId: firstNode?.row.id ?? null,
          nodeTitle: firstNode?.row.title ?? '',
          nodeFormulas: firstNode?.formulas ?? [],
          title: `习题 ${prob.problemCode}`,
          snippet: [prob.stemMarkdown, prob.visualDescription].filter(Boolean).join('\n').slice(0, 700),
          pageNumber: prob.pageNumber,
          timeStartSec: null,
          timeEndSec: null,
          problemCode: prob.problemCode,
          answerMarkdown: prob.answerMarkdown || null,
          cropImageRelPath: prob.cropImageRelPath,
          rrfScore: entry.score,
          channels: [...entry.channels],
        })
      } else {
        const nodeEntry = nodeCache.get(entry.unitId)
        if (!nodeEntry) {
          continue
        }
        const { row: node, formulas } = nodeEntry
        if (sourceFilter && (!hasText(node.sourceId) || !sourceFilter.has(node.sourceId))) {
          continue
        }
        if (nodeFilter && !nodeFilter.has(node.id)) {
          continue
        }
        const src = hasText(node.sourceId) ? sourceCache.get(node.sourceId) : undefined
        hydrated.push({
          unitId: node.id,
          unitType: 'node',
          courseId: node.courseId,
          sourceId: node.sourceId,
          sourceTitle: src?.title ?? '课程目录',
          sourceKind: src?.kind ?? 'slides',
          nodeId: node.id,
          nodeTitle: node.title,
          nodeFormulas: formulas,
          title: node.title,
          snippet: node.summary,
          pageNumber: node.pageStart,
          timeStartSec: node.timeStartSec,
          timeEndSec: node.timeEndSec,
          problemCode: null,
          answerMarkdown: null,
          cropImageRelPath: null,
          rrfScore: entry.score,
          channels: [...entry.channels],
        })
      }

      if (hydrated.length >= limit) {
        break
      }
    }
  }

  return hydrated
}

export async function hybridSearch(
  database: AppDatabase,
  gateway: MagpieGateway,
  options: HybridSearchOptions,
): Promise<HybridSearchHit[]> {
  options.signal?.throwIfAborted()

  const trimmedQuery = options.query.trim()
  if (!hasText(trimmedQuery)) {
    return []
  }

  const rawLimit = options.limit ?? 12
  const limit = Number.isFinite(rawLimit) ? Math.min(maxHybridLimit, Math.max(1, Math.trunc(rawLimit))) : 12
  const candidateLimit = Math.max(20, limit * 2)
  const typeFilter = options.unitTypes && options.unitTypes.length > 0 ? new Set(options.unitTypes) : undefined
  const rankBucketsByKey = new Map<string, RankBucket>()

  const addRankList = (
    items: Array<{ unitId: string; unitType: IndexedUnitType }>,
    channelName: string,
    weight = 1,
  ) => {
    const seen = new Set<string>()
    let rank = 0
    for (const item of items) {
      const key = `${item.unitType}:${item.unitId}`
      if (seen.has(key)) {
        continue
      }
      seen.add(key)
      rank += 1
      if (typeFilter && !typeFilter.has(item.unitType)) {
        continue
      }
      const scoreDelta = weight / (rrfRankConstant + rank)
      const existing = rankBucketsByKey.get(key)
      if (existing) {
        existing.score += scoreDelta
        existing.channels.add(channelName)
      } else {
        rankBucketsByKey.set(key, {
          unitId: item.unitId,
          unitType: item.unitType,
          score: scoreDelta,
          channels: new Set([channelName]),
        })
      }
    }
  }

  // Overlap remote query embedding HTTP request with local SQLite code_exact + FTS5 lookups
  const embedResultPromise = gateway.embedTexts([trimmedQuery], 'query', options.signal).then(
    value => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )

  const codeVariants = extractProblemCodeVariants(trimmedQuery)
  if (codeVariants.length > 0 && (!typeFilter || typeFilter.has('problem'))) {
    const variantSet = new Set(codeVariants)
    const courseProbs = database.db
      .select({ id: problems.id, problemCode: problems.problemCode })
      .from(problems)
      .where(eq(problems.courseId, options.courseId))
      .all()
    const exactMatches = courseProbs
      .filter(p => {
        const norm = normalizeProblemCode(p.problemCode)
        if (variantSet.has(norm)) {
          return true
        }
        const parenIdx = norm.indexOf('(')
        return parenIdx > 0 && variantSet.has(norm.slice(0, parenIdx))
      })
      .map(p => ({ unitId: p.id, unitType: 'problem' as const }))
    addRankList(exactMatches, 'code_exact', 2.0)
  }

  const ftsQuery = buildFtsMatchQueryWithVariants(trimmedQuery, trimmedQuery.length <= 2000 ? codeVariants : undefined)
  if (ftsQuery) {
    try {
      const ftsHits = database.searchFts(options.courseId, ftsQuery, candidateLimit)
      addRankList(ftsHits, 'fts5', 1.2)
    } catch {
      // Malformed user symbol expression should not break semantic retrieval
    }
  }

  const embedResult = await embedResultPromise
  options.signal?.throwIfAborted()
  if (embedResult.ok) {
    const { modelUsed, vectors } = embedResult.value
    const queryVec = vectors[0]
    if (queryVec) {
      const textVecHits = database.searchEmbeddings({
        courseId: options.courseId,
        channel: 'text',
        modelName: modelUsed,
        queryVector: queryVec,
        limit: candidateLimit,
      })
      addRankList(textVecHits, 'vec_text', 1.0)

      const visualVecHits = database.searchEmbeddings({
        courseId: options.courseId,
        channel: 'visual',
        modelName: modelUsed,
        queryVector: queryVec,
        limit: candidateLimit,
      })
      addRankList(visualVecHits, 'vec_visual', 0.9)
    }
  } else {
    console.warn(`Semantic vector query skipped: ${String(embedResult.error)}`)
  }

  const ranked = [...rankBucketsByKey.values()].sort((a, b) => b.score - a.score)
  if (ranked.length === 0) {
    return []
  }

  return hydrateRankedHits(database, ranked, options, limit)
}
