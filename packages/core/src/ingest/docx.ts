import { Buffer } from 'node:buffer'
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'

const endOfCentralDirSignature = Buffer.from('PK\u0005\u0006', 'latin1').readUInt32LE(0)
const centralHeaderSignature = Buffer.from('PK\u0001\u0002', 'latin1').readUInt32LE(0)
const localHeaderSignature = Buffer.from('PK\u0003\u0004', 'latin1').readUInt32LE(0)
const maxDocxArchiveBytes = 200 * 1024 * 1024
const maxDocxEntryBytes = 32 * 1024 * 1024
const maxDocxTableCells = 1_000_000
const maxDocxMarkdownChars = 32 * 1024 * 1024

const zip64Sentinel = 4_294_967_295

function decodeCodePoint(code: number, fallback: string): string {
  if (code === 0) {
    return ''
  }
  return Number.isInteger(code) && code > 0 && code <= 1_114_111 && (code < 55_296 || code > 57_343)
    ? String.fromCodePoint(code)
    : fallback
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex: string) => decodeCodePoint(Number.parseInt(hex, 16), match))
    .replace(/&#(\d+);/g, (match, dec: string) => decodeCodePoint(Number.parseInt(dec, 10), match))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function isSafeZipEntryName(entryName: string): boolean {
  if (!entryName || entryName.includes('\0') || entryName.startsWith('/') || entryName.includes('\\')) {
    return false
  }
  const segments = entryName.split('/')
  return segments.every(seg => seg !== '..' && seg !== '.')
}

function readZipBufferBounded(bufferOrPath: Buffer | string): Buffer {
  if (Buffer.isBuffer(bufferOrPath)) {
    if (bufferOrPath.byteLength > maxDocxArchiveBytes) {
      throw new Error(`DOCX archive exceeds ${maxDocxArchiveBytes} byte limit`)
    }
    return bufferOrPath
  }

  const fd = openSync(bufferOrPath, 'r')
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) {
      throw new Error(`Invalid DOCX path: not a regular file`)
    }
    if (st.size > maxDocxArchiveBytes) {
      throw new Error(`DOCX archive exceeds ${maxDocxArchiveBytes} byte limit`)
    }
    const buf = readFileSync(fd)
    if (buf.byteLength > maxDocxArchiveBytes) {
      throw new Error(`DOCX archive exceeds ${maxDocxArchiveBytes} byte limit`)
    }
    return buf
  } finally {
    closeSync(fd)
  }
}

function extractZipEntryBuffer(zipBuffer: Buffer, targetEntry: string): Buffer {
  if (zipBuffer.length < 22) {
    throw new Error('Invalid DOCX archive: buffer too small')
  }

  const minOffset = Math.max(0, zipBuffer.length - 65_557)
  let endOfCentralDirOffset = -1
  for (let offset = zipBuffer.length - 22; offset >= minOffset; offset -= 1) {
    if (zipBuffer.readUInt32LE(offset) === endOfCentralDirSignature) {
      endOfCentralDirOffset = offset
      break
    }
  }
  if (endOfCentralDirOffset === -1) {
    throw new Error('Invalid DOCX archive: missing End of Central Directory')
  }

  const centralEntryCount = zipBuffer.readUInt16LE(endOfCentralDirOffset + 10)
  const centralDirOffset = zipBuffer.readUInt32LE(endOfCentralDirOffset + 16)
  if (centralDirOffset > endOfCentralDirOffset) {
    throw new Error('Invalid DOCX archive: corrupt Central Directory offset')
  }

  let cursor = centralDirOffset
  for (let i = 0; i < centralEntryCount; i += 1) {
    if (cursor + 46 > endOfCentralDirOffset || zipBuffer.readUInt32LE(cursor) !== centralHeaderSignature) {
      throw new Error('Invalid DOCX archive: corrupt Central Directory entry')
    }

    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10)
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20)
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24)
    const nameLen = zipBuffer.readUInt16LE(cursor + 28)
    const extraLen = zipBuffer.readUInt16LE(cursor + 30)
    const commentLen = zipBuffer.readUInt16LE(cursor + 32)
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42)
    const nameEnd = cursor + 46 + nameLen
    if (nameEnd > endOfCentralDirOffset) {
      throw new Error('Invalid DOCX archive: truncated Central Directory entry name')
    }
    const entryName = zipBuffer.toString('utf8', cursor + 46, nameEnd)
    if (!isSafeZipEntryName(entryName)) {
      throw new Error(`Unsafe ZIP entry name: ${entryName}`)
    }

    if (entryName === targetEntry) {
      if (
        compressedSize === zip64Sentinel ||
        uncompressedSize === zip64Sentinel ||
        localHeaderOffset === zip64Sentinel
      ) {
        throw new Error(`Unsupported ZIP64 entry for ${targetEntry}`)
      }
      if (uncompressedSize > maxDocxEntryBytes) {
        throw new Error(`DOCX entry ${targetEntry} exceeds size limit (${uncompressedSize} bytes)`)
      }
      if (
        localHeaderOffset + 30 > centralDirOffset ||
        zipBuffer.readUInt32LE(localHeaderOffset) !== localHeaderSignature
      ) {
        throw new Error(`Invalid DOCX archive: corrupt local header for ${targetEntry}`)
      }
      const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26)
      const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28)
      const localNameStart = localHeaderOffset + 30
      const dataStart = localNameStart + localNameLen + localExtraLen
      const dataEnd = dataStart + compressedSize
      if (dataEnd > centralDirOffset) {
        throw new Error(`Invalid DOCX archive: truncated payload for ${targetEntry}`)
      }
      const localEntryName = zipBuffer.toString('utf8', localNameStart, localNameStart + localNameLen)
      if (localEntryName !== entryName) {
        throw new Error(`Invalid DOCX archive: mismatched local entry name for ${targetEntry}`)
      }
      const compressedSlice = zipBuffer.subarray(dataStart, dataEnd)
      if (compressionMethod === 0) {
        if (compressedSlice.length > maxDocxEntryBytes) {
          throw new Error(`DOCX entry ${targetEntry} exceeds size limit`)
        }
        return compressedSlice
      }
      if (compressionMethod === 8) {
        return inflateRawSync(compressedSlice, { maxOutputLength: maxDocxEntryBytes })
      }
      throw new Error(`Unsupported ZIP compression method ${compressionMethod} for ${targetEntry}`)
    }

    cursor += 46 + nameLen + extraLen + commentLen
  }

  throw new Error(`Invalid DOCX archive: missing ${targetEntry}`)
}

