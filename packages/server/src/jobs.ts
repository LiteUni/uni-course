import type { AppDatabase, MagpieGateway } from '@uni-course/core'
import { setTimeout as delay } from 'node:timers/promises'
import {
  compareSourcesNaturally,
  courses,
  processSourceIngestion,
  relinkCourseMaterials,
  sources,
} from '@uni-course/core'
import { eq, inArray } from 'drizzle-orm'

export interface JobStatusEvent {
  type: 'job'
  courseId: string
  sourceId: string
  status: string
  progressMessage: string
  errorMessage: string
}

type JobListener = (event: JobStatusEvent) => void

interface ActiveRun {
  courseId: string
  controller: AbortController
  promise: Promise<void>
}

type PhaseSourceMeta = Pick<typeof sources.$inferSelect, 'id' | 'courseId' | 'kind'>
type SortableSourceMeta = Pick<
  typeof sources.$inferSelect,
  'id' | 'courseId' | 'kind' | 'title' | 'originalFilename' | 'createdAt'
>

const defaultMaxCompletedJobs = 200
const sourceLookupChunkSize = 500
const drainRetryDelaysMs = [100, 300, 1000]

function ingestPhase(kind: string): number {
  if (kind === 'textbook' || kind === 'slides' || kind === 'notes') {
    return 1
  }
  if (kind === 'homework' || kind === 'exam') {
    return 2
  }
  return 3
}

export class IngestionQueue {
  private readonly database: AppDatabase
  private readonly gateway: MagpieGateway
  private readonly concurrency: number
  private readonly maxCompletedJobs: number
  private readonly queue: string[] = []
  private readonly queuedSet = new Set<string>()
  private readonly listeners = new Map<string, Set<JobListener>>()
  private readonly completedJobs = new Map<string, string>()
  private readonly deletingSources = new Set<string>()
  private readonly deletingCourses = new Set<string>()
  private readonly activeRuns = new Map<string, ActiveRun>()
  private running = false

  constructor(
    database: AppDatabase,
    gateway: MagpieGateway,
    concurrency = 6,
    maxCompletedJobs = defaultMaxCompletedJobs,
  ) {
    this.database = database
    this.gateway = gateway
    this.concurrency = Math.max(1, concurrency)
    this.maxCompletedJobs = Math.max(1, maxCompletedJobs)
  }

  subscribe(courseId: string, listener: JobListener): () => void {
    let set = this.listeners.get(courseId)
    if (!set) {
      set = new Set()
      this.listeners.set(courseId, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0) {
        this.listeners.delete(courseId)
      }
    }
  }

