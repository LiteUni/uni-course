import type { AppDatabase } from '../db/database.ts'
import { and, eq, inArray } from 'drizzle-orm'
import { hasText } from '../config/settings.ts'
import { problems, sources } from '../db/schema.ts'

export type ValidatedCitation =
  | {
      kind: 'page'
      label: string
      sourceId: string
      sourceTitle: string
      pageNumber: number
    }
  | {
      kind: 'problem'
      label: string
      problemId: string
      problemCode: string
      sourceId: string | null
      pageNumber: number | null
    }
  | {
      kind: 'media'
      label: string
      sourceId: string
      sourceTitle: string
      startSec: number
      endSec: number
    }

interface CitationSourceInfo {
  id: string
  title: string
  pageCount: number
  durationSec: number
}

interface CitationProblemInfo {
  id: string
  problemCode: string
  sourceId: string | null
  pageNumber: number | null
}

const citationTagRegex = /\[\[cite:(page|problem|media):([^\]]+)\]\]/g
const sqlInChunkSize = 400

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function sanitizeCitationLabel(raw: string): string {
  return raw
    .replace(/[\r\n]/g, ' ')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .trim()
}

function sanitizeCitationId(raw: string): string {
  return raw.replace(/[\s()[\]]/g, '')
}

function buildCitationReplacer(
  sourceMap: ReadonlyMap<string, CitationSourceInfo>,
  problemMap: ReadonlyMap<string, CitationProblemInfo>,
): (markdown: string) => { cleanMarkdown: string; citations: ValidatedCitation[] } {
  return (markdown: string) => {
    if (!markdown.includes('[[cite:')) {
      return { cleanMarkdown: markdown, citations: [] }
    }

    const citations: ValidatedCitation[] = []
    const seenKeys = new Set<string>()

    const cleanMarkdown = markdown.replace(citationTagRegex, (_full, kind: string, payload: string) => {
      if (kind === 'page') {
        const [sourceId, pageRaw] = payload.split(':')
        const pageNumber = Number(pageRaw)
        const src = hasText(sourceId) ? sourceMap.get(sourceId) : undefined
        if (
          !src ||
          !Number.isInteger(pageNumber) ||
          pageNumber < 1 ||
          (src.pageCount > 0 && pageNumber > src.pageCount)
        ) {
          return ''
        }
        const safeId = sanitizeCitationId(src.id)
        const key = `page:${safeId}:${pageNumber}`
        const label = sanitizeCitationLabel(`${src.title} P${pageNumber}`)
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          citations.push({
            kind: 'page',
            label,
            sourceId: src.id,
            sourceTitle: src.title,
            pageNumber,
          })
        }
        return `[${label}](#cite:${key})`
      }

      if (kind === 'problem') {
        const prob = problemMap.get(payload.trim())
        if (!prob) {
          return ''
        }
        const safeId = sanitizeCitationId(prob.id)
        const key = `problem:${safeId}`
        const label = sanitizeCitationLabel(`习题 ${prob.problemCode}`)
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          citations.push({
            kind: 'problem',
            label,
            problemId: prob.id,
            problemCode: prob.problemCode,
            sourceId: prob.sourceId,
            pageNumber: prob.pageNumber,
          })
        }
        return `[${label}](#cite:${key})`
      }

      if (kind === 'media') {
        const [sourceId, rangeRaw] = payload.split(':')
        const [startRaw, endRaw] = (rangeRaw ?? '').split('-')
        const startSec = Number(startRaw)
        const endSec = Number(endRaw)
        const src = hasText(sourceId) ? sourceMap.get(sourceId) : undefined
        if (
          !src ||
          !Number.isFinite(startSec) ||
          !Number.isFinite(endSec) ||
          startSec < 0 ||
          endSec <= startSec ||
          (src.durationSec > 0 && startSec > src.durationSec)
        ) {
          return ''
        }
        const clampedEnd = src.durationSec > 0 ? Math.min(src.durationSec, endSec) : endSec
        const safeId = sanitizeCitationId(src.id)
        const key = `media:${safeId}:${Math.round(startSec)}-${Math.round(clampedEnd)}`
        const label = sanitizeCitationLabel(`${src.title} ${formatTime(startSec)}-${formatTime(clampedEnd)}`)
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          citations.push({
            kind: 'media',
            label,
            sourceId: src.id,
            sourceTitle: src.title,
            startSec,
            endSec: clampedEnd,
          })
        }
        return `[${label}](#cite:${key})`
      }

      return ''
    })

    return { cleanMarkdown, citations }
  }
}

