import { existsSync, lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

export function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  )
}

export function isWithinPath(root: string, candidate: string, allowRoot = false): boolean {
  if (candidate === root) {
    return allowRoot
  }
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`
  return candidate.startsWith(prefix)
}

function deepestExistingPath(target: string, stopAt: string): string {
  let cursor = target
  while (!existsSync(cursor)) {
    try {
      // Dangling symlinks throw ENOENT on existsSync/realpathSync yet still resolve via lstatSync
      lstatSync(cursor)
      return cursor
    } catch {
      // Continue walking up to the first existing ancestor
    }
    if (cursor === stopAt) {
      return cursor
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) {
      return cursor
    }
    cursor = parent
  }
  return cursor
}

export function resolveSafeChildPath(
  rootDir: string,
  relOrSegments: string | readonly string[],
  options?: { allowRoot?: boolean },
): string {
  const allowRoot = options?.allowRoot === true
  const resolvedRoot = path.resolve(rootDir)
  const segments = typeof relOrSegments === 'string' ? [relOrSegments] : relOrSegments
  for (const seg of segments) {
    if (seg.includes('\0')) {
      throw new Error('Invalid path segment: NUL byte')
    }
  }
  const target = path.resolve(resolvedRoot, ...segments)
  if (!isWithinPath(resolvedRoot, target, allowRoot)) {
    throw new Error(`Path escapes root directory: ${target}`)
  }

  if (existsSync(resolvedRoot)) {
    const realRoot = realpathSync(resolvedRoot)
    const checkTarget = deepestExistingPath(target, resolvedRoot)
    let realTarget: string
    try {
      realTarget = realpathSync(checkTarget)
    } catch {
      throw new Error(`Invalid or dangling symlink target: ${target}`)
    }
    if (!isWithinPath(realRoot, realTarget, checkTarget === resolvedRoot ? true : allowRoot)) {
      throw new Error(`Symlink escapes root directory: ${target}`)
    }
  }

  return target
}
