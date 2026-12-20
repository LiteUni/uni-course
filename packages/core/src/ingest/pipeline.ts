import type { SourceKind } from '../config/settings.ts'
import type { AppDatabase } from '../db/database.ts'
import type { MagpieGateway } from '../gateway/client.ts'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  createReadStream,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { copyFile, rename, rm, unlink } from 'node:fs/promises'
import path from 'node:path'
import { and, eq } from 'drizzle-orm'
import { isSafePathSegment, resolveSafeChildPath } from '../config/paths.ts'
import { answerRecords, courseNodes, courses, evidenceUnits, problems, sources } from '../db/schema.ts'
import { ingestAudioOrVideo } from './media.ts'
import { ingestProblemsOrAnswers } from './problem-splitter.ts'
import { ingestDocumentTree } from './tree-builder.ts'

const activeIngestionsBySource = new Map<string, { courseId: string; controller: AbortController }>()

export function inferMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  const mimeMap: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.flac': 'audio/flac',
    '.aac': 'audio/aac',
    '.mp4': 'video/mp4',
    '.mkv': 'video/x-matroska',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.srt': 'text/plain',
    '.vtt': 'text/vtt',
  }
  return mimeMap[ext] ?? 'application/octet-stream'
}

function sanitizeAssetExtension(filename: string): string {
  const ext = path.extname(path.basename(filename)).toLowerCase()
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '.bin'
}

function hashFileStreaming(filePath: string): string {
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(65_536)
  const fd = openSync(filePath, 'r')
  try {
    let bytesRead = 0
    do {
      bytesRead = readSync(fd, chunk, 0, chunk.length, null)
      if (bytesRead > 0) {
        hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead))
      }
    } while (bytesRead > 0)
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

