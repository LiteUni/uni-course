import type { AppDatabase } from '../db/database.ts'
import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { hasText } from '../config/settings.ts'
import { resolveRenderedPagePath } from '../ingest/pdf.ts'

function resolveRealRoot(dataDir: string): string | undefined {
  try {
    return realpathSync(path.resolve(dataDir))
  } catch {
    return undefined
  }
}

function isInsideRealRoot(rootReal: string, targetPath: string): string | undefined {
  try {
    const targetReal = realpathSync(targetPath)
    if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${path.sep}`)) {
      return undefined
    }
    return statSync(targetReal).isFile() ? targetReal : undefined
  } catch {
    return undefined
  }
}

export function resolveSafeRelPath(
  dataDir: string,
  relPath: string | null | undefined,
  preResolvedRootReal?: string,
): string | undefined {
  if (!hasText(relPath) || relPath.includes('\0') || path.isAbsolute(relPath)) {
    return undefined
  }
  const root = path.resolve(dataDir)
  const candidate = path.resolve(root, relPath)
  if (!candidate.startsWith(`${root}${path.sep}`)) {
    return undefined
  }
  const rootReal = preResolvedRootReal ?? resolveRealRoot(dataDir)
  if (!hasText(rootReal)) {
    return undefined
  }
  return isInsideRealRoot(rootReal, candidate)
}

export function resolveSafeRenderedPagePath(
  dataDir: string,
  sourceId: string,
  pageNumber: number | null,
  imageRelPath?: string | null,
): string | undefined {
  if (/[/\\]/.test(sourceId) || sourceId.includes('..')) {
    return undefined
  }
  const rootReal = resolveRealRoot(dataDir)
  if (!hasText(rootReal)) {
    return undefined
  }
  const direct = resolveSafeRelPath(dataDir, imageRelPath, rootReal)
  if (direct !== undefined) {
    return direct
  }
  const fallback = resolveRenderedPagePath(dataDir, sourceId, pageNumber, null)
  if (!hasText(fallback) || fallback.includes('\0')) {
    return undefined
  }
  return isInsideRealRoot(rootReal, path.resolve(fallback))
}

export function resolveSafeAttemptDir(database: AppDatabase, courseId: string): string {
  if (
    !hasText(courseId) ||
    courseId.includes('\0') ||
    /[/\\]/.test(courseId) ||
    courseId === '.' ||
    courseId === '..'
  ) {
    throw new Error(`Invalid courseId for attempt storage: ${courseId}`)
  }
  const attemptsRoot = path.resolve(database.ensureSubdir('attempts'))
  const subdir = database.ensureSubdir(path.join('attempts', courseId))
  const resolvedSubdir = path.resolve(subdir)
  if (!resolvedSubdir.startsWith(`${attemptsRoot}${path.sep}`)) {
    throw new Error(`Attempt storage path escapes attempts directory`)
  }
  return resolvedSubdir
}