function parseHeadingLevelFromAttrSlice(attrSlice: string): number | undefined {
  const valMatch = attrSlice.match(/\sw:val="([^"]*)"/)
  const styleVal = valMatch?.[1]?.trim() ?? ''
  if (/^(?:Heading\s*1|1)$/i.test(styleVal)) {
    return 1
  }
  if (/^(?:Heading\s*2|2)$/i.test(styleVal)) {
    return 2
  }
  if (/^(?:Heading\s*3|3)$/i.test(styleVal)) {
    return 3
  }
  return undefined
}

function formatParagraphText(text: string, headingLevel: number | undefined): string {
  if (!text) {
    return ''
  }
  if (headingLevel !== undefined) {
    return `${'#'.repeat(headingLevel)} ${text}`
  }
  if (!text.includes('\n') && text.length <= 40 && /^[一二三四五六七八九十]+、\S/.test(text)) {
    return `## ${text}`
  }
  return text
}

interface TableRowRecord {
  joinedCells: string
  cellCount: number
}

function formatTableRowsMarkdown(rows: readonly TableRowRecord[], maxCols: number): string {
  if (rows.length === 0 || maxCols === 0) {
    return ''
  }
  if (rows.length > Math.floor(maxDocxTableCells / maxCols)) {
    throw new Error('DOCX table exceeds maximum cell limit')
  }

  const formatRow = (row: TableRowRecord): string => {
    const missing = maxCols - row.cellCount
    if (missing <= 0) {
      return `| ${row.joinedCells} |`
    }
    return `| ${row.joinedCells}${' | '.repeat(missing)} |`
  }

  const headerLine = formatRow(rows[0]!)
  const separatorLine = `|${' --- |'.repeat(maxCols)}`
  const lines = [headerLine, separatorLine]
  let totalChars = headerLine.length + separatorLine.length + 1
  for (let i = 1; i < rows.length; i += 1) {
    const line = formatRow(rows[i]!)
    totalChars += line.length + 1
    if (totalChars > maxDocxMarkdownChars) {
      throw new Error('DOCX markdown output exceeds size limit')
    }
    lines.push(line)
  }
  return lines.join('\n')
}

function isTagNameDelimiter(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 47 || code === 62
}

function findBodyBounds(xml: string): { start: number; end: number } {
  const openIdx = xml.indexOf('<w:body')
  if (openIdx === -1) {
    return { start: 0, end: xml.length }
  }
  const afterOpen = openIdx + 7
  if (afterOpen < xml.length && !isTagNameDelimiter(xml.charCodeAt(afterOpen))) {
    return { start: 0, end: xml.length }
  }
  const openEnd = xml.indexOf('>', openIdx)
  if (openEnd === -1) {
    return { start: 0, end: xml.length }
  }
  const closeIdx = xml.lastIndexOf('</w:body>')
  return {
    start: openEnd + 1,
    end: closeIdx > openEnd ? closeIdx : xml.length,
  }
}

