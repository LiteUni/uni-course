import type { AppRoute, CourseTab, ReferenceQuery } from '../../router/routes.ts'

export type DeskSheet =
  | {
      id: string
      kind: 'notes'
      courseId: string
      noteId?: string
      nodeId?: string
      moduleHash?: string
    }
  | {
      id: string
      kind: 'plan'
      courseId: string
      planId?: string
      nodeId?: string
    }
  | {
      id: string
      kind: 'qa'
      courseId: string
      threadId?: string
      askDraft?: string
    }
  | {
      id: string
      kind: 'practice'
      courseId: string
      practiceView?: 'problems' | 'weaknesses'
      problemId?: string
      nodeId?: string
      origin?: 'all' | 'corpus' | 'ai_generated'
    }
  | {
      id: string
      kind: 'evidence'
      courseId: string
      ref: ReferenceQuery
    }

export interface DeskSummaryItem {
  id: string
  index: number
  courseId: string
  courseName: string
  tabLabel: string
  sheetCount: number
  active: boolean
}

export const deskTabLabels: Record<CourseTab, string> = {
  notes: '讲义',
  plan: '路线',
  qa: '问答',
  practice: '刷题',
}

export function sheetFromCourseRoute(
  route: Extract<AppRoute, { kind: 'course' }>,
  id = 'sheet-main',
): Exclude<DeskSheet, { kind: 'evidence' }> {
  if (route.tab === 'plan') {
    return {
      id,
      kind: 'plan',
      courseId: route.courseId,
      ...(route.planId !== undefined ? { planId: route.planId } : {}),
      ...(route.nodeId !== undefined ? { nodeId: route.nodeId } : {}),
    }
  }
  if (route.tab === 'qa') {
    return {
      id,
      kind: 'qa',
      courseId: route.courseId,
      ...(route.threadId !== undefined ? { threadId: route.threadId } : {}),
      ...(route.askDraft !== undefined ? { askDraft: route.askDraft } : {}),
    }
  }
  if (route.tab === 'practice') {
    return {
      id,
      kind: 'practice',
      courseId: route.courseId,
      ...(route.practiceView !== undefined ? { practiceView: route.practiceView } : {}),
      ...(route.problemId !== undefined ? { problemId: route.problemId } : {}),
      ...(route.nodeId !== undefined ? { nodeId: route.nodeId } : {}),
      ...(route.origin !== undefined ? { origin: route.origin } : {}),
    }
  }
  return {
    id,
    kind: 'notes',
    courseId: route.courseId,
    ...(route.noteId !== undefined ? { noteId: route.noteId } : {}),
    ...(route.nodeId !== undefined ? { nodeId: route.nodeId } : {}),
    ...(route.moduleHash !== undefined ? { moduleHash: route.moduleHash } : {}),
  }
}

export function applyRouteToSheet(sheet: DeskSheet, route: Extract<AppRoute, { kind: 'course' }>): DeskSheet {
  return sheetFromCourseRoute(route, sheet.id)
}

export function routeFromDeskSheet(
  sheet: Exclude<DeskSheet, { kind: 'evidence' }>,
): Extract<AppRoute, { kind: 'course' }> {
  if (sheet.kind === 'plan') {
    return {
      kind: 'course',
      courseId: sheet.courseId,
      tab: 'plan',
      ...(sheet.planId !== undefined ? { planId: sheet.planId } : {}),
      ...(sheet.nodeId !== undefined ? { nodeId: sheet.nodeId } : {}),
    }
  }
  if (sheet.kind === 'qa') {
    return {
      kind: 'course',
      courseId: sheet.courseId,
      tab: 'qa',
      ...(sheet.threadId !== undefined ? { threadId: sheet.threadId } : {}),
      ...(sheet.askDraft !== undefined ? { askDraft: sheet.askDraft } : {}),
    }
  }
  if (sheet.kind === 'practice') {
    return {
      kind: 'course',
      courseId: sheet.courseId,
      tab: 'practice',
      ...(sheet.practiceView !== undefined ? { practiceView: sheet.practiceView } : {}),
      ...(sheet.problemId !== undefined ? { problemId: sheet.problemId } : {}),
      ...(sheet.nodeId !== undefined ? { nodeId: sheet.nodeId } : {}),
      ...(sheet.origin !== undefined ? { origin: sheet.origin } : {}),
    }
  }
  return {
    kind: 'course',
    courseId: sheet.courseId,
    tab: 'notes',
    ...(sheet.noteId !== undefined ? { noteId: sheet.noteId } : {}),
    ...(sheet.nodeId !== undefined ? { nodeId: sheet.nodeId } : {}),
    ...(sheet.moduleHash !== undefined ? { moduleHash: sheet.moduleHash } : {}),
  }
}

export function sheetKindTitle(kind: DeskSheet['kind']): string {
  if (kind === 'evidence') {
    return '原件参考'
  }
  return deskTabLabels[kind]
}
