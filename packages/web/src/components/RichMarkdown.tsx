import type { JSX } from '@solidjs/web'
import type { TokenizerAndRendererExtension, Tokens } from 'marked'
import katex from 'katex'
import { Marked } from 'marked'
import markedCjkFriendly from 'marked-cjk-friendly'
import { createMemo } from 'solid-js'
import 'katex/dist/katex.min.css'

export interface CitationTarget {
  kind: 'page' | 'problem' | 'media'
  sourceId?: string
  pageNumber?: number
  problemId?: string
  startSec?: number
  endSec?: number
}

interface SentinelSlot {
  html: string
  raw: string
}

const maxMarkdownCacheEntries = 256
const maxMarkdownCacheChars = 2 * 1024 * 1024
const maxBlockCacheEntries = 512
const maxBlockCacheChars = 2 * 1024 * 1024
const maxMathCacheEntries = 512
const maxMathCacheChars = 1024 * 1024
const citeTrailingPunctuation = '，。；：、？！）》」'
const handArrowSvg =
  '<svg class="mark-aside-arrow" viewBox="0 0 24 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 10 Q 10 0 21 7" /><path d="M16 3.5 21 7 15.5 10" /></svg>'
const inlineMarkPrefixRegex = /^\[\[(wave|dline|uline|stress|ring|hl|alert|aside):/
const citeBodyPrefixRegex = /^(?:page|problem|media):/
const inlineDelimRegex = /\[\[|\]\]/g
const fenceOpenRegex = /^ {0,3}(`{3,}|~{3,})/
const indentedLineRegex = /^(?: {4}| {0,3}\t)/
const listStartRegex = /^ {0,3}(?:[-*+]|\d+[.)])(?:[ \t]|$)/

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function parseSafeExternalHref(rawHref: string): string | null {
  try {
    const parsed = new URL(rawHref.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed.href
  } catch {
    return null
  }
}

function parseCitationRef(ref: string): CitationTarget | undefined {
  const parts = ref.split(':')
  const [kind, first, second] = parts
  if (
    kind === 'page' &&
    parts.length === 3 &&
    first !== undefined &&
    first !== '' &&
    second !== undefined &&
    second !== ''
  ) {
    const pageNumber = Number(second)
    if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) {
      return undefined
    }
    return { kind: 'page', sourceId: first, pageNumber }
  }
  if (kind === 'problem' && parts.length === 2 && first !== undefined && first !== '') {
    return { kind: 'problem', problemId: first }
  }
  if (
    kind === 'media' &&
    parts.length === 3 &&
    first !== undefined &&
    first !== '' &&
    second !== undefined &&
    second !== ''
  ) {
    const [startRaw, endRaw, ...extra] = second.split('-')
    if (extra.length > 0 || startRaw === undefined || startRaw === '') {
      return undefined
    }
    const startSec = Number(startRaw)
    if (!Number.isFinite(startSec) || startSec < 0) {
      return undefined
    }
    if (endRaw === undefined || endRaw === '') {
      return { kind: 'media', sourceId: first, startSec, endSec: startSec + 30 }
    }
    const endSec = Number(endRaw)
    if (!Number.isFinite(endSec) || endSec < startSec) {
      return undefined
    }
    return { kind: 'media', sourceId: first, startSec, endSec }
  }
  return undefined
}

function matchCiteTokenAt(src: string, start: number): { raw: string; ref: string; endIndex: number } | null {
  if (!src.startsWith('[[cite:', start)) {
    return null
  }
  const refStart = start + 7
  for (let i = refStart; i < src.length; i += 1) {
    const ch = src[i]!
    if (ch === '\n' || ch === '\r') {
      return null
    }
    if (ch === '[' && src[i + 1] === '[') {
      return null
    }
    if (ch === ']' && src[i + 1] === ']') {
      const ref = src.slice(refStart, i)
      if (!citeBodyPrefixRegex.test(ref) || parseCitationRef(ref) === undefined) {
        return null
      }
      const endIndex = i + 2
      return {
        raw: src.slice(start, endIndex),
        ref,
        endIndex,
      }
    }
    if (ch === ']') {
      return null
    }
  }
  return null
}

const citeChipExtension: TokenizerAndRendererExtension = {
  name: 'citeChip',
  level: 'inline',
  start(src) {
    return src.indexOf('[[cite:')
  },
  tokenizer(src) {
    const match = matchCiteTokenAt(src, 0)
    if (!match) {
      return undefined
    }
    return {
      type: 'citeChip',
      raw: match.raw,
      ref: match.ref,
      label: '查看引用',
    }
  },
  renderer(token) {
    const ref = String(token['ref'] ?? '')
    const label = String(token['label'] ?? '查看引用')
    return `<button type="button" class="cite-chip" data-cite="${escapeHtml(ref)}">${escapeHtml(label)}</button>`
  },
}

const inlineMarkExtension: TokenizerAndRendererExtension = {
  name: 'inlineMark',
  level: 'inline',
  start(src) {
    return src.indexOf('[[')
  },
  tokenizer(src) {
    const prefix = inlineMarkPrefixRegex.exec(src)
    if (!prefix) {
      return undefined
    }
    inlineDelimRegex.lastIndex = prefix[0].length
    for (;;) {
      const match = inlineDelimRegex.exec(src)
      if (match === null) {
        break
      }
      if (match[0] === ']]') {
        const closeIdx = match.index
        const inner = src.slice(prefix[0].length, closeIdx)
        if (inner === '') {
          return undefined
        }
        return {
          type: 'inlineMark',
          raw: src.slice(0, closeIdx + 2),
          tag: prefix[1],
          tokens: this.lexer.inlineTokens(inner),
        }
      }
      const nestedCite = matchCiteTokenAt(src, match.index)
      if (!nestedCite) {
        return undefined
      }
      inlineDelimRegex.lastIndex = nestedCite.endIndex
    }
    return undefined
  },
  childTokens: ['tokens'],
  renderer(token) {
    const innerHtml = this.parser.parseInline(token.tokens ?? [])
    const tag = String(token['tag'] ?? '')
    if (tag === 'hl') {
      return `<mark class="mark-hl">${innerHtml}</mark>`
    }
    if (tag === 'aside') {
      return `<span class="mark-aside">${handArrowSvg}<span>${innerHtml}</span></span>`
    }
    return `<span class="mark-${tag}">${innerHtml}</span>`
  },
}

const safeMarked = new Marked(
  {
    breaks: true,
    gfm: true,
    extensions: [citeChipExtension, inlineMarkExtension],
    renderer: {
      html({ raw }) {
        return escapeHtml(raw)
      },
      link({ href, title, text, tokens, autolink }) {
        const label = autolink === true ? escapeHtml(text) : this.parser.parseInline(tokens)
        if (href.startsWith('#cite:')) {
          const ref = href.slice(6)
          if (parseCitationRef(ref) === undefined) {
            return label
          }
          return `<button type="button" class="cite-chip" data-cite="${escapeHtml(ref)}">${label}</button>`
        }
        const safeHref = parseSafeExternalHref(href)
        if (safeHref === null) {
          return label
        }
        const titleAttr = title !== undefined && title !== null && title !== '' ? ` title="${escapeHtml(title)}"` : ''
        return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${label}</a>`
      },
      image({ href, title, text, tokens }) {
        const alt = tokens.length > 0 ? this.parser.parseInline(tokens, this.parser.textRenderer) : text
        const safeHref = parseSafeExternalHref(href)
        if (safeHref === null) {
          return escapeHtml(alt)
        }
        const titleAttr = title !== null && title !== '' ? ` title="${escapeHtml(title)}"` : ''
        return `<img src="${escapeHtml(safeHref)}" alt="${escapeHtml(alt)}"${titleAttr} loading="lazy" referrerpolicy="no-referrer">`
      },
      table(token: Tokens.Table) {
        const headerRow = this.tablerow({ text: token.header.map(cell => this.tablecell(cell)).join('') })
        const bodyRows = token.rows
          .map(row => this.tablerow({ text: row.map(cell => this.tablecell(cell)).join('') }))
          .join('')
        const bodySection = bodyRows !== '' ? `<tbody>${bodyRows}</tbody>` : ''
        return `<div class="rich-table-wrap thin-scroll" tabindex="0" role="region" aria-label="数据表格"><table>\n<thead>\n${headerRow}</thead>\n${bodySection}</table>\n</div>`
      },
    },
  },
  markedCjkFriendly(),
)

