import type { AppDatabase } from '../db/database.ts'
import type { ChatContentPart, MagpieGateway } from '../gateway/client.ts'
import type { IndexableRecord } from './indexing.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { resolveSafeChildPath } from '../config/paths.ts'
import { hasText } from '../config/settings.ts'
import { sources } from '../db/schema.ts'
import { indexCourseRecords } from './indexing.ts'
import { prepareCourseNodeMatcher } from './node-linker.ts'
import { encodeImageForGateway } from './pdf.ts'

const execFileAsync = promisify(execFile)

const ffprobeTimeoutMs = 30_000
const ffmpegClipTimeoutMs = 120_000
const ffmpegFrameTimeoutMs = 60_000
const maxMediaDurationSec = 86_400
const maxMediaWindows = 500
const maxSliceClipDurationSec = 240
const maxAudioClipBytes = 8 * 1024 * 1024
const maxSubtitleBytes = 32 * 1024 * 1024
const maxSubtitleCues = 100_000
const maxGlobalMediaWindows = 4

const safeMediaDemuxers = new Set([
  'wav',
  'mp3',
  'aac',
  'flac',
  'ogg',
  'mov',
  'mp4',
  'm4a',
  '3gp',
  '3g2',
  'mj2',
  'matroska',
  'webm',
  'asf',
  'avi',
  'mpegts',
  'mpeg',
])

let activeGlobalMediaWindows = 0
const mediaWindowWaiters: Array<() => void> = []

async function withMediaWindowSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  if (signal?.aborted) {
    throw new Error('Media processing aborted')
  }
  if (activeGlobalMediaWindows >= maxGlobalMediaWindows) {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let wake: (() => void) | undefined
      const onAbort = () => {
        if (settled) {
          return
        }
        settled = true
        if (wake !== undefined) {
          const idx = mediaWindowWaiters.indexOf(wake)
          if (idx !== -1) {
            mediaWindowWaiters.splice(idx, 1)
          }
        }
        reject(new Error('Media processing aborted'))
      }
      wake = () => {
        if (settled) {
          return
        }
        settled = true
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      mediaWindowWaiters.push(wake)
    })
  }

  activeGlobalMediaWindows += 1
  try {
    return await fn()
  } finally {
    activeGlobalMediaWindows -= 1
    const next = mediaWindowWaiters.shift()
    next?.()
  }
}

const mediaSegmentOutSchema = z.object({
  segments: z.array(
    z.object({
      timeStartSec: z.number().min(0),
      timeEndSec: z.number().min(0),
      title: z.string().min(1),
      markdownText: z.string(),
      visualDescription: z.string().default(''),
      topicKeywords: z.array(z.string()).default([]),
    }),
  ),
})

export interface MediaIngestOptions {
  database: AppDatabase
  gateway: MagpieGateway
  source: typeof sources.$inferSelect
  onProgress?: (message: string) => void
  signal?: AbortSignal
}

export interface RawAudioClipBytesResult {
  buffer: Buffer
  actualStartSec: number
  actualEndSec: number
}

function isAllowedDemuxerName(formatName: string): boolean {
  const parts = formatName
    .split(',')
    .map(p => p.trim().toLowerCase())
    .filter(Boolean)
  return parts.length > 0 && parts.every(part => safeMediaDemuxers.has(part))
}

const indirectMediaHeaderPattern = /^(?:#extm3u|ffconcat(?:\s|$)|\[playlist\]|<asx\b|<\?xml\b)/

function assertDirectMediaHeader(resolvedPath: string): void {
  const headerBuf = Buffer.alloc(512)
  const fd = openSync(resolvedPath, 'r')
  let bytesRead = 0
  try {
    bytesRead = readSync(fd, headerBuf, 0, headerBuf.length, 0)
  } finally {
    closeSync(fd)
  }
  const headerText = headerBuf
    .subarray(0, bytesRead)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase()
  if (indirectMediaHeaderPattern.test(headerText)) {
    throw new Error('Unsupported or indirect media container format: playlist or script header')
  }
}

async function probeMediaContainer(
  resolvedPath: string,
  signal?: AbortSignal,
): Promise<{ formatName: string; durationSec: number }> {
  assertDirectMediaHeader(resolvedPath)
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'quiet',
      '-protocol_whitelist',
      'file',
      '-print_format',
      'json',
      '-show_entries',
      'format=format_name,duration',
      '-i',
      resolvedPath,
    ],
    {
      maxBuffer: 4 * 1024 * 1024,
      timeout: ffprobeTimeoutMs,
      ...(signal ? { signal } : {}),
    },
  )
  const parsed = JSON.parse(stdout) as { format?: { format_name?: string; duration?: string } }
  const formatName = parsed.format?.format_name?.trim() ?? ''
  if (!isAllowedDemuxerName(formatName)) {
    throw new Error(`Unsupported or indirect media container format: ${formatName || 'unknown'}`)
  }
  const primaryFormat = formatName.split(',')[0]!.trim().toLowerCase()
  const duration = Number(parsed.format?.duration ?? 0)
  return {
    formatName: primaryFormat,
    durationSec: Number.isFinite(duration) && duration > 0 ? duration : 0,
  }
}

