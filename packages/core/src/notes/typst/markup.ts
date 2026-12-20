import { noteInlineMarkTags } from '../annotations.ts'
import { convertLatexBodyToTypst } from './latex-to-typst.ts'
import { escapeTypstText, formatTypstString } from './templates.ts'

const inlineMarkTypstRegex = new RegExp(`\\[\\[(${noteInlineMarkTags.join('|')}):((?:(?!\\]\\]|\\n).)+)\\]\\]`, 'g')
const inlineConstructProbeRegex = /[`$*[\]\\]/
const baseSlotPrefix = 'TYPSTSLOT'
const slotPrefixPattern = /TYPSTSLOTX*/g

function makeSlotPrefix(source: string): string {
  if (!source.includes(baseSlotPrefix)) {
    return baseSlotPrefix
  }
  slotPrefixPattern.lastIndex = 0
  let maxMatchedLength = baseSlotPrefix.length
  for (let match = slotPrefixPattern.exec(source); match !== null; match = slotPrefixPattern.exec(source)) {
    if (match[0].length > maxMatchedLength) {
      maxMatchedLength = match[0].length
    }
  }
  return `${baseSlotPrefix}${'X'.repeat(maxMatchedLength - baseSlotPrefix.length + 1)}`
}

function stripCitationsFromMarkdown(raw: string): string {
  return raw
    .replace(/（(?:\s*(?:详见|参见|见|来源[：:]?))?\s*\[[^\]]+\]\(#cite:[^)]+\)\s*）/g, '')
    .replace(
      /(?:[，,;；]\s*)?(?:详见|参见)\s*\[[^\]]+\]\(#cite:[^)]+\)(?:\s*[与和及、]\s*\[[^\]]+\]\(#cite:[^)]+\))*/g,
      '',
    )
    .replace(/\s*\[[^\]]+\]\(#cite:[^)]+\)/g, '')
    .replace(/\s*[与和及]\s*([。；，])/g, '$1')
    .replace(/[ \t]+([，。；！？、])/g, '$1')
    .trim()
}

function restoreSlots(text: string, tag: string, slots: string[], slotPrefix: string): string {
  if (slots.length === 0) {
    return text
  }
  const pattern = new RegExp(`${slotPrefix}${tag}(\\d+)END`, 'g')
  return text.replace(pattern, (_m, i: string) => slots[Number(i)] ?? '')
}

function escapeInlineMarkdown(raw: string, slotPrefix: string): string {
  if (!raw.includes('**')) {
    return escapeTypstText(raw)
  }
  const boldSlots: string[] = []
  const out = raw.replace(/\*\*([^*]+)\*\*/g, (_m, inner: string) => {
    const idx = boldSlots.length
    boldSlots.push(`*${escapeTypstText(inner)}*`)
    return `${slotPrefix}B${idx}END`
  })
  return restoreSlots(escapeTypstText(out), 'B', boldSlots, slotPrefix)
}

export function convertMarkdownSegmentToTypst(raw: string, includeCitations: boolean): string {
  const sanitizedRaw = raw.replace(/\0/g, '')
  const preCleaned = includeCitations ? sanitizedRaw : stripCitationsFromMarkdown(sanitizedRaw)
  if (!inlineConstructProbeRegex.test(preCleaned)) {
    return escapeTypstText(preCleaned)
  }

  const slotPrefix = makeSlotPrefix(preCleaned)
  const codeSlots: string[] = []
  const mathSlots: string[] = []
  const macroSlots: string[] = []

  const stashCode = (code: string) => {
    const idx = codeSlots.length
    codeSlots.push(`#raw(${formatTypstString(code)})`)
    return `${slotPrefix}K${idx}END`
  }

  const stashMath = (latex: string, display: boolean) => {
    const idx = mathSlots.length
    const body = convertLatexBodyToTypst(latex)
    mathSlots.push(display ? `$ ${body} $` : `$${body}$`)
    return `${slotPrefix}M${idx}END`
  }

  const stashMacro = (typstCode: string) => {
    const idx = macroSlots.length
    macroSlots.push(typstCode)
    return `${slotPrefix}C${idx}END`
  }

  // Extract inline code before math so literal `$` inside code spans stays inert
  let prepped = preCleaned
    .replace(/`([^`\n]+)`/g, (_m, code: string) => stashCode(code))
    .replace(/\\\[([\s\S]*?)\\\]/g, (_m, tex: string) => stashMath(tex, true))
    .replace(/\$\$([\s\S]*?)\$\$/g, (_m, tex: string) => stashMath(tex, true))
    .replace(/\\\(([\s\S]*?)\\\)/g, (_m, tex: string) => stashMath(tex, false))
    .replace(/(?<!\\)\$([^$\n]+)\$/g, (_m, tex: string) => stashMath(tex, false))

  if (includeCitations) {
    prepped = prepped.replace(/\[([^\]]+)\]\(#cite:[^)]+\)/g, (_m, label: string) =>
      stashMacro(`#text(size: 8.5pt, fill: blue-pen)[（${escapeTypstText(label)}）]`),
    )
  }

  prepped = prepped.replace(inlineMarkTypstRegex, (_m, tag: string, inner: string) => {
    const formattedInner = restoreSlots(escapeInlineMarkdown(inner, slotPrefix), 'K', codeSlots, slotPrefix)
    return stashMacro(`#${tag}[${restoreSlots(formattedInner, 'M', mathSlots, slotPrefix)}]`)
  })

  prepped = escapeInlineMarkdown(prepped, slotPrefix)
  prepped = restoreSlots(prepped, 'C', macroSlots, slotPrefix)
  prepped = restoreSlots(prepped, 'K', codeSlots, slotPrefix)
  return restoreSlots(prepped, 'M', mathSlots, slotPrefix)
}