function createLruCache(maxEntries: number, maxTotalChars: number) {
  const entries = new Map<string, string>()
  let totalChars = 0

  return {
    getOrSet(key: string, compute: () => string): string {
      const hit = entries.get(key)
      if (hit !== undefined) {
        entries.delete(key)
        entries.set(key, hit)
        return hit
      }
      const value = compute()
      const cost = key.length + value.length
      if (cost > maxTotalChars) {
        return value
      }
      while (entries.size >= maxEntries || (entries.size > 0 && totalChars + cost > maxTotalChars)) {
        const oldest = entries.entries().next().value
        if (oldest === undefined) {
          break
        }
        entries.delete(oldest[0])
        totalChars -= oldest[0].length + oldest[1].length
      }
      entries.set(key, value)
      totalChars += cost
      return value
    },
  }
}

const renderedMarkdownCache = createLruCache(maxMarkdownCacheEntries, maxMarkdownCacheChars)
const renderedBlockCache = createLruCache(maxBlockCacheEntries, maxBlockCacheChars)
const renderedMathCache = createLruCache(maxMathCacheEntries, maxMathCacheChars)

let sentinelSeq = 0

function createUniqueSentinel(source: string): string {
  for (;;) {
    const token =
      globalThis.crypto?.randomUUID?.()?.replace(/-/g, '') ??
      `${(++sentinelSeq).toString(36)}${Math.random().toString(36).slice(2, 10)}`
    const prefixed = `UCM${token}`
    if (!source.includes(prefixed)) {
      return prefixed
    }
  }
}