export async function getMediaDurationSec(mediaPath: string): Promise<number> {
  const { durationSec } = await probeMediaContainer(path.resolve(mediaPath))
  return durationSec
}

async function sliceAudioClipBytesInternal(
  params: {
    assetPath: string
    startSec: number
    endSec: number
    maxDurationSec?: number
    signal?: AbortSignal
  },
  knownFormatName?: string,
): Promise<RawAudioClipBytesResult> {
  if (params.signal?.aborted) {
    throw new Error('Audio clip slicing aborted')
  }
  const resolvedAssetPath = path.resolve(params.assetPath)
  const formatName = knownFormatName ?? (await probeMediaContainer(resolvedAssetPath, params.signal)).formatName
  const actualStartSec = Number.isFinite(params.startSec) ? Math.max(0, params.startSec) : 0
  const cap =
    params.maxDurationSec !== undefined && Number.isFinite(params.maxDurationSec)
      ? Math.max(1, Math.min(maxSliceClipDurationSec, params.maxDurationSec))
      : 90
  const safeEndSec = Number.isFinite(params.endSec) ? params.endSec : actualStartSec + cap
  const rawSpan = Math.max(1, safeEndSec - actualStartSec)
  const span = Math.min(cap, rawSpan)
  const actualEndSec = actualStartSec + span

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'unicourse-clip-'))
  const outMp3 = path.join(tmpDir, 'clip.mp3')
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-protocol_whitelist',
        'file',
        '-f',
        formatName,
        '-ss',
        actualStartSec.toFixed(2),
        '-t',
        span.toFixed(2),
        '-i',
        resolvedAssetPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-b:a',
        '48k',
        '-map_metadata',
        '-1',
        '-f',
        'mp3',
        outMp3,
      ],
      {
        maxBuffer: 8 * 1024 * 1024,
        timeout: ffmpegClipTimeoutMs,
        ...(params.signal ? { signal: params.signal } : {}),
      },
    )
    const clipStat = await stat(outMp3)
    if (clipStat.size > maxAudioClipBytes) {
      throw new Error(`Sliced audio clip exceeds ${maxAudioClipBytes} byte limit`)
    }
    const buffer = await readFile(outMp3)
    return {
      buffer,
      actualStartSec,
      actualEndSec,
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function sliceRawAudioClipBytes(params: {
  assetPath: string
  startSec: number
  endSec: number
  maxDurationSec?: number
  signal?: AbortSignal
}): Promise<RawAudioClipBytesResult> {
  return sliceAudioClipBytesInternal(params)
}

export async function sliceRawAudioClip(params: {
  assetPath: string
  startSec: number
  endSec: number
  maxDurationSec?: number
  signal?: AbortSignal
}): Promise<{
  base64: string
  format: 'mp3'
  actualStartSec: number
  actualEndSec: number
  buffer: Buffer
}> {
  const res = await sliceAudioClipBytesInternal(params)
  return {
    base64: res.buffer.toString('base64'),
    format: 'mp3',
    actualStartSec: res.actualStartSec,
    actualEndSec: res.actualEndSec,
    buffer: res.buffer,
  }
}

async function extractVideoKeyframeDataUrl(
  videoPath: string,
  timestampSec: number,
  formatName: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) {
    return undefined
  }
  const resolvedVideoPath = path.resolve(videoPath)
  const safeTimestamp = Number.isFinite(timestampSec) ? Math.max(0, timestampSec) : 0
  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-protocol_whitelist',
        'file',
        '-f',
        formatName,
        '-ss',
        safeTimestamp.toFixed(2),
        '-i',
        resolvedVideoPath,
        '-frames:v',
        '1',
        '-f',
        'image2pipe',
        '-vcodec',
        'png',
        'pipe:1',
      ],
      {
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
        timeout: ffmpegFrameTimeoutMs,
        ...(signal ? { signal } : {}),
      },
    )
    if (stdout.byteLength === 0) {
      return undefined
    }
    return await encodeImageForGateway(stdout, 1280)
  } catch {
    return undefined
  }
}

