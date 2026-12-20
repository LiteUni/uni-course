import type { CourseTreeNode, ProblemItem, SourceRecord } from '../../api/client.ts'
import type { CitationTarget } from '../../components/RichMarkdown.tsx'
import type { AppRoute, ReferenceQuery } from '../../router/routes.ts'
import type { ViewerTarget } from '../viewer/EvidenceViewerPane.tsx'
import type { DeskSheet } from './deskTypes.ts'
import { courseRoutesEqual, refsMatch } from './deskSessionState.ts'
import { applyRouteToSheet, routeFromDeskSheet, sheetFromCourseRoute } from './deskTypes.ts'

export interface PracticeRoutePatch {
  subView?: 'problems' | 'weaknesses'
  problemId?: string | null
  origin?: 'all' | 'corpus' | 'ai_generated'
  nodeId?: string | null
}

export function upsertEvidenceSheet(
  prev: ReadonlyArray<DeskSheet>,
  courseId: string,
  ref: ReferenceQuery,
  createId: (prefix: string) => string,
): DeskSheet[] {
  const existing = prev.findIndex(s => s.kind === 'evidence')
  if (existing >= 0) {
    const current = prev[existing]!
    if (current.kind === 'evidence' && current.courseId === courseId && refsMatch(current.ref, ref)) {
      return [...prev]
    }
    return prev.map((s, i) => (i === existing ? { id: s.id, kind: 'evidence', courseId, ref } : s))
  }
  return [...prev, { id: createId('ev'), kind: 'evidence', courseId, ref }]
}

function sheetMatchesRoute(sheet: DeskSheet, route: Extract<AppRoute, { kind: 'course' }>): boolean {
  if (sheet.kind === 'evidence') {
    return false
  }
  return courseRoutesEqual(routeFromDeskSheet(sheet), route)
}

export function reconcileDeskRouteSheets(
  prev: ReadonlyArray<DeskSheet>,
  route: Extract<AppRoute, { kind: 'course' }>,
  refQuery: ReferenceQuery | null,
  activeFrontId: string,
  createId: (prefix: string) => string,
): { sheets: ReadonlyArray<DeskSheet>; frontSheetId: string } {
  let nextFrontId = activeFrontId
  let changed = false
  let next: DeskSheet[] = prev.map(item => {
    if (item.id === activeFrontId && item.kind !== 'evidence' && !sheetMatchesRoute(item, route)) {
      changed = true
      return applyRouteToSheet(item, route)
    }
    return item
  })
  const hasStudyMatch = next.some(item => item.kind !== 'evidence' && item.id === activeFrontId)
  if (!hasStudyMatch) {
    const firstStudyIdx = next.findIndex(item => item.kind !== 'evidence')
    if (firstStudyIdx >= 0) {
      const target = next[firstStudyIdx]!
      nextFrontId = target.id
      if (!sheetMatchesRoute(target, route)) {
        changed = true
        next = next.map((item, idx) => (idx === firstStudyIdx ? applyRouteToSheet(item, route) : item))
      }
    } else {
      changed = true
      const inserted = sheetFromCourseRoute(route, createId('col'))
      next = [inserted, ...next]
      nextFrontId = inserted.id
    }
  }
  if (refQuery !== null) {
    const existing = next.findIndex(s => s.kind === 'evidence')
    const currentEv = existing >= 0 ? next[existing]! : undefined
    if (
      currentEv === undefined ||
      currentEv.kind !== 'evidence' ||
      currentEv.courseId !== route.courseId ||
      !refsMatch(currentEv.ref, refQuery)
    ) {
      changed = true
      next = upsertEvidenceSheet(next, route.courseId, refQuery, createId)
    }
  }
  return { sheets: changed ? next : prev, frontSheetId: nextFrontId }
}

export function buildViewerTarget(ref: ReferenceQuery, sources: ReadonlyArray<SourceRecord>): ViewerTarget {
  const baseSourceId = ref.kind === 'crop' ? null : ref.sourceId
  const matched = baseSourceId !== null ? sources.find(s => s.id === baseSourceId) : undefined
  if (ref.kind === 'page') {
    return {
      sourceId: ref.sourceId,
      sourceTitle: matched?.title ?? '原件页面',
      sourceKind: matched?.kind ?? '',
      pageNumber: ref.pageNumber,
      totalPages: matched?.pageCount ?? Math.max(1, ref.pageNumber),
      bbox: ref.bbox ?? null,
    }
  }
  if (ref.kind === 'media') {
    return {
      sourceId: ref.sourceId,
      sourceTitle: matched?.title ?? '课堂音视频',
      sourceKind: matched?.kind ?? 'audio',
      pageNumber: 1,
      totalPages: 1,
      mediaStartSec: ref.startSec,
      ...(ref.endSec !== undefined ? { mediaEndSec: ref.endSec } : {}),
    }
  }
  return {
    sourceId: null,
    sourceTitle: '题目裁切原图',
    sourceKind: 'problem',
    pageNumber: 1,
    totalPages: 1,
    cropProblemId: ref.problemId,
  }
}