function isEscapedAt(source: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i -= 1) {
    backslashes += 1
  }
  return backslashes % 2 === 1
}

function parseFenceOpen(line: string): { char: string; len: number } | null {
  const match = fenceOpenRegex.exec(line)
  return match ? { char: match[1]![0]!, len: match[1]!.length } : null
}

function isFenceClose(line: string, char: string, minLen: number): boolean {
  const trimmed = line.trimEnd().replace(/^ {0,3}/, '')
  if (trimmed.length < minLen || !trimmed.startsWith(char.repeat(minLen))) {
    return false
  }
  for (let i = minLen; i < trimmed.length; i += 1) {
    if (trimmed[i] !== char) {
      return false
    }
  }
  return true
}

function findUnescapedDelimiter(source: string, from: number, delimiter: string, stopAtNewline: boolean): number {
  const newlineLimit = stopAtNewline ? source.indexOf('\n', from) : -1
  let cursor = from
  while (cursor < source.length) {
    const idx = source.indexOf(delimiter, cursor)
    if (idx === -1 || (newlineLimit !== -1 && idx > newlineLimit)) {
      return -1
    }
    if (!isEscapedAt(source, idx)) {
      return idx
    }
    cursor = idx + delimiter.length
  }
  return -1
}

function findInlineCodeEnd(source: string, startAfterRun: number, runLen: number, failedLengths: Set<number>): number {
  if (failedLengths.has(runLen)) {
    return -1
  }
  const blankLimit = source.indexOf('\n\n', startAfterRun)
  let cursor = startAfterRun
  while (cursor < source.length) {
    const idx = source.indexOf('`', cursor)
    if (idx === -1 || (blankLimit !== -1 && blankLimit < idx)) {
      failedLengths.add(runLen)
      return -1
    }
    let len = 0
    while (idx + len < source.length && source[idx + len] === '`') {
      len += 1
    }
    if (len === runLen) {
      return idx + len
    }
    cursor = idx + len
  }
  failedLengths.add(runLen)
  return -1
}

