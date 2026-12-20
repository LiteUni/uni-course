import type { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { isSafePathSegment, resolveSafeChildPath } from '../config/paths.ts'
import { hasText } from '../config/settings.ts'

const execFileAsync = promisify(execFile)

const maxSharpInputPixels = 80_000_000
const maxRawImageBytes = 32 * 1024 * 1024
const maxPdfPages = 2000
const maxPdfRenderOutputBytes = 512 * 1024 * 1024
const maxPageRenderPixels = 40_000_000
const pdfRenderBatchSize = 50
const maxCropRegionsPerPage = 200
const maxRawCropSourceBytes = 100 * 1024 * 1024
const maxCropPixels = 16_000_000
const maxCumulativeCropPixels = 100_000_000
const cropWorkerConcurrency = 2

const pdfInfoTimeoutMs = 30_000
const pdfTextTimeoutMs = 120_000
const pdfRenderTimeoutMs = 300_000

const sharpInputOptions: NonNullable<Parameters<typeof sharp>[1]> = {
  limitInputPixels: maxSharpInputPixels,
  failOn: 'truncated',
  sequentialRead: true,
}

export function safeImageExtension(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.png' ? ext : '.png'
}

export function containsPuaChars(text: string): boolean {
  return /[\uE000-\uF8FF]/.test(text)
}

export function sanitizeNativeText(text: string): string {
  return text
    .replace(/\0/g, '')
    .replace(/[\uE000-\uF8FF]+/g, '□')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

async function assertPdfPageSizesWithinLimit(
  resolvedPdfPath: string,
  pageCount: number,
  safeDpi: number,
  signal?: AbortSignal,
): Promise<void> {
  const { stdout } = await execFileAsync('pdfinfo', ['-f', '1', '-l', String(pageCount), '--', resolvedPdfPath], {
    maxBuffer: 16 * 1024 * 1024,
    timeout: pdfInfoTimeoutMs,
    ...(signal ? { signal } : {}),
  })
  const checkPts = (pageLabel: string, widthRaw: string, heightRaw: string) => {
    const widthPts = Number(widthRaw)
    const heightPts = Number(heightRaw)
    if (!Number.isFinite(widthPts) || !Number.isFinite(heightPts) || widthPts <= 0 || heightPts <= 0) {
      return
    }
    const estWidth = Math.ceil((widthPts / 72) * safeDpi)
    const estHeight = Math.ceil((heightPts / 72) * safeDpi)
    if (estWidth * estHeight > maxPageRenderPixels) {
      throw new Error(`PDF page ${pageLabel} render dimensions ${estWidth}x${estHeight} exceed pixel limit`)
    }
  }

  let matchedAnyPerPage = false
  for (const match of stdout.matchAll(/^Page\s+(\d+)\s+size:\s*([\d.]+)\s*x\s*([\d.]+)\s*pts/gm)) {
    matchedAnyPerPage = true
    checkPts(match[1]!, match[2]!, match[3]!)
  }
  if (!matchedAnyPerPage) {
    const singleMatch = stdout.match(/^Page\s+size:\s*([\d.]+)\s*x\s*([\d.]+)\s*pts/m)
    if (singleMatch?.[1] !== undefined && singleMatch[2] !== undefined) {
      checkPts('1', singleMatch[1], singleMatch[2])
    }
  }
}

export async function getPdfPageCount(pdfPath: string, signal?: AbortSignal): Promise<number> {
  const resolvedPdfPath = path.resolve(pdfPath)
  const { stdout } = await execFileAsync('pdfinfo', ['--', resolvedPdfPath], {
    maxBuffer: 4 * 1024 * 1024,
    timeout: pdfInfoTimeoutMs,
    ...(signal ? { signal } : {}),
  })
  const pageMatch = stdout.match(/^Pages:\s*(\d+)/m)
  const count = hasText(pageMatch?.[1]) ? Number(pageMatch[1]) : Number.NaN
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error(`Unable to read page count via pdfinfo for ${resolvedPdfPath}`)
  }
  if (count > maxPdfPages) {
    throw new Error(`PDF page count ${count} exceeds limit (${maxPdfPages})`)
  }
  return count
}

export async function extractPdfPagesText(
  pdfPath: string,
  expectedPages: number,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!Number.isInteger(expectedPages) || expectedPages < 1 || expectedPages > maxPdfPages) {
    throw new Error(`Invalid expected PDF page count: ${expectedPages}`)
  }
  const resolvedPdfPath = path.resolve(pdfPath)
  const { stdout } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', '--', resolvedPdfPath, '-'], {
    maxBuffer: 32 * 1024 * 1024,
    timeout: pdfTextTimeoutMs,
    ...(signal ? { signal } : {}),
  })
  const rawPages = stdout.split('\f')
  const pages: string[] = []
  for (let i = 0; i < expectedPages; i += 1) {
    pages.push((rawPages[i] ?? '').trim())
  }
  return pages
}