function measureTableCellWidth(cell: string): number {
  return cell
    .replace(/\[\[[a-z]+:([^\]\n]+)\]\]/g, '$1')
    .replace(/[$\\{}]/g, '')
    .trim().length
}

function parseTableBlock(
  lines: readonly string[],
  startIdx: number,
  endIdx: number,
  includeCitations: boolean,
): string | undefined {
  if (endIdx - startIdx < 2) {
    return undefined
  }
  const splitRow = (line: string) =>
    line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map(cell => cell.trim())

  const headers = splitRow(lines[startIdx]!)
  const separator = splitRow(lines[startIdx + 1]!)
  if (headers.length === 0 || !separator.every(cell => /^:?-{2,}:?$/.test(cell))) {
    return undefined
  }

  const colMaxLens = headers.map(measureTableCellWidth)
  const dataRows: string[] = []
  const headerCells = headers.map(h => `[${convertMarkdownSegmentToTypst(h, includeCitations)}]`).join(', ')

  for (let rowIdx = startIdx + 2; rowIdx < endIdx; rowIdx += 1) {
    const cells = splitRow(lines[rowIdx]!)
    for (let colIdx = 0; colIdx < headers.length; colIdx += 1) {
      const cell = cells[colIdx] ?? ''
      const width = measureTableCellWidth(cell)
      if (width > colMaxLens[colIdx]!) {
        colMaxLens[colIdx] = width
      }
      dataRows.push(`[${convertMarkdownSegmentToTypst(cell, includeCitations)}]`)
    }
  }

  const colSpec = `(${colMaxLens.map(maxLen => (maxLen <= 5 ? 'auto' : maxLen <= 14 ? '1fr' : '1.8fr')).join(', ')})`
  const rowsArg = dataRows.length > 0 ? `,\n  ${dataRows.join(',\n  ')}` : ''
  return `#notes-table(\n  ${colSpec},\n  (${headerCells})${rowsArg},\n)`
}