async function hashFileStreamingAsync(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(filePath, { highWaterMark: 65_536 })
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function moveStagedFile(stagedFilePath: string, assetAbsPath: string): Promise<void> {
  try {
    await rename(stagedFilePath, assetAbsPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
      throw error
    }
    try {
      await copyFile(stagedFilePath, assetAbsPath)
      await unlink(stagedFilePath)
    } catch (fallbackError) {
      await rm(assetAbsPath, { force: true })
      throw fallbackError
    }
  }
}

function assertValidCourseId(courseId: string): void {
  if (!isSafePathSegment(courseId)) {
    throw new Error(`Invalid courseId: ${courseId}`)
  }
}

function findExistingSourceByHash(
  database: AppDatabase,
  courseId: string,
  contentHash: string,
): typeof sources.$inferSelect | undefined {
  return database.db
    .select()
    .from(sources)
    .where(and(eq(sources.courseId, courseId), eq(sources.contentHash, contentHash)))
    .get()
}

function buildSourceTargetAndRecord(params: {
  database: AppDatabase
  courseId: string
  kind: SourceKind
  title: string
  filename: string
  contentHash: string
  mimeType?: string
}): { assetAbsPath: string; record: typeof sources.$inferInsert } {
  const sourceId = randomUUID()
  const ext = sanitizeAssetExtension(params.filename)
  const assetDir = params.database.ensureSubdir(path.join('assets', params.courseId))
  const assetAbsPath = resolveSafeChildPath(assetDir, `${sourceId}${ext}`)
  const assetRelPath = path.relative(params.database.dataDir, assetAbsPath)
  return {
    assetAbsPath,
    record: {
      id: sourceId,
      courseId: params.courseId,
      kind: params.kind,
      title: params.title,
      originalFilename: path.basename(params.filename),
      contentHash: params.contentHash,
      assetRelPath,
      mimeType: params.mimeType ?? inferMimeType(params.filename),
      pageCount: 0,
      durationSec: 0,
      puaWarning: false,
      status: 'pending',
      progressMessage: '等待入库解析',
      errorMessage: '',
      createdAt: new Date().toISOString(),
    },
  }
}

function insertSourceRecord(params: {
  database: AppDatabase
  courseId: string
  kind: SourceKind
  title: string
  filename: string
  contentHash: string
  mimeType?: string
  writeAssetFile: (assetAbsPath: string) => void
}): { source: typeof sources.$inferSelect; deduplicated: boolean } {
  assertValidCourseId(params.courseId)

  const existing = findExistingSourceByHash(params.database, params.courseId, params.contentHash)
  if (existing) {
    return { source: existing, deduplicated: true }
  }

  const { assetAbsPath, record } = buildSourceTargetAndRecord(params)
  params.writeAssetFile(assetAbsPath)

  try {
    const inserted = params.database.db.insert(sources).values(record).returning().get()
    return { source: inserted, deduplicated: false }
  } catch (error) {
    rmSync(assetAbsPath, { force: true })
    throw error
  }
}

export function registerSourceAsset(params: {
  database: AppDatabase
  courseId: string
  kind: SourceKind
  title: string
  filename: string
  buffer: Buffer
  mimeType?: string
}): { source: typeof sources.$inferSelect; deduplicated: boolean } {
  const contentHash = createHash('sha256').update(params.buffer).digest('hex')
  return insertSourceRecord({
    database: params.database,
    courseId: params.courseId,
    kind: params.kind,
    title: params.title,
    filename: params.filename,
    contentHash,
    ...(params.mimeType !== undefined ? { mimeType: params.mimeType } : {}),
    writeAssetFile: assetAbsPath => writeFileSync(assetAbsPath, params.buffer),
  })
}

export function registerSourceAssetFromFile(params: {
  database: AppDatabase
  courseId: string
  kind: SourceKind
  title: string
  filename: string
  sourceFilePath: string
  mimeType?: string
}): { source: typeof sources.$inferSelect; deduplicated: boolean } {
  const contentHash = hashFileStreaming(params.sourceFilePath)
  return insertSourceRecord({
    database: params.database,
    courseId: params.courseId,
    kind: params.kind,
    title: params.title,
    filename: params.filename,
    contentHash,
    ...(params.mimeType !== undefined ? { mimeType: params.mimeType } : {}),
    writeAssetFile: assetAbsPath => copyFileSync(params.sourceFilePath, assetAbsPath),
  })
}

export async function registerSourceAssetFromStagedFile(params: {
  database: AppDatabase
  courseId: string
  kind: SourceKind
  title: string
  filename: string
  stagedFilePath: string
  mimeType?: string
}): Promise<{ source: typeof sources.$inferSelect; deduplicated: boolean }> {
  assertValidCourseId(params.courseId)
  const contentHash = await hashFileStreamingAsync(params.stagedFilePath)
  const existing = findExistingSourceByHash(params.database, params.courseId, contentHash)
  if (existing) {
    await unlink(params.stagedFilePath)
    return { source: existing, deduplicated: true }
  }

  const { assetAbsPath, record } = buildSourceTargetAndRecord({ ...params, contentHash })
  await moveStagedFile(params.stagedFilePath, assetAbsPath)

  // Re-check synchronously right before insert so concurrent uploads with the same hash deduplicate atomically
  const latestExisting = findExistingSourceByHash(params.database, params.courseId, contentHash)
  if (latestExisting) {
    await rm(assetAbsPath, { force: true })
    return { source: latestExisting, deduplicated: true }
  }

  try {
    const inserted = params.database.db.insert(sources).values(record).returning().get()
    return { source: inserted, deduplicated: false }
  } catch (error) {
    await rm(assetAbsPath, { force: true })
    throw error
  }
}

function removeSourceDerivedDirs(dataDir: string, sourceId: string): void {
  if (!isSafePathSegment(sourceId)) {
    return
  }
  for (const kindDir of ['renders', 'crops'] as const) {
    try {
      const target = resolveSafeChildPath(dataDir, [kindDir, sourceId])
      rmSync(target, { recursive: true, force: true })
    } catch {
      continue
    }
  }
}

function clearDerivedRecordsInCurrentTx(database: AppDatabase, sourceId: string): void {
  const unitRows = database.sqlite
    .prepare(
      'SELECT id FROM evidence_units WHERE source_id = ? UNION ALL SELECT id FROM problems WHERE source_id = ? UNION ALL SELECT id FROM course_nodes WHERE source_id = ?',
    )
    .all(sourceId, sourceId, sourceId) as Array<{ id: string }>
  const unitIds = unitRows.map(row => row.id)

  database.deleteFtsByUnitIds(unitIds)
  database.deleteEmbeddingsByUnitIds(unitIds)

  database.db.delete(evidenceUnits).where(eq(evidenceUnits.sourceId, sourceId)).run()
  database.db.delete(problems).where(eq(problems.sourceId, sourceId)).run()
  database.db.delete(answerRecords).where(eq(answerRecords.sourceId, sourceId)).run()
  database.db.delete(courseNodes).where(eq(courseNodes.sourceId, sourceId)).run()
}

function clearDerivedRecordsForSource(database: AppDatabase, sourceId: string): void {
  const clearTx = database.sqlite.transaction(() => {
    clearDerivedRecordsInCurrentTx(database, sourceId)
  })
  clearTx()
  removeSourceDerivedDirs(database.dataDir, sourceId)
}

export async function processSourceIngestion(
  database: AppDatabase,
  gateway: MagpieGateway,
  sourceId: string,
  onProgress?: (message: string) => void,
  signal?: AbortSignal,
): Promise<typeof sources.$inferSelect> {
  if (signal?.aborted) {
    throw new Error('Source ingestion aborted')
  }
  const source = database.db.select().from(sources).where(eq(sources.id, sourceId)).get()
  if (!source) {
    throw new Error(`Source not found: ${sourceId}`)
  }

  const controller = new AbortController()
  const onParentAbort = () => {
    controller.abort()
  }
  signal?.addEventListener('abort', onParentAbort, { once: true })
  activeIngestionsBySource.get(sourceId)?.controller.abort()
  activeIngestionsBySource.set(sourceId, { courseId: source.courseId, controller })

  const report = (message: string) => {
    if (controller.signal.aborted) {
      return
    }
    database.db.update(sources).set({ progressMessage: message }).where(eq(sources.id, sourceId)).run()
    onProgress?.(message)
  }

  try {
    clearDerivedRecordsForSource(database, sourceId)
    if (controller.signal.aborted) {
      throw new Error('Source ingestion aborted')
    }
    database.db
      .update(sources)
      .set({ status: 'processing', errorMessage: '', progressMessage: '开始多模态解析' })
      .where(eq(sources.id, sourceId))
      .run()

    const kind = source.kind as SourceKind
    if (kind === 'textbook' || kind === 'slides' || kind === 'notes') {
      await ingestDocumentTree({ database, gateway, source, onProgress: report, signal: controller.signal })
    } else if (kind === 'homework' || kind === 'exam' || kind === 'answer_key') {
      await ingestProblemsOrAnswers({ database, gateway, source, onProgress: report, signal: controller.signal })
    } else {
      await ingestAudioOrVideo({ database, gateway, source, onProgress: report, signal: controller.signal })
    }

    if (controller.signal.aborted) {
      throw new Error('Source ingestion aborted')
    }

    const updated = database.db
      .update(sources)
      .set({ status: 'ready', progressMessage: '解析与索引完成' })
      .where(eq(sources.id, sourceId))
      .returning()
      .all()[0]
    if (updated === undefined) {
      throw new Error(`Source deleted during ingestion: ${sourceId}`)
    }
    return updated
  } catch (error) {
    if (!controller.signal.aborted) {
      database.db
        .update(sources)
        .set({
          status: 'failed',
          progressMessage: '解析失败',
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        .where(eq(sources.id, sourceId))
        .run()
    }
    throw error
  } finally {
    signal?.removeEventListener('abort', onParentAbort)
    const active = activeIngestionsBySource.get(sourceId)
    if (active?.controller === controller) {
      activeIngestionsBySource.delete(sourceId)
    }
  }
}

export function deleteSourceAndAssets(database: AppDatabase, sourceId: string): boolean {
  const active = activeIngestionsBySource.get(sourceId)
  if (active) {
    active.controller.abort()
  }

  let deletedAssetRelPath: string | undefined
  const deleteTx = database.sqlite.transaction(() => {
    const source = database.db
      .select({ id: sources.id, assetRelPath: sources.assetRelPath })
      .from(sources)
      .where(eq(sources.id, sourceId))
      .get()
    if (!source) {
      return false
    }
    deletedAssetRelPath = source.assetRelPath
    clearDerivedRecordsInCurrentTx(database, sourceId)
    database.db.delete(sources).where(eq(sources.id, sourceId)).run()
    return true
  })

  if (!deleteTx()) {
    return false
  }

  if (deletedAssetRelPath !== undefined) {
    try {
      const assetAbsPath = resolveSafeChildPath(database.dataDir, deletedAssetRelPath)
      rmSync(assetAbsPath, { force: true })
    } catch {
      // Ignore invalid asset paths so metadata deletion still completes safely
    }
  }
  removeSourceDerivedDirs(database.dataDir, sourceId)
  mkdirSync(database.dataDir, { recursive: true })
  return true
}

export function deleteCourseAndAssets(database: AppDatabase, courseId: string): boolean {
  for (const active of activeIngestionsBySource.values()) {
    if (active.courseId === courseId) {
      active.controller.abort()
    }
  }

  let sourceIds: string[] = []
  const deleteTx = database.sqlite.transaction(() => {
    const course = database.db.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId)).get()
    if (!course) {
      return false
    }
    sourceIds = database.db
      .select({ id: sources.id })
      .from(sources)
      .where(eq(sources.courseId, courseId))
      .all()
      .map(s => s.id)

    database.deleteCourseIndexData(courseId)
    database.db.delete(courses).where(eq(courses.id, courseId)).run()
    return true
  })

  if (!deleteTx()) {
    return false
  }

  if (isSafePathSegment(courseId)) {
    for (const dirName of ['assets', 'attempts'] as const) {
      try {
        rmSync(resolveSafeChildPath(database.dataDir, [dirName, courseId]), { recursive: true, force: true })
      } catch {
        continue
      }
    }
  }
  for (const sourceId of sourceIds) {
    removeSourceDerivedDirs(database.dataDir, sourceId)
  }
  return true
}