  private emit(event: JobStatusEvent): void {
    const set = this.listeners.get(event.courseId)
    if (!set) {
      return
    }
    for (const listener of [...set]) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber errors from queue execution and other listeners
      }
    }
  }

  private isTombstoned(sourceId: string, courseId?: string): boolean {
    return this.deletingSources.has(sourceId) || (courseId !== undefined && this.deletingCourses.has(courseId))
  }

  private recordCompletedJob(sourceId: string, courseId: string): void {
    if (!sourceId || this.isTombstoned(sourceId, courseId)) {
      return
    }
    if (this.completedJobs.has(sourceId)) {
      this.completedJobs.delete(sourceId)
    }
    this.completedJobs.set(sourceId, courseId)
    while (this.completedJobs.size > this.maxCompletedJobs) {
      const oldestKey = this.completedJobs.keys().next().value
      if (oldestKey === undefined) {
        break
      }
      this.completedJobs.delete(oldestKey)
    }
  }

  getCompletedJobCount(): number {
    return this.completedJobs.size
  }

  private purgeQueuedIds(idsToPurge: ReadonlySet<string>): void {
    if (idsToPurge.size === 0) {
      return
    }
    let writeIdx = 0
    for (let readIdx = 0; readIdx < this.queue.length; readIdx += 1) {
      const id = this.queue[readIdx]!
      if (idsToPurge.has(id)) {
        this.queuedSet.delete(id)
      } else {
        this.queue[writeIdx] = id
        writeIdx += 1
      }
    }
    this.queue.length = writeIdx
  }

  async runWithSourceDeleteFence<T>(sourceId: string, fn: () => Promise<T> | T): Promise<T> {
    this.deletingSources.add(sourceId)
    this.completedJobs.delete(sourceId)
    this.purgeQueuedIds(new Set([sourceId]))
    const active = this.activeRuns.get(sourceId)
    if (active) {
      active.controller.abort()
      await active.promise.catch(() => {})
    }
    try {
      return await fn()
    } finally {
      this.deletingSources.delete(sourceId)
    }
  }

  async runWithCourseDeleteFence<T>(courseId: string, fn: () => Promise<T> | T): Promise<T> {
    this.deletingCourses.add(courseId)
    for (const [sourceId, cid] of this.completedJobs) {
      if (cid === courseId) {
        this.completedJobs.delete(sourceId)
      }
    }
    const courseSourceRows = this.database.db
      .select({ id: sources.id })
      .from(sources)
      .where(eq(sources.courseId, courseId))
      .all()
    if (courseSourceRows.length > 0) {
      this.purgeQueuedIds(new Set(courseSourceRows.map(r => r.id)))
    }
    const activeForCourse: ActiveRun[] = []
    for (const run of this.activeRuns.values()) {
      if (run.courseId === courseId) {
        run.controller.abort()
        activeForCourse.push(run)
      }
    }
    if (activeForCourse.length > 0) {
      await Promise.all(activeForCourse.map(async run => run.promise.catch(() => {})))
    }
    try {
      return await fn()
    } finally {
      this.deletingCourses.delete(courseId)
    }
  }

  enqueue(sourceIds: string[]): void {
    if (sourceIds.length === 0) {
      return
    }
    let added = false
    for (const id of sourceIds) {
      if (!this.deletingSources.has(id) && !this.queuedSet.has(id)) {
        this.queuedSet.add(id)
        this.queue.push(id)
        added = true
      }
    }
    if (added) {
      void this.drain().catch(() => {})
    }
  }

  private queryIdsInChunks<T>(ids: readonly string[], runChunk: (chunk: string[]) => T[]): T[] {
    if (ids.length === 0) {
      return []
    }
    if (ids.length <= sourceLookupChunkSize) {
      return runChunk([...ids])
    }
    const rows: T[] = []
    for (let i = 0; i < ids.length; i += sourceLookupChunkSize) {
      rows.push(...runChunk(ids.slice(i, i + sourceLookupChunkSize)))
    }
    return rows
  }

  private loadPhaseMeta(ids: readonly string[]): PhaseSourceMeta[] {
    return this.queryIdsInChunks(ids, chunk =>
      this.database.db
        .select({ id: sources.id, courseId: sources.courseId, kind: sources.kind })
        .from(sources)
        .where(inArray(sources.id, chunk))
        .all(),
    )
  }

  private loadSortableRows(ids: readonly string[]): SortableSourceMeta[] {
    const selectFields = {
      id: sources.id,
      courseId: sources.courseId,
      kind: sources.kind,
      title: sources.title,
      originalFilename: sources.originalFilename,
      createdAt: sources.createdAt,
    }
    return this.queryIdsInChunks(ids, chunk =>
      this.database.db.select(selectFields).from(sources).where(inArray(sources.id, chunk)).all(),
    )
  }

  private loadExistingCourseIds(courseIds: readonly string[]): Set<string> {
    const rows = this.queryIdsInChunks(courseIds, chunk =>
      this.database.db.select({ id: courses.id }).from(courses).where(inArray(courses.id, chunk)).all(),
    )
    return new Set(rows.map(row => row.id))
  }

  private popBatchForCurrentPhase(): Array<{ id: string; courseId: string }> {
    if (this.queue.length === 0) {
      return []
    }
    const metaRows = this.loadPhaseMeta(this.queue)
    const metaById = new Map(metaRows.map(r => [r.id, r]))

    let minPhase = Infinity
    const presentMeta: PhaseSourceMeta[] = []
    for (const id of this.queue) {
      const meta = metaById.get(id)
      if (!meta || this.isTombstoned(meta.id, meta.courseId)) {
        this.queuedSet.delete(id)
        continue
      }
      presentMeta.push(meta)
      const phase = ingestPhase(meta.kind)
      if (phase < minPhase) {
        minPhase = phase
      }
    }

    if (presentMeta.length === 0) {
      this.queue.length = 0
      return []
    }

    const phaseIds: string[] = []
    const remainingIds: string[] = []
    for (const meta of presentMeta) {
      if (ingestPhase(meta.kind) === minPhase) {
        phaseIds.push(meta.id)
      } else {
        remainingIds.push(meta.id)
      }
    }

    const sortable = this.loadSortableRows(phaseIds).filter(r => !this.isTombstoned(r.id, r.courseId))
    sortable.sort(compareSourcesNaturally)

    this.queue.length = 0
    for (const id of remainingIds) {
      this.queue.push(id)
    }
    return sortable.map(r => ({ id: r.id, courseId: r.courseId }))
  }

  private async processOne(item: { id: string; courseId: string }): Promise<void> {
    if (this.isTombstoned(item.id, item.courseId)) {
      return
    }
    const controller = new AbortController()
    const runPromise = (async () => {
      try {
        const doneRow = await processSourceIngestion(
          this.database,
          this.gateway,
          item.id,
          progressMessage => {
            if (this.isTombstoned(item.id, item.courseId) || controller.signal.aborted) {
              return
            }
            this.emit({
              type: 'job',
              courseId: item.courseId,
              sourceId: item.id,
              status: 'processing',
              progressMessage,
              errorMessage: '',
            })
          },
          controller.signal,
        )
        if (this.isTombstoned(item.id, doneRow.courseId) || controller.signal.aborted) {
          return
        }
        this.recordCompletedJob(item.id, doneRow.courseId)
        this.emit({
          type: 'job',
          courseId: doneRow.courseId,
          sourceId: item.id,
          status: doneRow.status,
          progressMessage: doneRow.progressMessage,
          errorMessage: doneRow.errorMessage,
        })
      } catch (error) {
        if (this.isTombstoned(item.id, item.courseId) || controller.signal.aborted) {
          return
        }
        this.recordCompletedJob(item.id, item.courseId)
        this.emit({
          type: 'job',
          courseId: item.courseId,
          sourceId: item.id,
          status: 'failed',
          progressMessage: '解析失败',
          errorMessage: error instanceof Error ? error.message : String(error),
        })
      }
    })()

    this.activeRuns.set(item.id, { courseId: item.courseId, controller, promise: runPromise })
    try {
      await runPromise
    } finally {
      if (this.activeRuns.get(item.id)?.promise === runPromise) {
        this.activeRuns.delete(item.id)
      }
    }
  }

  private async drain(): Promise<void> {
    if (this.running) {
      return
    }
    this.running = true
    const touchedCourses = new Set<string>()
    let consecutiveErrors = 0
    try {
      while (this.queue.length > 0) {
        let batch: Array<{ id: string; courseId: string }>
        try {
          batch = this.popBatchForCurrentPhase()
          consecutiveErrors = 0
        } catch (error) {
          if (consecutiveErrors < drainRetryDelaysMs.length) {
            const backoffMs = drainRetryDelaysMs[consecutiveErrors]!
            consecutiveErrors += 1
            await delay(backoffMs)
            continue
          }
          console.error('IngestionQueue failed to load pending sources:', error)
          break
        }
        if (batch.length === 0) {
          continue
        }
        for (const item of batch) {
          if (!this.isTombstoned(item.id, item.courseId)) {
            touchedCourses.add(item.courseId)
          }
        }
        let cursor = 0
        const workerCount = Math.min(this.concurrency, batch.length)
        const workers = Array.from({ length: workerCount }, async () => {
          while (cursor < batch.length) {
            const idx = cursor
            cursor += 1
            const item = batch[idx]
            if (!item) {
              continue
            }
            this.queuedSet.delete(item.id)
            if (this.isTombstoned(item.id, item.courseId)) {
              continue
            }
            await this.processOne(item)
          }
        })
        await Promise.all(workers)
      }

      const activeCourseIds = [...touchedCourses].filter(cid => !this.deletingCourses.has(cid))
      if (activeCourseIds.length > 0) {
        const existingCourseIds = this.loadExistingCourseIds(activeCourseIds)
        for (const courseId of activeCourseIds) {
          if (!existingCourseIds.has(courseId) || this.deletingCourses.has(courseId)) {
            continue
          }
          try {
            relinkCourseMaterials(this.database, courseId)
            if (!this.deletingCourses.has(courseId)) {
              this.emit({
                type: 'job',
                courseId,
                sourceId: '',
                status: 'ready',
                progressMessage: '课程目录与习题锚点已对齐',
                errorMessage: '',
              })
            }
          } catch (error) {
            if (!this.deletingCourses.has(courseId)) {
              this.emit({
                type: 'job',
                courseId,
                sourceId: '',
                status: 'failed',
                progressMessage: '课程目录关联失败',
                errorMessage: error instanceof Error ? error.message : String(error),
              })
            }
          }
        }
      }
    } finally {
      this.running = false
    }
    if (this.queue.length > 0 && consecutiveErrors === 0) {
      void this.drain().catch(() => {})
    }
  }
}
