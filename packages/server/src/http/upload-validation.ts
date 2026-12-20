import { Buffer } from 'node:buffer'
import { open } from 'node:fs/promises'

export type UploadValidationResult = { ok: true; mimeType: string } | { ok: false; error: string }

const textMimeTypes: Record<string, string> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.srt': 'text/plain',
  '.vtt': 'text/vtt',
}

const pdfSignature = Buffer.from('%PDF-', 'ascii')
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const jpegSignature = Buffer.from([255, 216, 255])
const riffSignature = Buffer.from('RIFF', 'ascii')
const webpSignature = Buffer.from('WEBP', 'ascii')
const waveSignature = Buffer.from('WAVE', 'ascii')
const id3Signature = Buffer.from('ID3', 'ascii')
const adifSignature = Buffer.from('ADIF', 'ascii')
const oggSignature = Buffer.from('OggS', 'ascii')
const flacSignature = Buffer.from('fLaC', 'ascii')
const ftypSignature = Buffer.from('ftyp', 'ascii')
const ebmlSignature = Buffer.from([26, 69, 223, 163])
const zipLocalHeaderSignature = Buffer.from([80, 75, 3, 4])
const zipEndOfCentralDirSignature = 101_010_256
const zipCentralHeaderSignature = 33_639_248
const zip64Sentinel = 4_294_967_295

const maxZipTailBytes = 65_557
const maxZipCentralDirBytes = 4 * 1024 * 1024
const maxZipEntries = 20_000
const headerProbeBytes = 4096
const textChunkBytes = 65_536

const legacyQuickTimeAtoms = new Set(['moov', 'mdat', 'wide', 'free', 'skip'])
const m4aMajorBrands = new Set(['M4A ', 'M4B ', 'M4P ', 'isom', 'iso2', 'mp41', 'mp42', 'dash', 'mmp4'])
const mp4DisallowedMajorBrands = new Set(['qt  ', 'M4A ', 'M4B ', 'M4P '])

function hasSignatureAt(buf: Buffer, sig: Buffer, offset = 0): boolean {
  return buf.length >= offset + sig.length && buf.subarray(offset, offset + sig.length).equals(sig)
}

function isPrintableAscii(buf: Buffer, start: number, end: number): boolean {
  if (buf.length < end) {
    return false
  }
  for (let i = start; i < end; i += 1) {
    const byte = buf[i]!
    if (byte < 32 || byte > 126) {
      return false
    }
  }
  return true
}

function isMp3Header(header: Buffer): boolean {
  if (hasSignatureAt(header, id3Signature)) {
    return true
  }
  if (header.length < 2) {
    return false
  }
  const b0 = header[0]!
  const b1 = header[1]!
  const versionBits = (b1 >> 3) & 0x03
  const layerBits = (b1 >> 1) & 0x03
  return b0 === 255 && (b1 & 224) === 224 && versionBits !== 1 && layerBits !== 0
}

function isAacHeader(header: Buffer): boolean {
  if (hasSignatureAt(header, adifSignature)) {
    return true
  }
  if (header.length < 2) {
    return false
  }
  // ADTS frame sync uses layer bits 00, distinguishing it from MP3 Layer I-III
  return header[0] === 255 && (header[1]! & 246) === 240
}

function readFtypInfo(
  header: Buffer,
  fileSize: number,
): { majorBrand: string; compatibleBrands: string[] } | undefined {
  if (header.length < 16 || !hasSignatureAt(header, ftypSignature, 4)) {
    return undefined
  }
  const boxSize = header.readUInt32BE(0)
  let majorBrandOffset = 8
  let compatibleOffset = 16
  let effectiveEnd: number

  if (boxSize === 1) {
    if (header.length < 24) {
      return undefined
    }
    const largeSize = header.readBigUInt64BE(8)
    if (largeSize < 24n || largeSize > BigInt(fileSize)) {
      return undefined
    }
    majorBrandOffset = 16
    compatibleOffset = 24
    effectiveEnd = largeSize < BigInt(header.length) ? Number(largeSize) : header.length
  } else {
    if (boxSize < 16 || boxSize > fileSize) {
      return undefined
    }
    effectiveEnd = Math.min(header.length, boxSize)
  }

  if (!isPrintableAscii(header, majorBrandOffset, majorBrandOffset + 4)) {
    return undefined
  }
  const majorBrand = header.toString('ascii', majorBrandOffset, majorBrandOffset + 4)
  const compatibleBrands: string[] = []
  for (let offset = compatibleOffset; offset + 4 <= effectiveEnd; offset += 4) {
    if (isPrintableAscii(header, offset, offset + 4)) {
      compatibleBrands.push(header.toString('ascii', offset, offset + 4))
    }
  }
  return { majorBrand, compatibleBrands }
}