function collectReferencedCitationIds(markdowns: readonly string[]): {
  sourceIds: string[]
  problemIds: string[]
} {
  const sourceIds = new Set<string>()
  const problemIds = new Set<string>()

  for (const markdown of markdowns) {
    if (!markdown.includes('[[cite:')) {
      continue
    }
    citationTagRegex.lastIndex = 0
    for (let match = citationTagRegex.exec(markdown); match !== null; match = citationTagRegex.exec(markdown)) {
      const kind = match[1]
      const payload = match[2] ?? ''
      if (kind === 'page' || kind === 'media') {
        const colonIdx = payload.indexOf(':')
        const sourceId = colonIdx === -1 ? payload : payload.slice(0, colonIdx)
        if (hasText(sourceId)) {
          sourceIds.add(sourceId)
        }
      } else if (kind === 'problem') {
        const trimmed = payload.trim()
        if (hasText(trimmed)) {
          problemIds.add(trimmed)
        }
      }
    }
  }

  return { sourceIds: [...sourceIds], problemIds: [...problemIds] }
}

function querySourcesByIds(
  database: AppDatabase,
  courseId: string,
  ids: readonly string[],
): Map<string, CitationSourceInfo> {
  const map = new Map<string, CitationSourceInfo>()
  for (let i = 0; i < ids.length; i += sqlInChunkSize) {
    const chunk = ids.slice(i, i + sqlInChunkSize)
    const rows = database.db
      .select({
        id: sources.id,
        title: sources.title,
        pageCount: sources.pageCount,
        durationSec: sources.durationSec,
      })
      .from(sources)
      .where(and(eq(sources.courseId, courseId), inArray(sources.id, chunk)))
      .all()
    for (const row of rows) {
      map.set(row.id, row)
    }
  }
  return map
}

function queryProblemsByIds(
  database: AppDatabase,
  courseId: string,
  ids: readonly string[],
): Map<string, CitationProblemInfo> {
  const map = new Map<string, CitationProblemInfo>()
  for (let i = 0; i < ids.length; i += sqlInChunkSize) {
    const chunk = ids.slice(i, i + sqlInChunkSize)
    const rows = database.db
      .select({
        id: problems.id,
        problemCode: problems.problemCode,
        sourceId: problems.sourceId,
        pageNumber: problems.pageNumber,
      })
      .from(problems)
      .where(and(eq(problems.courseId, courseId), inArray(problems.id, chunk)))
      .all()
    for (const row of rows) {
      map.set(row.id, row)
    }
  }
  return map
}

export function createCitationValidator(
  database: AppDatabase,
  courseId: string,
): (markdown: string) => { cleanMarkdown: string; citations: ValidatedCitation[] } {
  const courseSources = database.db
    .select({
      id: sources.id,
      title: sources.title,
      pageCount: sources.pageCount,
      durationSec: sources.durationSec,
    })
    .from(sources)
    .where(eq(sources.courseId, courseId))
    .all()
  const sourceMap = new Map(courseSources.map(s => [s.id, s]))

  const courseProblems = database.db
    .select({
      id: problems.id,
      problemCode: problems.problemCode,
      sourceId: problems.sourceId,
      pageNumber: problems.pageNumber,
    })
    .from(problems)
    .where(eq(problems.courseId, courseId))
    .all()
  const problemMap = new Map(courseProblems.map(p => [p.id, p]))

  return buildCitationReplacer(sourceMap, problemMap)
}

export function createTargetedCitationValidator(
  database: AppDatabase,
  courseId: string,
  markdowns: readonly string[],
): (markdown: string) => { cleanMarkdown: string; citations: ValidatedCitation[] } {
  const { sourceIds, problemIds } = collectReferencedCitationIds(markdowns)
  if (sourceIds.length === 0 && problemIds.length === 0) {
    return markdown =>
      markdown.includes('[[cite:')
        ? { cleanMarkdown: markdown.replace(citationTagRegex, ''), citations: [] }
        : { cleanMarkdown: markdown, citations: [] }
  }
  const sourceMap = querySourcesByIds(database, courseId, sourceIds)
  const problemMap = queryProblemsByIds(database, courseId, problemIds)
  return buildCitationReplacer(sourceMap, problemMap)
}

export function extractAndValidateCitations(
  database: AppDatabase,
  courseId: string,
  markdown: string,
): { cleanMarkdown: string; citations: ValidatedCitation[] } {
  if (!markdown.includes('[[cite:')) {
    return { cleanMarkdown: markdown, citations: [] }
  }
  return createTargetedCitationValidator(database, courseId, [markdown])(markdown)
}