function removeRenderedPagePngs(outputDir: string): void {
  if (!existsSync(outputDir)) {
    return
  }
  for (const name of readdirSync(outputDir)) {
    if (/^page-\d+\.png$/.test(name)) {
      rmSync(path.join(outputDir, name), { force: true })
    }
  }
}

export async function renderPdfPagesToPng(
  pdfPath: string,
  outputDir: string,
  dpi = 150,
  signal?: AbortSignal,
): Promise<Array<{ pageNumber: number; pngPath: string }>> {
  const safeDpi = Number.isFinite(dpi) ? Math.max(36, Math.min(600, Math.round(dpi))) : 150
  const resolvedPdfPath = path.resolve(pdfPath)
  const resolvedOutputDir = path.resolve(outputDir)

  const pageCount = await getPdfPageCount(resolvedPdfPath, signal)
  await assertPdfPageSizesWithinLimit(resolvedPdfPath, pageCount, safeDpi, signal)

  mkdirSync(resolvedOutputDir, { recursive: true })
  removeRenderedPagePngs(resolvedOutputDir)

  const prefix = path.join(resolvedOutputDir, 'page')
  try {
    for (let firstPage = 1; firstPage <= pageCount; firstPage += pdfRenderBatchSize) {
      if (signal?.aborted) {
        throw new Error('PDF rendering aborted')
      }
      const lastPage = Math.min(pageCount, firstPage + pdfRenderBatchSize - 1)
      await execFileAsync(
        'pdftoppm',
        ['-png', '-r', String(safeDpi), '-f', String(firstPage), '-l', String(lastPage), '--', resolvedPdfPath, prefix],
        {
          maxBuffer: 8 * 1024 * 1024,
          timeout: pdfRenderTimeoutMs,
          ...(signal ? { signal } : {}),
        },
      )

      let cumulativeBytes = 0
      for (const name of readdirSync(resolvedOutputDir)) {
        if (/^page-\d+\.png$/.test(name)) {
          cumulativeBytes += statSync(path.join(resolvedOutputDir, name)).size
          if (cumulativeBytes > maxPdfRenderOutputBytes) {
            throw new Error(`Rendered PDF output exceeded ${maxPdfRenderOutputBytes} bytes`)
          }
        }
      }
    }
  } catch (error) {
    removeRenderedPagePngs(resolvedOutputDir)
    throw error
  }

  const entries = readdirSync(resolvedOutputDir)
    .map(name => {
      const m = name.match(/^page-(\d+)\.png$/)
      if (!hasText(m?.[1])) {
        return undefined
      }
      return {
        pageNumber: Number(m[1]),
        pngPath: path.join(resolvedOutputDir, name),
      }
    })
    .filter((item): item is { pageNumber: number; pngPath: string } => item !== undefined)
    .sort((a, b) => a.pageNumber - b.pageNumber)

  return entries
}

export async function extractAndRenderPdfPages(
  pdfPath: string,
  outputDir: string,
  pageCount: number,
  dpi = 150,
  signal?: AbortSignal,
): Promise<{ nativeTexts: string[]; renderedPages: Array<{ pageNumber: number; pngPath: string }> }> {
  if (signal?.aborted) {
    throw new Error('PDF processing aborted')
  }
  const siblingAbort = new AbortController()
  const onParentAbort = () => {
    siblingAbort.abort()
  }
  signal?.addEventListener('abort', onParentAbort, { once: true })
  try {
    const [nativeTexts, renderedPages] = await Promise.all([
      extractPdfPagesText(pdfPath, pageCount, siblingAbort.signal).catch(error => {
        siblingAbort.abort()
        throw error
      }),
      renderPdfPagesToPng(pdfPath, outputDir, dpi, siblingAbort.signal).catch(error => {
        siblingAbort.abort()
        throw error
      }),
    ])
    return { nativeTexts, renderedPages }
  } finally {
    signal?.removeEventListener('abort', onParentAbort)
  }
}

