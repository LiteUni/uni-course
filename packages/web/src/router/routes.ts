import { encodePathSegment, isSafePathSegment } from '../lib/url.ts'

export type CourseTab = 'notes' | 'plan' | 'qa' | 'practice'
type PracticeView = 'problems' | 'weaknesses'
type ProblemOriginFilter = 'all' | 'corpus' | 'ai_generated'

export type AppRoute =
  | { kind: 'home' }
  | {
      kind: 'course'
      courseId: string
      tab: CourseTab
      noteId?: string
      planId?: string
      threadId?: string
      practiceView?: PracticeView
      problemId?: string
      nodeId?: string
      origin?: ProblemOriginFilter
      askDraft?: string
      moduleHash?: string
    }

export type ReferenceQuery =
  | { kind: 'page'; sourceId: string; pageNumber: number; bbox?: number[] }
  | { kind: 'media'; sourceId: string; startSec: number; endSec?: number }
  | { kind: 'crop'; problemId: string }

export interface ParsedLocation {
  route: AppRoute
  ref: ReferenceQuery | null
  needsCanonicalReplace: boolean
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function parseReferenceParam(raw: string | null): ReferenceQuery | null {
  if (raw === null || raw.trim() === '') {
    return null
  }
  const parts = raw.split(':', 5)
  const kind = parts[0]
  if (
    kind === 'page' &&
    (parts.length === 3 || parts.length === 4) &&
    parts[1] !== undefined &&
    isSafePathSegment(parts[1]) &&
    parts[2] !== undefined &&
    parts[2] !== ''
  ) {
    const pageNumber = Number(parts[2])
    if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) {
      return null
    }
    let bbox: number[] | undefined
    if (parts.length === 4) {
      if (parts[3] === '') {
        return null
      }
      const bboxParts = parts[3]!.split(',', 5)
      if (bboxParts.length !== 4 || bboxParts.some(p => p === '')) {
        return null
      }
      const nums = bboxParts.map(Number)
      if (nums.every(n => Number.isFinite(n))) {
        bbox = nums
      } else {
        return null
      }
    }
    return {
      kind: 'page',
      sourceId: parts[1],
      pageNumber,
      ...(bbox ? { bbox } : {}),
    }
  }
  if (
    kind === 'media' &&
    parts.length === 3 &&
    parts[1] !== undefined &&
    isSafePathSegment(parts[1]) &&
    parts[2] !== undefined &&
    parts[2] !== ''
  ) {
    const rangeParts = parts[2].split('-', 3)
    if (rangeParts.length > 2 || rangeParts[0] === undefined || rangeParts[0] === '') {
      return null
    }
    const startSec = Number(rangeParts[0])
    if (!Number.isFinite(startSec) || startSec < 0) {
      return null
    }
    let endSec: number | undefined
    if (rangeParts.length === 2) {
      if (rangeParts[1] === '') {
        return null
      }
      const parsedEnd = Number(rangeParts[1])
      if (Number.isFinite(parsedEnd) && parsedEnd > startSec) {
        endSec = parsedEnd
      }
    }
    return {
      kind: 'media',
      sourceId: parts[1],
      startSec,
      ...(endSec !== undefined ? { endSec } : {}),
    }
  }
  if (kind === 'crop' && parts.length === 2 && parts[1] !== undefined && isSafePathSegment(parts[1])) {
    return { kind: 'crop', problemId: parts[1] }
  }
  return null
}

function serializeReferenceParam(ref: ReferenceQuery): string {
  if (ref.kind === 'page') {
    const bboxSuffix = ref.bbox && ref.bbox.length === 4 ? `:${ref.bbox.map(n => Math.round(n)).join(',')}` : ''
    return `page:${ref.sourceId}:${ref.pageNumber}${bboxSuffix}`
  }
  if (ref.kind === 'media') {
    const endSuffix = ref.endSec !== undefined ? `-${Math.round(ref.endSec)}` : ''
    return `media:${ref.sourceId}:${Math.round(ref.startSec)}${endSuffix}`
  }
  return `crop:${ref.problemId}`
}

function parseOriginParam(raw: string | null): ProblemOriginFilter | undefined {
  if (raw === 'corpus' || raw === 'ai_generated' || raw === 'all') {
    return raw
  }
  return undefined
}