function isLegacyQuickTimeHeader(header: Buffer, fileSize: number): boolean {
  if (header.length < 8) {
    return false
  }
  const boxSize = header.readUInt32BE(0)
  const atomType = header.toString('ascii', 4, 8)
  return legacyQuickTimeAtoms.has(atomType) && (boxSize === 1 || (boxSize >= 8 && boxSize <= fileSize))
}

function readEbmlVint(buf: Buffer, offset: number): { value: number; length: number } | undefined {
  if (offset >= buf.length) {
    return undefined
  }
  const first = buf[offset]!
  if (first === 0) {
    return undefined
  }
  let mask = 0x80
  let length = 1
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1
    length += 1
  }
  if (length > 8 || offset + length > buf.length) {
    return undefined
  }
  let value = first & (mask - 1)
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + buf[offset + i]!
  }
  return { value, length }
}

function readEbmlDocType(header: Buffer): string | undefined {
  if (!hasSignatureAt(header, ebmlSignature)) {
    return undefined
  }
  const headerSize = readEbmlVint(header, 4)
  if (!headerSize) {
    return undefined
  }
  let cursor = 4 + headerSize.length
  const headerEnd = Math.min(header.length, cursor + headerSize.value)
  while (cursor < headerEnd) {
    const idFirst = header[cursor]!
    let idLen = 1
    if ((idFirst & 0x80) !== 0) {
      idLen = 1
    } else if ((idFirst & 0x40) !== 0) {
      idLen = 2
    } else if ((idFirst & 0x20) !== 0) {
      idLen = 3
    } else if ((idFirst & 0x10) !== 0) {
      idLen = 4
    } else {
      return undefined
    }
    if (cursor + idLen > headerEnd) {
      return undefined
    }
    const isDocType = idLen === 2 && header[cursor] === 0x42 && header[cursor + 1] === 0x82
    cursor += idLen
    const elemSize = readEbmlVint(header, cursor)
    if (!elemSize) {
      return undefined
    }
    cursor += elemSize.length
    if (cursor + elemSize.value > headerEnd) {
      return undefined
    }
    if (isDocType) {
      return header
        .toString('ascii', cursor, cursor + elemSize.value)
        .replace(/\0+$/, '')
        .toLowerCase()
    }
    cursor += elemSize.value
  }
  return undefined
}

async function readExactRange(
  handle: Awaited<ReturnType<typeof open>>,
  position: number,
  length: number,
): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length)
  let totalRead = 0
  while (totalRead < length) {
    const { bytesRead } = await handle.read(buf, totalRead, length - totalRead, position + totalRead)
    if (bytesRead === 0) {
      return buf.subarray(0, totalRead)
    }
    totalRead += bytesRead
  }
  return buf
}

async function hasDocxDocumentEntry(
  handle: Awaited<ReturnType<typeof open>>,
  fileSize: number,
  header: Buffer,
): Promise<boolean> {
  if (fileSize < 22 || !hasSignatureAt(header, zipLocalHeaderSignature)) {
    return false
  }
  const tailLen = Math.min(fileSize, maxZipTailBytes)
  const tailStart = fileSize - tailLen
  const tail = await readExactRange(handle, tailStart, tailLen)

  let eocdOffset = -1
  for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) === zipEndOfCentralDirSignature) {
      eocdOffset = offset
      break
    }
  }
  if (eocdOffset < 0) {
    return false
  }
  const entryCount = tail.readUInt16LE(eocdOffset + 10)
  const centralDirSize = tail.readUInt32LE(eocdOffset + 12)
  const centralDirOffset = tail.readUInt32LE(eocdOffset + 16)
  if (
    entryCount === 0 ||
    entryCount > maxZipEntries ||
    centralDirSize === zip64Sentinel ||
    centralDirOffset === zip64Sentinel ||
    centralDirSize > maxZipCentralDirBytes ||
    centralDirOffset + centralDirSize > tailStart + eocdOffset
  ) {
    return false
  }

  const centralDir = await readExactRange(handle, centralDirOffset, centralDirSize)
  if (centralDir.length < centralDirSize) {
    return false
  }

  let cursor = 0
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > centralDir.length || centralDir.readUInt32LE(cursor) !== zipCentralHeaderSignature) {
      return false
    }
    const nameLen = centralDir.readUInt16LE(cursor + 28)
    const extraLen = centralDir.readUInt16LE(cursor + 30)
    const commentLen = centralDir.readUInt16LE(cursor + 32)
    const nameEnd = cursor + 46 + nameLen
    const nextCursor = nameEnd + extraLen + commentLen
    if (nextCursor > centralDir.length) {
      return false
    }
    const entryName = centralDir.toString('utf8', cursor + 46, nameEnd)
    if (entryName === 'word/document.xml') {
      return true
    }
    cursor = nextCursor
  }
  return false
}

