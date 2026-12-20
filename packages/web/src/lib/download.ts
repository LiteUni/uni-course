const bidiControlRe = /\p{Bidi_Control}/u
const windowsReservedNameRe = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
const maxDownloadFilenameUnits = 240
const maxPreservedExtUnits = 32
const downloadRevokeDelayMs = 1000

function isDisallowedFilenameChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0
  return (
    code < 32 ||
    (code >= 127 && code <= 159) ||
    code === 8232 ||
    code === 8233 ||
    '\\/:*?"<>|'.includes(ch) ||
    bidiControlRe.test(ch)
  )
}

function normalizeDownloadCandidate(raw: string): string {
  const stripped = raw.trim().replace(/[ .]+$/u, '')
  if (stripped === '') {
    return 'download'
  }
  return windowsReservedNameRe.test(stripped) ? `_${stripped}` : stripped
}

function truncateByCodeUnits(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) {
    return text
  }
  let used = 0
  let out = ''
  for (const ch of text) {
    if (used + ch.length > maxUnits) {
      break
    }
    out += ch
    used += ch.length
  }
  return out
}

export function sanitizeDownloadName(title: string): string {
  let out = ''
  for (const ch of title) {
    out += isDisallowedFilenameChar(ch) ? '-' : ch
  }
  let normalized = normalizeDownloadCandidate(out)
  if (normalized.length <= maxDownloadFilenameUnits) {
    return normalized
  }

  const lastDot = normalized.lastIndexOf('.')
  const ext = lastDot > 0 ? normalized.slice(lastDot) : ''
  if (ext !== '' && ext.length <= maxPreservedExtUnits) {
    const stem = normalized.slice(0, lastDot)
    let budget = maxDownloadFilenameUnits - ext.length
    let candidate = normalizeDownloadCandidate(truncateByCodeUnits(stem, budget) + ext)
    if (candidate.length > maxDownloadFilenameUnits) {
      budget = Math.max(0, budget - (candidate.length - maxDownloadFilenameUnits))
      candidate = normalizeDownloadCandidate(truncateByCodeUnits(stem, budget) + ext)
    }
    return candidate
  }

  normalized = normalizeDownloadCandidate(truncateByCodeUnits(normalized, maxDownloadFilenameUnits))
  if (normalized.length > maxDownloadFilenameUnits) {
    normalized = normalizeDownloadCandidate(truncateByCodeUnits(normalized.slice(1), maxDownloadFilenameUnits - 1))
  }
  return normalized
}

export function triggerBlobDownload(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = sanitizeDownloadName(filename)
  document.body.append(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), downloadRevokeDelayMs)
  }
}

export function triggerTextDownload(filename: string, content: string): void {
  triggerBlobDownload(filename, new Blob([content], { type: 'text/plain;charset=utf-8' }))
}