export function extractDocxMarkdown(bufferOrPath: Buffer | string): string {
  const zipBuffer = readZipBufferBounded(bufferOrPath)
  const documentXml = extractZipEntryBuffer(zipBuffer, 'word/document.xml').toString('utf8')
  const { start: bodyStart, end: bodyEnd } = findBodyBounds(documentXml)

  const blocks: string[] = []
  let totalMarkdownChars = 0
  const pushBlock = (block: string) => {
    if (!block) {
      return
    }
    const nextTotal = totalMarkdownChars + (blocks.length > 0 ? 2 : 0) + block.length
    if (nextTotal > maxDocxMarkdownChars) {
      throw new Error('DOCX markdown output exceeds size limit')
    }
    totalMarkdownChars = nextTotal
    blocks.push(block)
  }

  let tblDepth = 0
  let inRow = false
  let inCell = false
  let tableRows: TableRowRecord[] = []
  let maxCols = 0
  let rowCells: string[] = []
  let cellParagraphs: string[] = []

  let pDepth = 0
  let paragraphParts: string[] = []
  let headingLevel: number | undefined

  let pos = bodyStart
  while (pos < bodyEnd) {
    const lt = documentXml.indexOf('<', pos)
    if (lt === -1 || lt >= bodyEnd) {
      break
    }

    if (documentXml.startsWith('<!--', lt)) {
      const end = documentXml.indexOf('-->', lt + 4)
      if (end === -1 || end >= bodyEnd) {
        break
      }
      pos = end + 3
      continue
    }
    if (documentXml.startsWith('<![CDATA[', lt)) {
      const end = documentXml.indexOf(']]>', lt + 9)
      if (end === -1 || end >= bodyEnd) {
        break
      }
      pos = end + 3
      continue
    }
    if (documentXml.startsWith('<?', lt)) {
      const end = documentXml.indexOf('?>', lt + 2)
      if (end === -1 || end >= bodyEnd) {
        break
      }
      pos = end + 2
      continue
    }

    const gt = documentXml.indexOf('>', lt + 1)
    if (gt === -1 || gt >= bodyEnd) {
      break
    }

    const isClose = lt + 1 < gt && documentXml.charCodeAt(lt + 1) === 47
    const isSelfClosing = !isClose && gt > lt + 1 && documentXml.charCodeAt(gt - 1) === 47
    const nameStart = isClose ? lt + 2 : lt + 1
    let nameEnd = nameStart
    while (nameEnd < gt && !isTagNameDelimiter(documentXml.charCodeAt(nameEnd))) {
      nameEnd += 1
    }
    const tagName = documentXml.slice(nameStart, nameEnd)

    if (tagName === 'w:tbl') {
      if (isClose) {
        if (tblDepth === 1) {
          pushBlock(formatTableRowsMarkdown(tableRows, maxCols))
          tableRows = []
          maxCols = 0
          inRow = false
          inCell = false
        }
        if (tblDepth > 0) {
          tblDepth -= 1
        }
      } else if (!isSelfClosing) {
        tblDepth += 1
        if (tblDepth === 1) {
          tableRows = []
          maxCols = 0
          inRow = false
          inCell = false
        }
      }
    } else if (tagName === 'w:tr' && tblDepth === 1) {
      if (isClose) {
        if (inRow && rowCells.length > 0) {
          if (rowCells.length > maxCols) {
            maxCols = rowCells.length
          }
          tableRows.push({ joinedCells: rowCells.join(' | '), cellCount: rowCells.length })
        }
        inRow = false
        inCell = false
      } else if (!isSelfClosing) {
        inRow = true
        inCell = false
        rowCells = []
      }
    } else if (tagName === 'w:tc' && tblDepth === 1 && inRow) {
      if (isClose) {
        if (inCell) {
          rowCells.push(cellParagraphs.join('<br>').replace(/\|/g, '\\|'))
        }
        inCell = false
      } else if (!isSelfClosing) {
        inCell = true
        cellParagraphs = []
      }
    } else if (tagName === 'w:p' && (tblDepth === 0 || (tblDepth === 1 && inCell))) {
      if (isClose) {
        if (pDepth === 1) {
          const text = paragraphParts
            .join('')
            .replace(/\0/g, '')
            .replace(/[ \t]+\n/g, '\n')
            .trim()
          if (tblDepth === 1 && inCell) {
            const cellText = text.replace(/\s*\n\s*/g, ' ')
            if (cellText) {
              cellParagraphs.push(cellText)
            }
          } else if (tblDepth === 0) {
            pushBlock(formatParagraphText(text, headingLevel))
          }
          paragraphParts = []
          headingLevel = undefined
        }
        if (pDepth > 0) {
          pDepth -= 1
        }
      } else if (!isSelfClosing) {
        pDepth += 1
        if (pDepth === 1) {
          paragraphParts = []
          headingLevel = undefined
        }
      }
    } else if (pDepth >= 1) {
      if (tagName === 'w:pStyle' && !isClose && tblDepth === 0 && headingLevel === undefined) {
        headingLevel = parseHeadingLevelFromAttrSlice(documentXml.slice(nameEnd, gt))
      } else if (tagName === 'w:tab' && !isClose) {
        paragraphParts.push('\t')
      } else if ((tagName === 'w:br' || tagName === 'w:cr') && !isClose) {
        paragraphParts.push('\n')
      } else if (tagName === 'w:t' && !isClose && !isSelfClosing) {
        const nextLt = documentXml.indexOf('<', gt + 1)
        const textEnd = nextLt === -1 || nextLt > bodyEnd ? bodyEnd : nextLt
        if (textEnd > gt + 1) {
          paragraphParts.push(decodeXmlEntities(documentXml.slice(gt + 1, textEnd)))
        }
        pos = textEnd
        continue
      }
    }

    pos = gt + 1
  }

  return blocks.join('\n\n')
}