function stashMathOutsideCode(
  source: string,
  stash: (tex: string, raw: string, displayMode: boolean) => string,
): string {
  let out = ''
  let i = 0
  let canStartIndentedCode = true
  let inListContext = false
  let missingBracketClose = false
  let missingDoubleDollarClose = false
  let missingParenClose = false
  const failedBacktickRuns = new Set<number>()

  while (i < source.length) {
    const atLineStart = i === 0 || source[i - 1] === '\n'
    if (atLineStart) {
      const nl = source.indexOf('\n', i)
      const lineEnd = nl === -1 ? source.length : nl
      const line = source.slice(i, lineEnd).replace(/\r$/, '')
      const fence = parseFenceOpen(line)
      if (fence !== null) {
        let scan = nl === -1 ? source.length : nl + 1
        let closeEnd = source.length
        while (scan < source.length) {
          const nextNl = source.indexOf('\n', scan)
          const nextEnd = nextNl === -1 ? source.length : nextNl
          const nextLine = source.slice(scan, nextEnd).replace(/\r$/, '')
          if (isFenceClose(nextLine, fence.char, fence.len)) {
            closeEnd = nextNl === -1 ? source.length : nextNl + 1
            break
          }
          if (nextNl === -1) {
            break
          }
          scan = nextNl + 1
        }
        out += source.slice(i, closeEnd)
        i = closeEnd
        canStartIndentedCode = true
        inListContext = false
        failedBacktickRuns.clear()
        continue
      }
      if (line.trim() === '') {
        canStartIndentedCode = true
        failedBacktickRuns.clear()
        const stepEnd = nl === -1 ? source.length : nl + 1
        out += source.slice(i, stepEnd)
        i = stepEnd
        continue
      }
      if (canStartIndentedCode && !inListContext && indentedLineRegex.test(line)) {
        let scan = nl === -1 ? source.length : nl + 1
        while (scan < source.length) {
          const nextNl = source.indexOf('\n', scan)
          const nextEnd = nextNl === -1 ? source.length : nextNl
          const nextLine = source.slice(scan, nextEnd).replace(/\r$/, '')
          if (nextLine.trim() !== '' && !indentedLineRegex.test(nextLine)) {
            break
          }
          scan = nextNl === -1 ? source.length : nextNl + 1
        }
        out += source.slice(i, scan)
        i = scan
        canStartIndentedCode = true
        failedBacktickRuns.clear()
        continue
      }
      if (listStartRegex.test(line)) {
        inListContext = true
      } else if (!/^[ \t]/.test(line)) {
        inListContext = false
      }
      canStartIndentedCode = false
    }

    const ch = source[i]
    if (ch === '`') {
      let run = 0
      while (i + run < source.length && source[i + run] === '`') {
        run += 1
      }
      const codeEnd = findInlineCodeEnd(source, i + run, run, failedBacktickRuns)
      if (codeEnd !== -1) {
        out += source.slice(i, codeEnd)
        i = codeEnd
        continue
      }
      out += source.slice(i, i + run)
      i += run
      continue
    }

    const next = source[i + 1]
    if (ch === '\\' && (next === '[' || next === '(') && !isEscapedAt(source, i)) {
      if (next === '[' && !missingBracketClose) {
        const end = findUnescapedDelimiter(source, i + 2, '\\]', false)
        if (end !== -1) {
          out += stash(source.slice(i + 2, end), source.slice(i, end + 2), true)
          i = end + 2
          continue
        }
        missingBracketClose = true
      } else if (next === '(' && !missingParenClose) {
        const end = findUnescapedDelimiter(source, i + 2, '\\)', false)
        if (end !== -1) {
          out += stash(source.slice(i + 2, end), source.slice(i, end + 2), false)
          i = end + 2
          continue
        }
        missingParenClose = true
      }
    }

    if (ch === '$' && !isEscapedAt(source, i)) {
      if (source[i + 1] === '$') {
        if (!missingDoubleDollarClose) {
          const end = findUnescapedDelimiter(source, i + 2, '$$', false)
          if (end !== -1) {
            out += stash(source.slice(i + 2, end), source.slice(i, end + 2), true)
            i = end + 2
            continue
          }
          missingDoubleDollarClose = true
        }
      } else {
        const end = findUnescapedDelimiter(source, i + 1, '$', true)
        if (end !== -1 && end > i + 1) {
          out += stash(source.slice(i + 1, end), source.slice(i, end + 1), false)
          i = end + 1
          continue
        }
      }
    }

    out += ch
    i += 1
  }

  return out
}

