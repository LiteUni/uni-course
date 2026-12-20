import type { CourseSummary } from '../../api/client.ts'
import type { AppRoute, ReferenceQuery } from '../../router/routes.ts'
import type { StagedTrayItem } from '../field/fieldState.ts'
import type { DeskSheet, DeskSummaryItem } from './deskTypes.ts'
import { deskTabLabels, sheetFromCourseRoute } from './deskTypes.ts'

export interface DeskSession {
  id: string
  courseId: string
  route: Extract<AppRoute, { kind: 'course' }>
  ref: ReferenceQuery | null
  sheetCount: number
  initialSheets: DeskSheet[] | null
}

let nextDeskSeq = 0

export function createDeskId(): string {
  nextDeskSeq += 1
  return `desk-${nextDeskSeq}`
}

export function refsMatch(a: ReferenceQuery | null, b: ReferenceQuery | null): boolean {
  if (a === b) {
    return true
  }
  if (a === null || b === null || a.kind !== b.kind) {
    return false
  }
  if (a.kind === 'crop' && b.kind === 'crop') {
    return a.problemId === b.problemId
  }
  if (a.kind === 'page' && b.kind === 'page') {
    return (
      a.sourceId === b.sourceId &&
      a.pageNumber === b.pageNumber &&
      (a.bbox === b.bbox ||
        (a.bbox !== undefined &&
          b.bbox !== undefined &&
          a.bbox.length === b.bbox.length &&
          a.bbox.every((v, i) => v === b.bbox![i])))
    )
  }
  if (a.kind === 'media' && b.kind === 'media') {
    return a.sourceId === b.sourceId && a.startSec === b.startSec && a.endSec === b.endSec
  }
  return false
}

export function courseRoutesEqual(
  a: Extract<AppRoute, { kind: 'course' }>,
  b: Extract<AppRoute, { kind: 'course' }>,
): boolean {
  return (
    a.courseId === b.courseId &&
    a.tab === b.tab &&
    a.noteId === b.noteId &&
    a.planId === b.planId &&
    a.threadId === b.threadId &&
    a.practiceView === b.practiceView &&
    a.problemId === b.problemId &&
    a.nodeId === b.nodeId &&
    a.origin === b.origin &&
    a.askDraft === b.askDraft &&
    a.moduleHash === b.moduleHash
  )
}

function matchesExistingDesk(
  desk: DeskSession,
  targetRoute: Extract<AppRoute, { kind: 'course' }>,
  targetRef: ReferenceQuery | null,
): boolean {
  if (desk.courseId !== targetRoute.courseId || desk.route.tab !== targetRoute.tab) {
    return false
  }
  if (!refsMatch(desk.ref, targetRef)) {
    return false
  }
  if (targetRoute.nodeId !== undefined && desk.route.nodeId !== targetRoute.nodeId) {
    return false
  }
  if (targetRoute.tab === 'notes') {
    return targetRoute.noteId === undefined || desk.route.noteId === targetRoute.noteId
  }
  if (targetRoute.tab === 'plan') {
    return targetRoute.planId === undefined || desk.route.planId === targetRoute.planId
  }
  if (targetRoute.tab === 'qa') {
    return (
      (targetRoute.threadId === undefined || desk.route.threadId === targetRoute.threadId) &&
      targetRoute.askDraft === undefined
    )
  }
  return (
    (targetRoute.practiceView === undefined || desk.route.practiceView === targetRoute.practiceView) &&
    (targetRoute.problemId === undefined || desk.route.problemId === targetRoute.problemId)
  )
}

export function findMatchingDesk(
  list: ReadonlyArray<DeskSession>,
  current: DeskSession | null,
  targetRoute: Extract<AppRoute, { kind: 'course' }>,
  targetRef: ReferenceQuery | null,
): DeskSession | undefined {
  if (current && matchesExistingDesk(current, targetRoute, targetRef)) {
    return current
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const candidate = list[i]!
    if (candidate.id !== current?.id && matchesExistingDesk(candidate, targetRoute, targetRef)) {
      return candidate
    }
  }
  return undefined
}