interface MediaSegmentPersistItem {
  unitId: string
  primaryNodeId: string | null
  anchorNodeIds: string[]
  title: string
  timeStartSec: number
  timeEndSec: number
  markdownText: string
  visualDescription: string
  rawNativeText: string
  generatorModel: string
}

function persistMediaEvidenceUnits(
  database: AppDatabase,
  source: typeof sources.$inferSelect,
  units: readonly MediaSegmentPersistItem[],
  beforeInsert?: () => void,
): void {
  const insertEvidenceStmt = database.sqlite.prepare(
    'INSERT INTO evidence_units(id, course_id, source_id, node_id, kind, title, time_start_sec, time_end_sec, markdown_text, visual_description, raw_native_text, has_pua_chars, generator_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const insertAnchorStmt = database.sqlite.prepare(
    'INSERT INTO node_anchors(id, course_id, node_id, source_id, unit_type, unit_id, relation) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )

  const persistTx = database.sqlite.transaction(() => {
    beforeInsert?.()
    for (const unit of units) {
      insertEvidenceStmt.run(
        unit.unitId,
        source.courseId,
        source.id,
        unit.primaryNodeId,
        'media_segment',
        unit.title,
        unit.timeStartSec,
        unit.timeEndSec,
        unit.markdownText,
        unit.visualDescription,
        unit.rawNativeText,
        0,
        unit.generatorModel,
      )
      for (const nodeId of unit.anchorNodeIds) {
        insertAnchorStmt.run(
          randomUUID(),
          source.courseId,
          nodeId,
          source.id,
          'evidence',
          unit.unitId,
          'lecture_segment',
        )
      }
    }
  })
  persistTx()
}

const strictTimestampPattern = /^(?:(\d{1,4}):)?([0-5]?\d):([0-5]?\d)(?:[.,](\d{1,3}))?$/

function parseSubtitleTimestamp(raw: string): number | undefined {
  const clean = raw.trim()
  const match = clean.match(strictTimestampPattern)
  if (!match) {
    return undefined
  }
  const hours = match[1] !== undefined ? Number(match[1]) : 0
  const mins = Number(match[2])
  const secs = Number(match[3])
  const msText = match[4]
  const ms = msText !== undefined ? Number(msText.padEnd(3, '0')) / 1000 : 0
  const total = hours * 3600 + mins * 60 + secs + ms
  return Number.isFinite(total) && total >= 0 ? total : undefined
}

function parseSrtOrVttCues(content: string): Array<{ startSec: number; endSec: number; text: string }> {
  const blocks = content.replace(/\r\n/g, '\n').split(/\n{2,}/)
  const cues: Array<{ startSec: number; endSec: number; text: string }> = []
  for (const block of blocks) {
    if (cues.length >= maxSubtitleCues) {
      throw new Error(`Subtitle cue count exceeds ${maxSubtitleCues} limit`)
    }
    const lines = block.split('\n').filter(l => l.trim() !== '')
    const timeLineIdx = lines.findIndex(l => l.includes('-->'))
    if (timeLineIdx === -1) {
      continue
    }
    const timeLine = lines[timeLineIdx]!
    const [startRaw, endRaw] = timeLine.split('-->')
    if (!hasText(startRaw) || !hasText(endRaw)) {
      continue
    }
    const startSec = parseSubtitleTimestamp(startRaw)
    const endSec = parseSubtitleTimestamp(endRaw.trim().split(/\s+/)[0] ?? endRaw)
    if (startSec === undefined || endSec === undefined || endSec < startSec) {
      continue
    }
    const text = lines
      .slice(timeLineIdx + 1)
      .join(' ')
      .trim()
    if (text) {
      cues.push({ startSec, endSec, text })
    }
  }
  cues.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
  return cues
}

export async function ingestAudioOrVideo(options: MediaIngestOptions): Promise<void> {
  const { database, gateway, source, onProgress, signal } = options
  if (signal?.aborted) {
    throw new Error('Media ingestion aborted')
  }
  const assetAbsPath = resolveSafeChildPath(database.dataDir, source.assetRelPath)
  const ext = path.extname(assetAbsPath).toLowerCase()

  if (ext === '.srt' || ext === '.vtt') {
    await ingestSubtitleFile(options, assetAbsPath)
    return
  }

  onProgress?.(`分析音视频时长: ${source.title}`)
  const { formatName, durationSec } = await probeMediaContainer(assetAbsPath, signal)
  if (durationSec > maxMediaDurationSec) {
    throw new Error(`Media duration (${durationSec}s) exceeds ${maxMediaDurationSec}s limit`)
  }
  database.db.update(sources).set({ durationSec }).where(eq(sources.id, source.id)).run()

  const windowSec = 240
  const effectiveDuration = Math.max(durationSec, 1)
  const windowCount = Math.ceil(effectiveDuration / windowSec)
  if (windowCount > maxMediaWindows) {
    throw new Error(`Media window count (${windowCount}) exceeds ${maxMediaWindows} limit`)
  }

  const isVideo = source.kind === 'video'
  interface WindowOutput {
    start: number
    end: number
    segments: z.infer<typeof mediaSegmentOutSchema>['segments']
    modelUsed: string
  }
  const windowResults = Array.from<WindowOutput | undefined>({ length: windowCount })
  let nextWindowIdx = 0
  let finishedCount = 0

  const jobAbort = new AbortController()
  const onParentAbort = () => {
    jobAbort.abort()
  }
  signal?.addEventListener('abort', onParentAbort, { once: true })

  let firstError: unknown
  const workerCount = Math.min(maxGlobalMediaWindows, windowCount)
  try {
    await Promise.allSettled(
      Array.from({ length: workerCount }, async () => {
        while (firstError === undefined && !jobAbort.signal.aborted) {
          const windowIdx = nextWindowIdx
          if (windowIdx >= windowCount) {
            break
          }
          nextWindowIdx += 1

          const start = windowIdx * windowSec
          const end = Math.min(effectiveDuration, start + windowSec)

          try {
            await withMediaWindowSlot(jobAbort.signal, async () => {
              if (firstError !== undefined || jobAbort.signal.aborted) {
                return
              }
              onProgress?.(
                `多模态解析课堂${isVideo ? '视频' : '原始录音'}: ${Math.round(start)}s-${Math.round(end)}s / ${Math.round(effectiveDuration)}s`,
              )
              const [clip, midFrame] = await Promise.all([
                sliceAudioClipBytesInternal(
                  {
                    assetPath: assetAbsPath,
                    startSec: start,
                    endSec: end,
                    maxDurationSec: windowSec,
                    signal: jobAbort.signal,
                  },
                  formatName,
                ),
                isVideo
                  ? extractVideoKeyframeDataUrl(assetAbsPath, (start + end) / 2, formatName, jobAbort.signal)
                  : Promise.resolve(undefined),
              ])

              if (firstError !== undefined || jobAbort.signal.aborted) {
                return
              }

              const parts: ChatContentPart[] = [
                {
                  type: 'text',
                  text: [
                    `你正在索引课程《${source.title}》的原始课堂${isVideo ? '视频' : '录音'}片段，本片段在完整音视频中的绝对时间范围为 ${start.toFixed(1)} 秒至 ${end.toFixed(1)} 秒。`,
                    '请直接听取原始音频（及查看视频板书/幻灯片帧，如有），按知识主题拆分为带精确绝对时间戳的片段。',
                    '务必准确记录教师口述的关键公式、适用前提、口头纠错、重点提醒或板书指代（不要写废话寒暄）。',
                    `输出 JSON: {"segments":[{"timeStartSec":number,"timeEndSec":number,"title":string,"markdownText":string,"visualDescription":string,"topicKeywords":string[]}]}`,
                    `注意 timeStartSec 和 timeEndSec 必须落在 [${start.toFixed(1)}, ${end.toFixed(1)}] 之间（相对片段起点加 ${start.toFixed(1)} 秒）。`,
                  ].join('\n'),
                },
                {
                  type: 'input_audio',
                  input_audio: { data: clip.buffer.toString('base64'), format: 'mp3' },
                },
              ]

              if (hasText(midFrame)) {
                parts.push({ type: 'image_url', image_url: { url: midFrame } })
              }

              const { data, modelUsed } = await gateway.chatCompletionJson(
                {
                  role: 'ingest',
                  messages: [{ role: 'user', content: parts }],
                  timeoutMs: 180_000,
                  signal: jobAbort.signal,
                },
                mediaSegmentOutSchema,
              )

              windowResults[windowIdx] = { start, end, segments: data.segments, modelUsed }
              finishedCount += 1
              onProgress?.(`多模态解析课堂${isVideo ? '视频' : '原始录音'}: 已完成 ${finishedCount}/${windowCount} 段`)
            })
          } catch (error) {
            if (firstError === undefined) {
              firstError = error
              jobAbort.abort()
            }
            break
          }
        }
      }),
    )
  } finally {
    signal?.removeEventListener('abort', onParentAbort)
  }

  if (firstError !== undefined) {
    throw firstError
  }
  if (signal?.aborted) {
    throw new Error('Media ingestion aborted')
  }

  const matchNodes = prepareCourseNodeMatcher(database, source.courseId)
  const preparedUnits: MediaSegmentPersistItem[] = []
  const indexQueue: IndexableRecord[] = []

  for (const res of windowResults) {
    if (!res) {
      continue
    }
    const { start, end, segments, modelUsed } = res
    for (const seg of segments) {
      const clampedStart = Math.max(start, Math.min(end, seg.timeStartSec))
      const clampedEnd = Math.min(end, Math.max(clampedStart, seg.timeEndSec))
      if (clampedEnd <= clampedStart) {
        continue
      }
      const matchedNodes = matchNodes
        ? matchNodes({
            keywords: seg.topicKeywords,
            textSnippet: `${seg.title} ${seg.markdownText}`,
            limit: 2,
          })
        : []

      const unitId = randomUUID()
      preparedUnits.push({
        unitId,
        primaryNodeId: matchedNodes[0] ?? null,
        anchorNodeIds: matchedNodes,
        title: seg.title,
        timeStartSec: clampedStart,
        timeEndSec: clampedEnd,
        markdownText: seg.markdownText,
        visualDescription: seg.visualDescription,
        rawNativeText: '',
        generatorModel: modelUsed,
      })

      indexQueue.push({
        courseId: source.courseId,
        unitId,
        unitType: 'evidence',
        codeHints: [],
        textContent: `${source.title} [${Math.round(clampedStart)}s-${Math.round(clampedEnd)}s] ${seg.title}\n${seg.markdownText}`,
        visualContent: seg.visualDescription,
      })
    }
  }

  persistMediaEvidenceUnits(database, source, preparedUnits)
  await indexCourseRecords(database, gateway, indexQueue, signal)
}

async function ingestSubtitleFile(options: MediaIngestOptions, filePath: string): Promise<void> {
  const { database, gateway, source, onProgress, signal } = options
  if (signal?.aborted) {
    throw new Error('Subtitle ingestion aborted')
  }
  onProgress?.(`解析字幕时间轴: ${source.title}`)
  const fileInfo = await stat(filePath)
  if (fileInfo.size > maxSubtitleBytes) {
    throw new Error(`Subtitle file exceeds ${maxSubtitleBytes} byte limit`)
  }
  const cues = parseSrtOrVttCues(await readFile(filePath, 'utf8'))
  if (cues.length === 0) {
    return
  }

  let maxEnd = 0
  for (const cue of cues) {
    if (cue.endSec > maxEnd) {
      maxEnd = cue.endSec
    }
  }
  const matchNodes = prepareCourseNodeMatcher(database, source.courseId)

  const segmentWindowSec = 180
  const preparedUnits: MediaSegmentPersistItem[] = []
  const indexQueue: IndexableRecord[] = []
  let bucketStart = cues[0]!.startSec
  let bucketCues: typeof cues = []

  const flushBucket = () => {
    if (bucketCues.length === 0) {
      return
    }
    let startSec = bucketCues[0]!.startSec
    let endSec = bucketCues[0]!.endSec
    for (const c of bucketCues) {
      if (c.startSec < startSec) {
        startSec = c.startSec
      }
      if (c.endSec > endSec) {
        endSec = c.endSec
      }
    }
    const combinedText = bucketCues.map(c => c.text).join('\n')
    const matched = matchNodes
      ? matchNodes({
          keywords: [],
          textSnippet: combinedText,
          limit: 2,
        })
      : []
    const unitId = randomUUID()
    const title = `${source.title} (${Math.round(startSec)}s-${Math.round(endSec)}s)`

    preparedUnits.push({
      unitId,
      primaryNodeId: matched[0] ?? null,
      anchorNodeIds: matched,
      title,
      timeStartSec: startSec,
      timeEndSec: endSec,
      markdownText: combinedText,
      visualDescription: '',
      rawNativeText: combinedText,
      generatorModel: 'subtitle-parser',
    })

    indexQueue.push({
      courseId: source.courseId,
      unitId,
      unitType: 'evidence',
      codeHints: [],
      textContent: `${title}\n${combinedText}`,
    })
  }

  for (const cue of cues) {
    if (cue.startSec - bucketStart >= segmentWindowSec && bucketCues.length > 0) {
      flushBucket()
      bucketStart = cue.startSec
      bucketCues = []
    }
    bucketCues.push(cue)
  }
  flushBucket()

  persistMediaEvidenceUnits(database, source, preparedUnits, () => {
    database.db.update(sources).set({ durationSec: maxEnd }).where(eq(sources.id, source.id)).run()
  })
  await indexCourseRecords(database, gateway, indexQueue, signal)
}