function formatLinePrefix(trimmedLine: string): string {
  const headingMatch = trimmedLine.match(/^#{1,4}\s+(\S.*)$/)
  if (headingMatch) {
    return `**${headingMatch[1]!.trim()}**`
  }
  if (/^>\s+/.test(trimmedLine)) {
    return trimmedLine.replace(/^>\s+/, '')
  }
  return trimmedLine.replace(/^[-*]\s+/, '• ')
}

function convertMarkdownBlocks(
  lines: readonly string[],
  startIdx: number,
  endIdx: number,
  includeCitations: boolean,
  displayMathSlots: string[],
  displayTokenPattern: RegExp,
): string {
  const blocks: string[] = []
  let idx = startIdx

  while (idx < endIdx) {
    const trimmed = lines[idx]!.trim()

    if (!trimmed) {
      idx += 1
      continue
    }

    const dispMatch = trimmed.match(displayTokenPattern)
    if (dispMatch) {
      blocks.push(displayMathSlots[Number(dispMatch[1])] ?? '')
      idx += 1
      continue
    }

    if (trimmed === ':::key' || trimmed === ':::pitfall') {
      const macroName = trimmed === ':::key' ? 'key' : 'pitfall'
      idx += 1
      const innerStart = idx
      while (idx < endIdx && lines[idx]!.trim() !== ':::') {
        idx += 1
      }
      const innerEnd = idx
      if (idx < endIdx) {
        idx += 1
      }
      const innerBody = convertMarkdownBlocks(
        lines,
        innerStart,
        innerEnd,
        includeCitations,
        displayMathSlots,
        displayTokenPattern,
      )
      blocks.push(`#${macroName}[${innerBody}]`)
      continue
    }

    if (trimmed.startsWith('|')) {
      const tableStart = idx
      while (idx < endIdx && lines[idx]!.trim().startsWith('|')) {
        idx += 1
      }
      const typstTable = parseTableBlock(lines, tableStart, idx, includeCitations)
      if (typstTable !== undefined) {
        blocks.push(typstTable)
      } else {
        const fallbackLines: string[] = []
        for (let t = tableStart; t < idx; t += 1) {
          fallbackLines.push(convertMarkdownSegmentToTypst(lines[t]!, includeCitations))
        }
        blocks.push(fallbackLines.join('\\\n'))
      }
      continue
    }

    const paraLines: string[] = []
    while (idx < endIdx) {
      const cur = lines[idx]!.trim()
      if (!cur || cur === ':::key' || cur === ':::pitfall' || cur.startsWith('|') || displayTokenPattern.test(cur)) {
        break
      }
      paraLines.push(convertMarkdownSegmentToTypst(formatLinePrefix(cur), includeCitations))
      idx += 1
    }
    blocks.push(paraLines.join('\\\n'))
  }

  return blocks.join('\n\n')
}

export function convertNoteMarkdownToTypst(markdown: string, includeCitations: boolean): string {
  // Stash multi-line display math before splitting paragraphs so line joins do not corrupt $$...$$ blocks
  const normalized = markdown.replace(/\0/g, '').replace(/\r\n/g, '\n')
  const slotPrefix = makeSlotPrefix(normalized)
  const displayMathSlots: string[] = []
  const stashDisplayMath = (tex: string) => {
    const idx = displayMathSlots.length
    displayMathSlots.push(`$ ${convertLatexBodyToTypst(tex)} $`)
    return `\n${slotPrefix}D${idx}END\n`
  }

  const prepped = normalized
    .replace(/\\\[([\s\S]*?)\\\]/g, (_m, tex: string) => stashDisplayMath(tex))
    .replace(/\$\$([\s\S]*?)\$\$/g, (_m, tex: string) => stashDisplayMath(tex))

  const displayTokenPattern = new RegExp(`^${slotPrefix}D(\\d+)END$`)
  const lines = prepped.split('\n')
  return convertMarkdownBlocks(lines, 0, lines.length, includeCitations, displayMathSlots, displayTokenPattern)
}