export function resolveCitationRef(target: CitationTarget): ReferenceQuery | null {
  if (target.kind === 'page' && target.sourceId !== undefined && target.pageNumber !== undefined) {
    return { kind: 'page', sourceId: target.sourceId, pageNumber: target.pageNumber }
  }
  if (target.kind === 'media' && target.sourceId !== undefined) {
    return {
      kind: 'media',
      sourceId: target.sourceId,
      startSec: target.startSec ?? 0,
      ...(target.endSec !== undefined ? { endSec: target.endSec } : {}),
    }
  }
  return null
}

export function resolveProblemSourceRef(prob: ProblemItem): ReferenceQuery | null {
  if (prob.sourceId !== null && prob.pageNumber !== null) {
    return {
      kind: 'page',
      sourceId: prob.sourceId,
      pageNumber: prob.pageNumber,
      ...(prob.bbox !== null ? { bbox: prob.bbox } : {}),
    }
  }
  if (prob.hasCropImage) {
    return { kind: 'crop', problemId: prob.id }
  }
  return null
}

export function resolveNodeSourceRef(node: CourseTreeNode): ReferenceQuery | null {
  if (node.sourceId !== null && node.pageStart !== null) {
    return { kind: 'page', sourceId: node.sourceId, pageNumber: node.pageStart }
  }
  if (node.sourceId !== null && node.timeStartSec !== null) {
    return {
      kind: 'media',
      sourceId: node.sourceId,
      startSec: node.timeStartSec,
      ...(node.timeEndSec !== null ? { endSec: node.timeEndSec } : {}),
    }
  }
  return null
}

export function resolveSourceOpenRef(source: SourceRecord): ReferenceQuery {
  if (source.kind === 'audio' || source.kind === 'video') {
    return { kind: 'media', sourceId: source.id, startSec: 0 }
  }
  return { kind: 'page', sourceId: source.id, pageNumber: 1 }
}

export function updateNotesSheetNoteId(sheet: DeskSheet, noteId: string | undefined): DeskSheet {
  if (sheet.kind !== 'notes') {
    return sheet
  }
  return {
    id: sheet.id,
    kind: 'notes',
    courseId: sheet.courseId,
    ...(noteId !== undefined ? { noteId } : {}),
    ...(sheet.nodeId !== undefined ? { nodeId: sheet.nodeId } : {}),
    ...(sheet.moduleHash !== undefined ? { moduleHash: sheet.moduleHash } : {}),
  }
}

export function updatePracticeSheet(sheet: DeskSheet, next: PracticeRoutePatch): DeskSheet {
  if (sheet.kind !== 'practice') {
    return sheet
  }
  const nextNodeId = next.nodeId === undefined ? sheet.nodeId : (next.nodeId ?? undefined)
  const nextProblemId = next.problemId === undefined ? sheet.problemId : (next.problemId ?? undefined)
  const nextView = next.subView ?? sheet.practiceView
  const nextOrigin = next.origin ?? sheet.origin
  return {
    id: sheet.id,
    kind: 'practice',
    courseId: sheet.courseId,
    ...(nextView !== undefined ? { practiceView: nextView } : {}),
    ...(nextOrigin !== undefined ? { origin: nextOrigin } : {}),
    ...(nextNodeId !== undefined ? { nodeId: nextNodeId } : {}),
    ...(nextProblemId !== undefined ? { problemId: nextProblemId } : {}),
  }
}

export function findPrimaryStudySheet(
  sheets: ReadonlyArray<DeskSheet>,
  frontId: string,
  fallbackRoute: Extract<AppRoute, { kind: 'course' }>,
): Exclude<DeskSheet, { kind: 'evidence' }> {
  return (
    sheets.find((s): s is Exclude<DeskSheet, { kind: 'evidence' }> => s.id === frontId && s.kind !== 'evidence') ??
    sheetFromCourseRoute(fallbackRoute)
  )
}

export function findPrimaryEvidenceRef(
  sheets: ReadonlyArray<DeskSheet>,
  fallbackRef: ReferenceQuery | null,
): ReferenceQuery | null {
  const ev = sheets.find((s): s is Extract<DeskSheet, { kind: 'evidence' }> => s.kind === 'evidence')
  return ev?.ref ?? fallbackRef
}