export function buildDeskSummaries(
  list: ReadonlyArray<DeskSession>,
  currentDeskId: string | null,
  courses: ReadonlyArray<CourseSummary> | Map<string, CourseSummary>,
  prevSummaries?: ReadonlyArray<DeskSummaryItem>,
): DeskSummaryItem[] {
  const courseMap: ReadonlyMap<string, CourseSummary> =
    courses instanceof Map ? courses : new Map(courses.map(c => [c.id, c]))
  const prevById = prevSummaries ? new Map(prevSummaries.map(s => [s.id, s])) : null
  let allSame = prevSummaries !== undefined && prevSummaries.length === list.length

  const next = list.map((d, idx) => {
    const index = idx + 1
    const courseName = courseMap.get(d.courseId)?.name ?? ''
    const tabLabel = deskTabLabels[d.route.tab]
    const active = d.id === currentDeskId
    const prev = prevById?.get(d.id)
    if (
      prev !== undefined &&
      prev.index === index &&
      prev.courseId === d.courseId &&
      prev.courseName === courseName &&
      prev.tabLabel === tabLabel &&
      prev.sheetCount === d.sheetCount &&
      prev.active === active
    ) {
      if (allSame && prevSummaries![idx] !== prev) {
        allSame = false
      }
      return prev
    }
    allSame = false
    return {
      id: d.id,
      index,
      courseId: d.courseId,
      courseName,
      tabLabel,
      sheetCount: d.sheetCount,
      active,
    }
  })

  return allSame && prevSummaries ? [...prevSummaries] : next
}

export function buildTrayDeskLaunch(list: ReadonlyArray<StagedTrayItem>): {
  baseRoute: Extract<AppRoute, { kind: 'course' }>
  sheets: DeskSheet[]
  remainingItems: StagedTrayItem[]
} | null {
  const primary = list[0]
  if (!primary) {
    return null
  }
  const sameCourseItems = list.filter(item => item.courseId === primary.courseId)
  const remainingItems = list.filter(item => item.courseId !== primary.courseId)
  const primaryStudy = sameCourseItems.find(item => item.kind !== 'evidence') ?? primary

  const baseRoute: Extract<AppRoute, { kind: 'course' }> =
    primaryStudy.kind === 'plan'
      ? {
          kind: 'course',
          courseId: primaryStudy.courseId,
          tab: 'plan',
          ...(primaryStudy.planId !== undefined ? { planId: primaryStudy.planId } : {}),
        }
      : primaryStudy.kind === 'practice'
        ? {
            kind: 'course',
            courseId: primaryStudy.courseId,
            tab: 'practice',
            ...(primaryStudy.practiceView !== undefined ? { practiceView: primaryStudy.practiceView } : {}),
          }
        : {
            kind: 'course',
            courseId: primaryStudy.courseId,
            tab: 'notes',
            ...(primaryStudy.noteId !== undefined ? { noteId: primaryStudy.noteId } : {}),
          }

  const stamp = Date.now().toString(36)
  const sheets: DeskSheet[] = sameCourseItems.map((item, idx) => {
    const id = `tray-${idx}-${stamp}`
    if (item.kind === 'plan') {
      return {
        id,
        kind: 'plan',
        courseId: item.courseId,
        ...(item.planId !== undefined ? { planId: item.planId } : {}),
        ...(item.nodeId !== undefined ? { nodeId: item.nodeId } : {}),
      }
    }
    if (item.kind === 'practice') {
      return {
        id,
        kind: 'practice',
        courseId: item.courseId,
        ...(item.practiceView !== undefined ? { practiceView: item.practiceView } : {}),
        ...(item.problemId !== undefined ? { problemId: item.problemId } : {}),
      }
    }
    if (item.kind === 'evidence' && item.sourceId !== undefined) {
      return {
        id,
        kind: 'evidence',
        courseId: item.courseId,
        ref: { kind: 'page', sourceId: item.sourceId, pageNumber: item.pageNumber ?? 1 },
      }
    }
    return sheetFromCourseRoute(
      {
        kind: 'course',
        courseId: item.courseId,
        tab: 'notes',
        ...(item.noteId !== undefined ? { noteId: item.noteId } : {}),
        ...(item.nodeId !== undefined ? { nodeId: item.nodeId } : {}),
      },
      id,
    )
  })

  return { baseRoute, sheets, remainingItems }
}

export function isEditableEventTarget(target: EventTarget | null): target is HTMLElement {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  )
}