function stashCustomContainers(
  source: string,
  sentinelPrefix: string,
  blockSlots: SentinelSlot[],
  mathSlots: SentinelSlot[],
): string {
  const lines = source.split('\n')
  const nextClose = new Int32Array(lines.length).fill(-1)
  let lastClose = -1
  for (let j = lines.length - 1; j >= 0; j -= 1) {
    if (lines[j]!.replace(/\r$/, '') === ':::') {
      lastClose = j
    }
    nextClose[j] = lastClose
  }

  const out: string[] = []
  let activeFence: { char: string; len: number } | null = null
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.replace(/\r$/, '')
    if (activeFence !== null) {
      out.push(line)
      if (isFenceClose(trimmed, activeFence.char, activeFence.len)) {
        activeFence = null
      }
      i += 1
      continue
    }

    const fence = parseFenceOpen(trimmed)
    if (fence !== null) {
      activeFence = fence
      out.push(line)
      i += 1
      continue
    }

    if (trimmed === ':::key' || trimmed === ':::pitfall') {
      const closeIdx = i + 1 < lines.length ? nextClose[i + 1]! : -1
      if (closeIdx !== -1) {
        const kind = trimmed.slice(3)
        const innerMd = lines
          .slice(i + 1, closeIdx)
          .join('\n')
          .trim()
        const innerHtml = parseCoreSegment(innerMd, sentinelPrefix, mathSlots, [])
        const blockHtml =
          kind === 'pitfall'
            ? `<div class="note-pitfall"><span class="note-pitfall-tag">易错</span><div class="note-pitfall-body min-w-0 flex-1">${innerHtml}</div></div>`
            : `<div class="note-key">${innerHtml}</div>`
        const idx = blockSlots.length
        blockSlots.push({
          html: blockHtml,
          raw: lines.slice(i, closeIdx + 1).join('\n'),
        })
        out.push('', `${sentinelPrefix}B${idx}E`, '')
        i = closeIdx + 1
        continue
      }
    }

    out.push(line)
    i += 1
  }

  return out.join('\n')
}

function wrapCiteChipPunctuation(html: string): string {
  const prefix = '<button type="button" class="cite-chip"'
  let cursor = 0
  let out = ''

  while (cursor < html.length) {
    const start = html.indexOf(prefix, cursor)
    if (start === -1) {
      out += html.slice(cursor)
      break
    }
    const closeEnd = html.indexOf('</button>', start)
    if (closeEnd === -1) {
      out += html.slice(cursor)
      break
    }
    const btnEnd = closeEnd + '</button>'.length
    const nextChar = html[btnEnd]
    out += html.slice(cursor, start)
    if (nextChar !== undefined && citeTrailingPunctuation.includes(nextChar)) {
      out += `<span class="inline whitespace-nowrap">${html.slice(start, btnEnd)}${nextChar}</span>`
      cursor = btnEnd + 1
    } else {
      out += html.slice(start, btnEnd)
      cursor = btnEnd
    }
  }

  return out
}

