export function parseStringArrayJson(raw: string): string[] {
  if (!raw || raw === '[]') {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return []
    }
    let writeIdx = 0
    for (let readIdx = 0; readIdx < parsed.length; readIdx += 1) {
      const item: unknown = parsed[readIdx]
      if (typeof item === 'string') {
        parsed[writeIdx] = item
        writeIdx += 1
      }
    }
    parsed.length = writeIdx
    return parsed as string[]
  } catch {
    return []
  }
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