export async function encodeImageForGateway(imageSource: string | Buffer, maxWidth = 1280): Promise<string> {
  const buffer = await sharp(imageSource, sharpInputOptions)
    .resize({ width: maxWidth, withoutEnlargement: true })
    .jpeg({ quality: 86 })
    .toBuffer()
  return `data:image/jpeg;base64,${buffer.toString('base64')}`
}

export async function readRawImageAsDataUrl(imagePath: string): Promise<string> {
  const info = await stat(imagePath)
  if (info.size > maxRawImageBytes) {
    throw new Error(`Image file exceeds size limit (${info.size} bytes): ${imagePath}`)
  }
  const ext = path.extname(imagePath).toLowerCase()
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png'
  const buf = await readFile(imagePath)
  return `data:${mime};base64,${buf.toString('base64')}`
}

function computeExtractRegion(
  bbox: [number, number, number, number],
  imgWidth: number,
  imgHeight: number,
): { left: number; top: number; width: number; height: number } {
  const [rawYmin, rawXmin, rawYmax, rawXmax] = bbox
  if (
    !Number.isFinite(rawYmin) ||
    !Number.isFinite(rawXmin) ||
    !Number.isFinite(rawYmax) ||
    !Number.isFinite(rawXmax)
  ) {
    throw new TypeError('Invalid non-finite bounding box coordinates')
  }

  const pad = 12
  const ymin = Math.max(0, Math.min(990, Math.min(rawYmin, rawYmax) - pad))
  const xmin = Math.max(0, Math.min(990, Math.min(rawXmin, rawXmax) - pad))
  const ymax = Math.min(1000, Math.max(ymin + 20, Math.max(rawYmin, rawYmax) + pad))
  const xmax = Math.min(1000, Math.max(xmin + 20, Math.max(rawXmin, rawXmax) + pad))

  let left = Math.max(0, Math.min(imgWidth - 1, Math.floor((xmin / 1000) * imgWidth)))
  let top = Math.max(0, Math.min(imgHeight - 1, Math.floor((ymin / 1000) * imgHeight)))
  const minW = Math.min(16, imgWidth)
  const minH = Math.min(16, imgHeight)
  const desiredWidth = Math.max(minW, Math.ceil(((xmax - xmin) / 1000) * imgWidth))
  const desiredHeight = Math.max(minH, Math.ceil(((ymax - ymin) / 1000) * imgHeight))

  if (left + desiredWidth > imgWidth) {
    left = Math.max(0, imgWidth - desiredWidth)
  }
  if (top + desiredHeight > imgHeight) {
    top = Math.max(0, imgHeight - desiredHeight)
  }

  return {
    left,
    top,
    width: Math.min(desiredWidth, imgWidth - left),
    height: Math.min(desiredHeight, imgHeight - top),
  }
}

export async function cropNormalizedRegion(params: {
  sourceImagePath: string
  bbox: [number, number, number, number]
  outputPngPath: string
}): Promise<void> {
  mkdirSync(path.dirname(params.outputPngPath), { recursive: true })
  const metadata = await sharp(params.sourceImagePath, sharpInputOptions).metadata()
  const imgWidth = metadata.width
  const imgHeight = metadata.height
  if (!imgWidth || !imgHeight) {
    throw new Error(`Missing image dimensions for ${params.sourceImagePath}`)
  }

  const region = computeExtractRegion(params.bbox, imgWidth, imgHeight)
  if (region.width * region.height > maxCropPixels) {
    throw new Error(`Crop region ${region.width}x${region.height} exceeds pixel limit`)
  }
  await sharp(params.sourceImagePath, sharpInputOptions).extract(region).png().toFile(params.outputPngPath)
}