// Keep placeholders inside HTML tags escaped as raw text so formulas/blocks cannot break out of attributes
function restoreSentinelsSafe(
  html: string,
  sentinelPrefix: string,
  mathSlots: SentinelSlot[],
  blockSlots: SentinelSlot[],
): string {
  if (!html.includes(sentinelPrefix)) {
    return html
  }
  const blockExactRegex = new RegExp(`^${sentinelPrefix}B\\d+E$`)
  const blockTextRegex = new RegExp(`(?:<p>)?${sentinelPrefix}B(\\d+)E(?:<\\/p>)?`, 'g')
  const mathTextRegex = new RegExp(`${sentinelPrefix}M(\\d+)E`, 'g')
  const attrRegex = new RegExp(`${sentinelPrefix}(B|M)(\\d+)E`, 'g')

  const replaceInText = (text: string): string => {
    if (!text.includes(sentinelPrefix)) {
      return text
    }
    return text
      .replace(blockTextRegex, (_m, idxStr: string) => blockSlots[Number(idxStr)]?.html ?? '')
      .replace(mathTextRegex, (_m, idxStr: string) => mathSlots[Number(idxStr)]?.html ?? '')
  }

  const replaceInAttr = (tagText: string): string => {
    if (!tagText.includes(sentinelPrefix)) {
      return tagText
    }
    return tagText.replace(attrRegex, (_m, kind: string, idxStr: string) => {
      const slot = kind === 'B' ? blockSlots[Number(idxStr)] : mathSlots[Number(idxStr)]
      return slot ? escapeHtml(slot.raw) : ''
    })
  }

  let out = ''
  let i = 0
  let textStart = 0

  while (i < html.length) {
    if (html[i] !== '<') {
      i += 1
      continue
    }
    const blockEnd = Math.min(html.length, i + sentinelPrefix.length + 12)
    if (html.startsWith('<p>', i) && html.slice(i, blockEnd).includes(`${sentinelPrefix}B`)) {
      const closeP = html.indexOf('</p>', i + 3)
      if (closeP !== -1) {
        const inner = html.slice(i + 3, closeP)
        if (blockExactRegex.test(inner)) {
          out += replaceInText(html.slice(textStart, i))
          const idx = Number(inner.slice(sentinelPrefix.length + 1, -1))
          out += blockSlots[idx]?.html ?? ''
          i = closeP + 4
          textStart = i
          continue
        }
      }
    }

    out += replaceInText(html.slice(textStart, i))
    let j = i + 1
    let quote: string | null = null
    while (j < html.length) {
      const ch = html[j]!
      if (quote !== null) {
        if (ch === quote) {
          quote = null
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        j += 1
        break
      }
      j += 1
    }
    out += replaceInAttr(html.slice(i, j))
    i = j
    textStart = j
  }

  if (textStart < html.length) {
    out += replaceInText(html.slice(textStart))
  }
  return out
}

function parseCoreSegment(
  prepped: string,
  sentinelPrefix: string,
  mathSlots: SentinelSlot[],
  blockSlots: SentinelSlot[],
): string {
  const html = wrapCiteChipPunctuation(safeMarked.parse(prepped, { async: false }))
  return restoreSentinelsSafe(html, sentinelPrefix, mathSlots, blockSlots)
}

function renderSingleBlock(rawBlock: string): string {
  const sentinelPrefix = createUniqueSentinel(rawBlock)
  const mathSlots: SentinelSlot[] = []
  const stashMath = (tex: string, raw: string, displayMode: boolean) => {
    const idx = mathSlots.length
    const trimmed = tex.trim()
    const cacheKey = `${displayMode ? '1' : '0'}:${trimmed}`
    const rendered = renderedMathCache.getOrSet(cacheKey, () => {
      try {
        return katex.renderToString(trimmed, {
          displayMode,
          throwOnError: false,
          strict: false,
          trust: false,
          maxExpand: 1000,
          maxSize: 50,
        })
      } catch {
        return `<code>${escapeHtml(tex)}</code>`
      }
    })
    mathSlots.push({ html: rendered, raw })
    return `${sentinelPrefix}M${idx}E`
  }

  const withMath = stashMathOutsideCode(rawBlock, stashMath)
  const blockSlots: SentinelSlot[] = []
  const withContainers = stashCustomContainers(withMath, sentinelPrefix, blockSlots, mathSlots)
  return parseCoreSegment(withContainers, sentinelPrefix, mathSlots, blockSlots)
}

function isListOrIndentLine(trimmed: string, rawLine: string): boolean {
  return /^(?: {2,}|\t)/.test(rawLine) || /^(?:[-*+]|\d+[.)])(?:[ \t]|$)/.test(trimmed)
}