async function isValidUtf8TextFile(handle: Awaited<ReturnType<typeof open>>): Promise<boolean> {
  const chunk = Buffer.allocUnsafe(textChunkBytes)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let position = 0
  try {
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
      if (bytesRead === 0) {
        break
      }
      const slice = chunk.subarray(0, bytesRead)
      if (slice.includes(0x00)) {
        return false
      }
      decoder.decode(slice, { stream: true })
      position += bytesRead
    }
    decoder.decode()
    return true
  } catch {
    return false
  }
}

export async function validateStagedUploadFile(
  filePath: string,
  ext: string,
  fileSize: number,
  filename: string,
): Promise<UploadValidationResult> {
  const handle = await open(filePath, 'r')
  try {
    const textMime = textMimeTypes[ext]
    if (textMime !== undefined) {
      const valid = await isValidUtf8TextFile(handle)
      return valid
        ? { ok: true, mimeType: textMime }
        : { ok: false, error: `文件内容不是有效的 UTF-8 文本: ${filename}` }
    }

    const header = await readExactRange(handle, 0, Math.min(fileSize, headerProbeBytes))
    switch (ext) {
      case '.pdf':
        return hasSignatureAt(header, pdfSignature)
          ? { ok: true, mimeType: 'application/pdf' }
          : { ok: false, error: `文件内容与 PDF 格式不符: ${filename}` }
      case '.png':
        return hasSignatureAt(header, pngSignature)
          ? { ok: true, mimeType: 'image/png' }
          : { ok: false, error: `文件内容与 PNG 格式不符: ${filename}` }
      case '.jpg':
      case '.jpeg':
        return hasSignatureAt(header, jpegSignature)
          ? { ok: true, mimeType: 'image/jpeg' }
          : { ok: false, error: `文件内容与 JPEG 格式不符: ${filename}` }
      case '.webp':
        return hasSignatureAt(header, riffSignature) && hasSignatureAt(header, webpSignature, 8)
          ? { ok: true, mimeType: 'image/webp' }
          : { ok: false, error: `文件内容与 WebP 格式不符: ${filename}` }
      case '.mp3':
        return isMp3Header(header)
          ? { ok: true, mimeType: 'audio/mpeg' }
          : { ok: false, error: `文件内容与 MP3 格式不符: ${filename}` }
      case '.aac':
        return isAacHeader(header)
          ? { ok: true, mimeType: 'audio/aac' }
          : { ok: false, error: `文件内容与 AAC 格式不符: ${filename}` }
      case '.m4a': {
        const ftyp = readFtypInfo(header, fileSize)
        return ftyp !== undefined && m4aMajorBrands.has(ftyp.majorBrand)
          ? { ok: true, mimeType: 'audio/mp4' }
          : { ok: false, error: `文件内容与 M4A 格式不符: ${filename}` }
      }
      case '.wav':
        return hasSignatureAt(header, riffSignature) && hasSignatureAt(header, waveSignature, 8)
          ? { ok: true, mimeType: 'audio/wav' }
          : { ok: false, error: `文件内容与 WAV 格式不符: ${filename}` }
      case '.ogg':
        return hasSignatureAt(header, oggSignature)
          ? { ok: true, mimeType: 'audio/ogg' }
          : { ok: false, error: `文件内容与 OGG 格式不符: ${filename}` }
      case '.flac':
        return hasSignatureAt(header, flacSignature)
          ? { ok: true, mimeType: 'audio/flac' }
          : { ok: false, error: `文件内容与 FLAC 格式不符: ${filename}` }
      case '.mp4': {
        const ftyp = readFtypInfo(header, fileSize)
        return ftyp !== undefined && !mp4DisallowedMajorBrands.has(ftyp.majorBrand)
          ? { ok: true, mimeType: 'video/mp4' }
          : { ok: false, error: `文件内容与 MP4 格式不符: ${filename}` }
      }
      case '.mov': {
        const ftyp = readFtypInfo(header, fileSize)
        const validMov =
          (ftyp !== undefined && (ftyp.majorBrand === 'qt  ' || ftyp.compatibleBrands.includes('qt  '))) ||
          isLegacyQuickTimeHeader(header, fileSize)
        return validMov
          ? { ok: true, mimeType: 'video/quicktime' }
          : { ok: false, error: `文件内容与 MOV 格式不符: ${filename}` }
      }
      case '.mkv':
        return readEbmlDocType(header) === 'matroska'
          ? { ok: true, mimeType: 'video/x-matroska' }
          : { ok: false, error: `文件内容与 MKV 格式不符: ${filename}` }
      case '.webm':
        return readEbmlDocType(header) === 'webm'
          ? { ok: true, mimeType: 'video/webm' }
          : { ok: false, error: `文件内容与 WebM 格式不符: ${filename}` }
      case '.docx':
        return (await hasDocxDocumentEntry(handle, fileSize, header))
          ? { ok: true, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
          : { ok: false, error: `文件内容与 DOCX 格式不符: ${filename}` }
      default:
        return { ok: false, error: `不支持的文件格式: ${filename}` }
    }
  } finally {
    await handle.close()
  }
}