export async function cropNormalizedRegions(
  sourceImagePath: string,
  regions: ReadonlyArray<{ bbox: [number, number, number, number]; outputPngPath: string }>,
): Promise<void> {
  if (regions.length === 0) {
    return
  }
  if (regions.length > maxCropRegionsPerPage) {
    throw new Error(`Too many crop regions on single page (${regions.length} > ${maxCropRegionsPerPage})`)
  }
  if (regions.length === 1) {
    const only = regions[0]!
    await cropNormalizedRegion({
      sourceImagePath,
      bbox: only.bbox,
      outputPngPath: only.outputPngPath,
    })
    return
  }

  const metadata = await sharp(sourceImagePath, sharpInputOptions).metadata()
  if (!metadata.width || !metadata.height) {
    throw new Error(`Missing image dimensions for ${sourceImagePath}`)
  }
  const estimatedRawBytes = metadata.width * metadata.height * (metadata.channels ?? 4)
  if (estimatedRawBytes > maxRawCropSourceBytes) {
    throw new Error(`Source image raw buffer (${estimatedRawBytes} bytes) exceeds crop memory limit`)
  }

  const planned = regions.map(item => {
    const region = computeExtractRegion(item.bbox, metadata.width, metadata.height)
    const pixels = region.width * region.height
    if (pixels > maxCropPixels) {
      throw new Error(`Crop region ${region.width}x${region.height} exceeds pixel limit`)
    }
    return { region, pixels, outputPngPath: item.outputPngPath }
  })

  let cumulativeCropPixels = 0
  for (const item of planned) {
    cumulativeCropPixels += item.pixels
    if (cumulativeCropPixels > maxCumulativeCropPixels) {
      throw new Error(`Cumulative crop pixels (${cumulativeCropPixels}) exceed page limit`)
    }
  }

  const createdDirs = new Set<string>()
  for (const item of planned) {
    const dir = path.dirname(item.outputPngPath)
    if (!createdDirs.has(dir)) {
      mkdirSync(dir, { recursive: true })
      createdDirs.add(dir)
    }
  }

  // Decode source image once into raw pixels so multi-problem pages avoid repeated full-image PNG decoding
  const { data, info } = await sharp(sourceImagePath, sharpInputOptions).raw().toBuffer({ resolveWithObject: true })
  if (!info.width || !info.height) {
    throw new Error(`Missing image dimensions for ${sourceImagePath}`)
  }

  let cursor = 0
  const writtenPaths: string[] = []
  const workerCount = Math.min(cropWorkerConcurrency, planned.length)

  try {
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < planned.length) {
          const item = planned[cursor]!
          cursor += 1
          await sharp(data, {
            raw: { width: info.width, height: info.height, channels: info.channels },
          })
            .extract(item.region)
            .png()
            .toFile(item.outputPngPath)
          writtenPaths.push(item.outputPngPath)
        }
      }),
    )
  } catch (error) {
    for (const filePath of writtenPaths) {
      rmSync(filePath, { force: true })
    }
    throw error
  }
}

export function resolveRenderedPagePath(
  dataDir: string,
  sourceId: string,
  pageNumber: number | null,
  imageRelPath?: string | null,
): string | undefined {
  if (hasText(imageRelPath)) {
    try {
      const direct = resolveSafeChildPath(dataDir, imageRelPath)
      if (existsSync(direct)) {
        return direct
      }
    } catch {
      return undefined
    }
  }
  if (pageNumber === null || !Number.isInteger(pageNumber) || pageNumber < 1 || !isSafePathSegment(sourceId)) {
    return undefined
  }

  let rendersDir: string
  try {
    rendersDir = resolveSafeChildPath(dataDir, ['renders', sourceId])
  } catch {
    return undefined
  }

  const pageNumStr = String(pageNumber)
  const fileNames = [
    `page-${pageNumStr}.png`,
    `page-${pageNumStr.padStart(2, '0')}.png`,
    `page-${pageNumStr.padStart(3, '0')}.png`,
    `page-${pageNumStr.padStart(4, '0')}.png`,
  ]
  if (pageNumber === 1) {
    fileNames.push('page-1.jpg', 'page-1.jpeg', 'page-1.webp')
  }
  for (const name of fileNames) {
    try {
      const candidate = resolveSafeChildPath(rendersDir, name)
      if (existsSync(candidate)) {
        return candidate
      }
    } catch {
      continue
    }
  }
  return undefined
}
