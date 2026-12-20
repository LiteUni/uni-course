import type { AppDatabase } from '@uni-course/core'
import { courses, studyPlanModes, weaknessLedger } from '@uni-course/core'
import { eq, isNull, or } from 'drizzle-orm'
import { z } from 'zod'

export const studyGenerationSchema = z.object({
  mode: z.enum(studyPlanModes),
  scopeNodeIds: z.array(z.string().min(1)).max(200).optional(),
  focusNote: z.string().max(16_000).optional(),
})

export const activeWeaknessCondition = or(isNull(weaknessLedger.resolvedAt), eq(weaknessLedger.resolvedAt, ''))

export function courseExists(database: AppDatabase, courseId: string): boolean {
  return database.db.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId)).get() !== undefined
}

export function isRequestAbort(signal: AbortSignal, error: unknown): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError')
}

export function isCourseNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('Course not found:')
}

export function parseJsonArray<T>(raw: string): T[] {
  if (!raw || raw === '[]') {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}