function splitIndependentBlocks(source: string): string[] | null {
  if (/^[ \t]{0,3}\[[^\]\n]+\]:/m.test(source)) {
    return null
  }
  const lines = source.split('\n')
  const nextNonBlankLine = new Int32Array(lines.length)
  let nextContent = lines.length
  for (let j = lines.length - 1; j >= 0; j -= 1) {
    if (lines[j]!.trim() !== '') {
      nextContent = j
    }
    nextNonBlankLine[j] = nextContent
  }

  const blocks: string[] = []
  let current: string[] = []
  let activeFence: { char: string; len: number } | null = null
  let inContainer = false
  let inDollarDisplay = false
  let inBracketDisplay = false
  let hasListOrIndent = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const trimmedEnd = line.replace(/\r$/, '')
    const trimmed = trimmedEnd.trim()

    if (activeFence !== null) {
      current.push(line)
      if (isFenceClose(trimmedEnd, activeFence.char, activeFence.len)) {
        activeFence = null
      }
      continue
    }

    if (inContainer) {
      current.push(line)
      if (trimmedEnd === ':::') {
        inContainer = false
      }
      continue
    }

    const fence = parseFenceOpen(trimmedEnd)
    if (fence !== null) {
      activeFence = fence
      current.push(line)
      continue
    }

    if (trimmedEnd === ':::key' || trimmedEnd === ':::pitfall') {
      inContainer = true
      current.push(line)
      continue
    }

    if (trimmed.includes('$$')) {
      let count = 0
      let pos = trimmed.indexOf('$$')
      while (pos !== -1) {
        if (!isEscapedAt(trimmed, pos)) {
          count += 1
        }
        pos = trimmed.indexOf('$$', pos + 2)
      }
      if (count % 2 === 1) {
        inDollarDisplay = !inDollarDisplay
      }
    }

    if (trimmed.includes('\\[') || trimmed.includes('\\]')) {
      let pos = 0
      while (pos < trimmed.length) {
        if (trimmed[pos] === '\\' && !isEscapedAt(trimmed, pos)) {
          if (trimmed[pos + 1] === '[') {
            inBracketDisplay = true
          } else if (trimmed[pos + 1] === ']') {
            inBracketDisplay = false
          }
        }
        pos += 1
      }
    }

    if (trimmed === '' && !inDollarDisplay && !inBracketDisplay) {
      const nextNonBlank = i + 1 < lines.length ? nextNonBlankLine[i + 1]! : lines.length
      if (nextNonBlank >= lines.length) {
        break
      }
      const nextRaw = lines[nextNonBlank]!
      const nextTrimmed = nextRaw.trim()
      const nextIsListOrIndent = isListOrIndentLine(nextTrimmed, nextRaw)
      const nextIsSetext = /^(?:=+|-+)$/.test(nextTrimmed)
      if (!(hasListOrIndent && nextIsListOrIndent) && !nextIsSetext && current.length > 0) {
        blocks.push(current.join('\n'))
        current = []
        hasListOrIndent = false
        i = nextNonBlank - 1
        continue
      }
    }

    if (isListOrIndentLine(trimmed, trimmedEnd)) {
      hasListOrIndent = true
    }
    current.push(line)
  }

  if (current.length > 0) {
    blocks.push(current.join('\n'))
  }
  return blocks
}

function renderLatexAndMarkdown(source: string): string {
  return renderedMarkdownCache.getOrSet(source, () => {
    const blocks = splitIndependentBlocks(source)
    if (blocks === null || blocks.length <= 1) {
      return renderSingleBlock(source)
    }
    return blocks.map(block => renderedBlockCache.getOrSet(block, () => renderSingleBlock(block))).join('')
  })
}

export function RichMarkdown(props: {
  content: string
  class?: JSX.ClassValue
  onCiteClick?: ((target: CitationTarget) => void) | undefined
}) {
  const renderedHtml = createMemo(() => renderLatexAndMarkdown(props.content))

  function handleClick(event: MouseEvent) {
    const target = event.target as HTMLElement | null
    const chip = target?.closest<HTMLElement>('[data-cite]')
    const ref = chip?.dataset['cite']
    if (ref !== undefined && ref !== '' && props.onCiteClick) {
      const parsed = parseCitationRef(ref)
      if (parsed) {
        props.onCiteClick(parsed)
      }
    }
  }

  // eslint-disable-next-line solid/no-innerhtml
  return <div class={['rich-md', props.class]} innerHTML={renderedHtml()} onClick={handleClick} />
}
