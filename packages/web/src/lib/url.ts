export function isSafePathSegment(segment: string): boolean {
  return (
    segment.length >= 1 &&
    segment.length <= 128 &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('..') &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  )
}

export function encodePathSegment(segment: string): string {
  if (!isSafePathSegment(segment)) {
    throw new Error(`Invalid path segment: ${segment}`)
  }
  return encodeURIComponent(segment)
}