export function parseLocation(pathname: string, search: string, hash: string): ParsedLocation {
  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : '/'
  const params = new URLSearchParams(search)
  const rawRef = params.get('ref')
  const ref = parseReferenceParam(rawRef)
  const hadInvalidRef = rawRef !== null && rawRef.trim() !== '' && ref === null
  const hadTrailingSlash = pathname !== cleanPath

  if (cleanPath === '' || cleanPath === '/') {
    return {
      route: { kind: 'home' },
      ref: null,
      needsCanonicalReplace: rawRef !== null || pathname !== '/',
    }
  }

  const segments = cleanPath.slice(1).split('/').map(safeDecode)
  if (segments[0] !== 'courses' || segments[1] === undefined || !isSafePathSegment(segments[1])) {
    return { route: { kind: 'home' }, ref: null, needsCanonicalReplace: true }
  }

  const courseId = segments[1]
  const nodeParam = params.get('node')
  const nodeId = nodeParam !== null && nodeParam !== '' ? nodeParam : undefined
  const courseLocation = (route: AppRoute, canonicalize: boolean): ParsedLocation => ({
    route,
    ref,
    needsCanonicalReplace: canonicalize || hadTrailingSlash || hadInvalidRef,
  })

  if (segments.length === 2) {
    return courseLocation({ kind: 'course', courseId, tab: 'notes', ...(nodeId !== undefined ? { nodeId } : {}) }, true)
  }

  const section = segments[2]
  if (section === 'notes') {
    const rawNoteId = segments.length >= 4 && segments[3] !== '' ? segments[3] : undefined
    const noteId = rawNoteId !== undefined && isSafePathSegment(rawNoteId) ? rawNoteId : undefined
    const cleanHash = hash.startsWith('#') ? hash.slice(1) : hash
    const moduleHash = /^m-[a-z0-9-]+$/i.test(cleanHash) ? cleanHash : undefined
    return courseLocation(
      {
        kind: 'course',
        courseId,
        tab: 'notes',
        ...(noteId !== undefined ? { noteId } : {}),
        ...(nodeId !== undefined ? { nodeId } : {}),
        ...(moduleHash !== undefined ? { moduleHash } : {}),
      },
      segments.length > 4 || (rawNoteId !== undefined && noteId === undefined),
    )
  }

  if (section === 'plan') {
    const rawPlanId = segments.length >= 4 && segments[3] !== '' ? segments[3] : undefined
    const planId = rawPlanId !== undefined && isSafePathSegment(rawPlanId) ? rawPlanId : undefined
    return courseLocation(
      {
        kind: 'course',
        courseId,
        tab: 'plan',
        ...(planId !== undefined ? { planId } : {}),
        ...(nodeId !== undefined ? { nodeId } : {}),
      },
      segments.length > 4 || (rawPlanId !== undefined && planId === undefined),
    )
  }

  if (section === 'qa') {
    const rawThreadId = segments.length >= 4 && segments[3] !== '' ? segments[3] : undefined
    const threadId = rawThreadId !== undefined && isSafePathSegment(rawThreadId) ? rawThreadId : undefined
    const askParam = params.get('ask')
    const askDraft = askParam !== null && askParam !== '' ? askParam : undefined
    return courseLocation(
      {
        kind: 'course',
        courseId,
        tab: 'qa',
        ...(threadId !== undefined ? { threadId } : {}),
        ...(askDraft !== undefined ? { askDraft } : {}),
      },
      segments.length > 4 || (rawThreadId !== undefined && threadId === undefined),
    )
  }

  if (section === 'practice') {
    const origin = parseOriginParam(params.get('origin'))
    const basePractice = {
      kind: 'course' as const,
      courseId,
      tab: 'practice' as const,
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(origin !== undefined ? { origin } : {}),
    }

    if (segments.length === 3) {
      return courseLocation({ ...basePractice, practiceView: 'problems' }, false)
    }
    if (segments[3] === 'weaknesses') {
      return courseLocation({ ...basePractice, practiceView: 'weaknesses' }, segments.length > 4)
    }
    if (segments[3] === 'problems' && segments[4] !== undefined && isSafePathSegment(segments[4])) {
      return courseLocation({ ...basePractice, practiceView: 'problems', problemId: segments[4] }, segments.length > 5)
    }
    return courseLocation({ ...basePractice, practiceView: 'problems' }, true)
  }

  return {
    route: { kind: 'home' },
    ref: null,
    needsCanonicalReplace: true,
  }
}

export function buildLocationHref(route: AppRoute, ref?: ReferenceQuery | null): string {
  if (route.kind === 'home') {
    return '/'
  }

  const courseSeg = encodePathSegment(route.courseId)
  let path = `/courses/${courseSeg}/${route.tab}`

  if (route.tab === 'notes' && route.noteId !== undefined && route.noteId !== '') {
    path += `/${encodePathSegment(route.noteId)}`
  } else if (route.tab === 'plan' && route.planId !== undefined && route.planId !== '') {
    path += `/${encodePathSegment(route.planId)}`
  } else if (route.tab === 'qa' && route.threadId !== undefined && route.threadId !== '') {
    path += `/${encodePathSegment(route.threadId)}`
  } else if (route.tab === 'practice') {
    if (route.practiceView === 'weaknesses') {
      path += '/weaknesses'
    } else if (route.problemId !== undefined && route.problemId !== '') {
      path += `/problems/${encodePathSegment(route.problemId)}`
    }
  }

  const params = new URLSearchParams()
  if (route.nodeId !== undefined && route.nodeId !== '' && route.tab !== 'qa') {
    params.set('node', route.nodeId)
  }
  if (route.tab === 'practice' && route.origin !== undefined && route.origin !== 'all') {
    params.set('origin', route.origin)
  }
  if (route.tab === 'qa' && route.askDraft !== undefined && route.askDraft !== '') {
    params.set('ask', route.askDraft)
  }
  if (ref !== undefined && ref !== null) {
    params.set('ref', serializeReferenceParam(ref))
  }

  const query = params.toString()
  const hash =
    route.tab === 'notes' && route.moduleHash !== undefined && route.moduleHash !== '' ? `#${route.moduleHash}` : ''
  return `${path}${query ? `?${query}` : ''}${hash}`
}
