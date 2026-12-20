import type { ServerRuntime } from '../context.ts'
import {
  aggregateCourseTreeMetrics,
  courseNodes,
  evidenceUnits,
  hasText,
  knowledgeMastery,
  nodeAnchors,
  orderCourseTreeNodes,
  problems,
  sources,
  weaknessLedger,
} from '@uni-course/core'
import { and, count, eq, isNotNull } from 'drizzle-orm'
import { Hono } from 'hono'
import { isSafeId } from '../http/security.ts'
import { activeWeaknessCondition, parseJsonArray } from './shared.ts'

function indexNodeCounts(rows: Array<{ nodeId: string | null; count: number }>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of rows) {
    if (hasText(row.nodeId)) {
      counts.set(row.nodeId, row.count)
    }
  }
  return counts
}

export function createTreeRoutes(runtime: ServerRuntime) {
  return new Hono().get('/courses/:courseId/tree', c => {
    const db = runtime.database.db
    const courseId = c.req.param('courseId')
    if (!isSafeId(courseId)) {
      return c.json({ error: '无效课程标识' }, 400)
    }

    const courseSources = db.select().from(sources).where(eq(sources.courseId, courseId)).all()
    const sourceTitleById = new Map(courseSources.map(s => [s.id, s.title]))

    const mediaSegments = db
      .select({
        id: evidenceUnits.id,
        sourceId: evidenceUnits.sourceId,
        nodeId: evidenceUnits.nodeId,
        title: evidenceUnits.title,
        timeStartSec: evidenceUnits.timeStartSec,
        timeEndSec: evidenceUnits.timeEndSec,
        markdownText: evidenceUnits.markdownText,
      })
      .from(evidenceUnits)
      .where(and(eq(evidenceUnits.courseId, courseId), eq(evidenceUnits.kind, 'media_segment')))
      .all()
      .map(u => ({
        id: u.id,
        sourceId: u.sourceId,
        sourceTitle: sourceTitleById.get(u.sourceId) ?? '课堂音频',
        nodeId: u.nodeId,
        title: u.title,
        timeStartSec: u.timeStartSec ?? 0,
        timeEndSec: u.timeEndSec ?? 0,
        summary: u.markdownText,
      }))

    const rawNodes = db.select().from(courseNodes).where(eq(courseNodes.courseId, courseId)).all()
    if (rawNodes.length === 0) {
      return c.json({ nodes: [], mediaSegments })
    }

    const masteryList = db
      .select({
        nodeId: knowledgeMastery.nodeId,
        status: knowledgeMastery.status,
        accuracyScore: knowledgeMastery.accuracyScore,
      })
      .from(knowledgeMastery)
      .where(eq(knowledgeMastery.courseId, courseId))
      .all()
    const masteryMap = new Map(masteryList.map(m => [m.nodeId, m]))

    const weaknessCountByNodeId = indexNodeCounts(
      db
        .select({ nodeId: weaknessLedger.nodeId, count: count() })
        .from(weaknessLedger)
        .where(and(eq(weaknessLedger.courseId, courseId), activeWeaknessCondition, isNotNull(weaknessLedger.nodeId)))
        .groupBy(weaknessLedger.nodeId)
        .all(),
    )

    const anchorCountByNodeId = indexNodeCounts(
      db
        .select({ nodeId: nodeAnchors.nodeId, count: count() })
        .from(nodeAnchors)
        .where(and(eq(nodeAnchors.courseId, courseId), eq(nodeAnchors.unitType, 'evidence')))
        .groupBy(nodeAnchors.nodeId)
        .all(),
    )

    const courseProbs = db
      .select({ nodeIdsJson: problems.nodeIdsJson })
      .from(problems)
      .where(eq(problems.courseId, courseId))
      .all()
    const problemIndicesByNodeId = new Map<string, number[]>()
    for (let problemIndex = 0; problemIndex < courseProbs.length; problemIndex += 1) {
      for (const nodeId of new Set(parseJsonArray<string>(courseProbs[problemIndex]!.nodeIdsJson))) {
        const list = problemIndicesByNodeId.get(nodeId)
        if (list) {
          list.push(problemIndex)
        } else {
          problemIndicesByNodeId.set(nodeId, [problemIndex])
        }
      }
    }

    const nodes = orderCourseTreeNodes(rawNodes, courseSources)
    const metricsByNodeId = aggregateCourseTreeMetrics({
      nodes,
      weaknessCountByNodeId,
      anchorCountByNodeId,
      problemIndicesByNodeId,
    })

    const enrichedNodes = nodes.map(n => {
      const m = masteryMap.get(n.id)
      const metrics = metricsByNodeId.get(n.id)

      return {
        id: n.id,
        courseId: n.courseId,
        sourceId: n.sourceId,
        sourceTitle: hasText(n.sourceId) ? (sourceTitleById.get(n.sourceId) ?? '') : '',
        parentId: n.parentId,
        orderIndex: n.orderIndex,
        level: n.level,
        kind: n.kind,
        title: n.title,
        summary: n.summary,
        keyFormulas: parseJsonArray<string>(n.keyFormulasJson),
        prerequisites: parseJsonArray<string>(n.prerequisitesJson),
        pageStart: n.pageStart,
        pageEnd: n.pageEnd,
        timeStartSec: n.timeStartSec,
        timeEndSec: n.timeEndSec,
        masteryStatus: m?.status ?? 'unseen',
        accuracyScore: m?.accuracyScore ?? 0,
        activeWeaknessCount: metrics?.activeWeaknessCount ?? 0,
        problemCount: metrics?.problemCount ?? 0,
        anchoredEvidenceCount: metrics?.anchoredEvidenceCount ?? 0,
      }
    })

    return c.json({ nodes: enrichedNodes, mediaSegments })
  })
}
