const maxHtmlInputChars = 32 * 1024 * 1024

const htmlEntityMap: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  times: '×',
  middot: '·',
  minus: '−',
  plusmn: '±',
  le: '≤',
  ge: '≥',
  ne: '≠',
  approx: '≈',
  deg: '°',
}

const rawTextHiddenTags = new Set(['script', 'style'])
const nestedHiddenTags = new Set(['svg', 'noscript', 'template'])
const newlineBlockTags = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'aside',
  'nav',
  'main',
  'ul',
  'ol',
  'dl',
  'dt',
  'dd',
  'blockquote',
  'pre',
  'table',
  'thead',
  'tbody',
  'hr',
])

function codePointToString(code: number, fallback: string): string {
  if (code === 0) {
    return ''
  }
  return Number.isInteger(code) && code > 0 && code <= 1_114_111 && (code < 55_296 || code > 57_343)
    ? String.fromCodePoint(code)
    : fallback
}

function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g,
    (match, hex?: string, dec?: string, name?: string) => {
      if (hex !== undefined) {
        return codePointToString(Number.parseInt(hex, 16), match)
      }
      if (dec !== undefined) {
        return codePointToString(Number.parseInt(dec, 10), match)
      }
      if (name !== undefined) {
        return htmlEntityMap[name.toLowerCase()] ?? match
      }
      return match
    },
  )
}

function isTagDelimiter(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 47 || code === 62
}

function findClosingRawTextTagEnd(lowerHtml: string, tagName: string, fromIdx: number): number {
  const needle = `</${tagName}`
  let cursor = fromIdx
  while (cursor < lowerHtml.length) {
    const idx = lowerHtml.indexOf(needle, cursor)
    if (idx === -1) {
      return lowerHtml.length
    }
    let after = idx + needle.length
    while (after < lowerHtml.length) {
      const ch = lowerHtml.charCodeAt(after)
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        after += 1
        continue
      }
      if (ch === 62) {
        return after + 1
      }
      break
    }
    cursor = idx + needle.length
  }
  return lowerHtml.length
}

function normalizeExtractedLines(text: string): string {
  const decoded = decodeHtmlEntities(text)
  const outParts: string[] = []
  let pendingBreaks = 0
  let pos = 0

  while (pos <= decoded.length) {
    const nl = decoded.indexOf('\n', pos)
    const end = nl === -1 ? decoded.length : nl
    const rawLine = decoded.slice(pos, end)
    const collapsed = rawLine.replace(/[ \t\u00A0]+/g, ' ').trim()
    const cleanLine = collapsed.endsWith('|') ? collapsed.slice(0, -1).trimEnd() : collapsed

    if (cleanLine.length > 0) {
      if (outParts.length > 0) {
        outParts.push(pendingBreaks >= 2 ? '\n\n' : '\n')
      }
      outParts.push(cleanLine)
      pendingBreaks = 1
    } else if (outParts.length > 0 && pendingBreaks < 2) {
      pendingBreaks += 1
    }

    if (nl === -1) {
      break
    }
    pos = nl + 1
  }

  return outParts.join('')
}

export function extractHtmlNoteMarkdown(html: string): string {
  if (html.length > maxHtmlInputChars) {
    throw new Error(`HTML input exceeds ${maxHtmlInputChars} char limit`)
  }

  const sanitized = html.replace(/\0/g, '')
  const lower = sanitized.toLowerCase()
  const outParts: string[] = []
  const hiddenStack: string[] = []
  let headingLevel = 0
  const headingParts: string[] = []

  const appendVisible = (segment: string) => {
    if (!segment || hiddenStack.length > 0) {
      return
    }
    if (headingLevel > 0) {
      headingParts.push(segment)
    } else {
      outParts.push(segment)
    }
  }

  const flushHeading = () => {
    if (headingLevel === 0) {
      return
    }
    const clean = decodeHtmlEntities(headingParts.join('')).replace(/\s+/g, ' ').trim()
    headingParts.length = 0
    const level = headingLevel
    headingLevel = 0
    outParts.push(clean ? `\n\n${'#'.repeat(level)} ${clean}\n\n` : '\n\n')
  }

  let pos = 0
  while (pos < sanitized.length) {
    const lt = sanitized.indexOf('<', pos)
    if (lt === -1) {
      appendVisible(sanitized.slice(pos))
      break
    }
    if (lt > pos) {
      appendVisible(sanitized.slice(pos, lt))
    }

    if (sanitized.startsWith('<!--', lt)) {
      const end = sanitized.indexOf('-->', lt + 4)
      if (end === -1) {
        break
      }
      pos = end + 3
      continue
    }

    const gt = sanitized.indexOf('>', lt + 1)
    if (gt === -1) {
      break
    }

    const isClose = lt + 1 < gt && sanitized.charCodeAt(lt + 1) === 47
    const isSelfClosing = !isClose && gt > lt + 1 && sanitized.charCodeAt(gt - 1) === 47
    const nameStart = isClose ? lt + 2 : lt + 1
    let nameEnd = nameStart
    while (nameEnd < gt && !isTagDelimiter(sanitized.charCodeAt(nameEnd))) {
      nameEnd += 1
    }
    const tag = lower.slice(nameStart, nameEnd)

    if (!isClose && rawTextHiddenTags.has(tag)) {
      if (isSelfClosing) {
        pos = gt + 1
        continue
      }
      pos = findClosingRawTextTagEnd(lower, tag, gt + 1)
      continue
    }

    if (nestedHiddenTags.has(tag)) {
      if (isClose) {
        const matchIdx = hiddenStack.lastIndexOf(tag)
        if (matchIdx !== -1) {
          hiddenStack.length = matchIdx
        }
      } else if (!isSelfClosing) {
        hiddenStack.push(tag)
      }
      pos = gt + 1
      continue
    }

    if (hiddenStack.length > 0) {
      pos = gt + 1
      continue
    }

    if (tag.length === 2 && tag[0] === 'h' && tag[1]! >= '1' && tag[1]! <= '4') {
      const level = Number(tag[1])
      if (isClose) {
        if (headingLevel === level) {
          flushHeading()
        }
      } else {
        if (headingLevel > 0) {
          flushHeading()
        }
        if (!isSelfClosing) {
          headingLevel = level
        }
      }
      pos = gt + 1
      continue
    }

    if (headingLevel > 0) {
      appendVisible(' ')
      pos = gt + 1
      continue
    }

    if (tag === 'br' && !isClose) {
      outParts.push('\n')
    } else if (tag === 'li') {
      outParts.push(isClose ? '\n' : '\n- ')
    } else if (tag === 'tr') {
      outParts.push('\n')
    } else if (tag === 'td' || tag === 'th') {
      outParts.push(isClose ? ' | ' : ' ')
    } else if (newlineBlockTags.has(tag)) {
      outParts.push('\n')
    }

    pos = gt + 1
  }

  flushHeading()
  return normalizeExtractedLines(outParts.join(''))
}
