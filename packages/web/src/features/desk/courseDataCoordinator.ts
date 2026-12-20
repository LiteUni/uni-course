import type { CourseTreeNode, MediaSegment, SourceRecord, StudyNoteSummary, StudyPlan } from '../../api/client.ts'
import type { Accessor } from 'solid-js'
import { createContext, createSignal, useContext } from 'solid-js'
import { api } from '../../api/client.ts'
import { pushToast } from '../../components/ui/Toast.tsx'
import { errorMessage, isAbortError } from '../../lib/errors.ts'
import { encodePathSegment, isSafePathSegment } from '../../lib/url.ts'

interface CourseSnapshotView {
  sources: Accessor<SourceRecord[]>
  nodes: Accessor<CourseTreeNode[]>
  mediaSegments: Accessor<MediaSegment[]>
  notes: Accessor<StudyNoteSummary[]>
  plans: Accessor<StudyPlan[]>
}

export interface CourseSubscription {
  snapshot: CourseSnapshotView
  refreshAll: () => void
  release: () => void
}

export interface CourseDataCoordinator {
  acquire: (courseId: string) => CourseSubscription
  invalidateCourse: (courseId: string) => void
  loadNotes: (courseId: string, options?: { signal?: AbortSignal; force?: boolean }) => Promise<StudyNoteSummary[]>
  publishNotes: (courseId: string, notes: StudyNoteSummary[]) => void
  loadPlans: (courseId: string, options?: { signal?: AbortSignal; force?: boolean }) => Promise<StudyPlan[]>
  publishPlans: (courseId: string, plans: StudyPlan[]) => void
  dispose: () => void
}

export const CourseDataContext = createContext<CourseDataCoordinator | null>(null)

export function useCourseDataCoordinator(): CourseDataCoordinator | null {
  return useContext(CourseDataContext)
}

interface SharedCollectionState<T> {
  loaded: boolean
  items: T[]
  generation: number
  inFlight: {
    generation: number
    controller: AbortController
    waiters: number
    promise: Promise<T[]>
  } | null
}

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

async function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    throw createAbortError()
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      val => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

export function createCourseDataCoordinator(deps: { onCoursesChanged: () => void }): CourseDataCoordinator {
  let disposed = false

  interface CourseEntry {
    courseId: string
    subscribers: number
    sources: Accessor<SourceRecord[]>
    setSources: (next: SourceRecord[]) => void
    nodes: Accessor<CourseTreeNode[]>
    setNodes: (next: CourseTreeNode[]) => void
    mediaSegments: Accessor<MediaSegment[]>
    setMediaSegments: (next: MediaSegment[]) => void
    notes: Accessor<StudyNoteSummary[]>
    setNotes: (next: StudyNoteSummary[]) => void
    plans: Accessor<StudyPlan[]>
    setPlans: (next: StudyPlan[]) => void
    notesState: SharedCollectionState<StudyNoteSummary>
    plansState: SharedCollectionState<StudyPlan>
    snapshotController: AbortController | null
    snapshotDirty: boolean
    throttleTimer: ReturnType<typeof setTimeout> | null
    eventSource: EventSource | null
  }

  const entries = new Map<string, CourseEntry>()

  function clearEntryTimersAndStream(entry: CourseEntry) {
    if (entry.throttleTimer !== null) {
      clearTimeout(entry.throttleTimer)
      entry.throttleTimer = null
    }
    entry.eventSource?.close()
    entry.eventSource = null
    entry.snapshotController?.abort()
    entry.snapshotController = null
    entry.notesState.inFlight?.controller.abort()
    entry.notesState.inFlight = null
    entry.plansState.inFlight?.controller.abort()
    entry.plansState.inFlight = null
  }

  async function startCollectionFetch<T>(
    state: SharedCollectionState<T>,
    setCached: (next: T[]) => void,
    fetcher: (signal: AbortSignal) => Promise<T[]>,
    options?: { signal?: AbortSignal; force?: boolean },
  ): Promise<T[]> {
    if (options?.signal?.aborted) {
      throw createAbortError()
    }
    if (options?.force !== true) {
      if (state.inFlight !== null) {
        const flight = state.inFlight
        flight.waiters += 1
        try {
          return await raceWithSignal(flight.promise, options?.signal)
        } finally {
          flight.waiters = Math.max(0, flight.waiters - 1)
          if (flight.waiters === 0 && state.inFlight === flight) {
            flight.controller.abort()
          }
        }
      }
      if (state.loaded) {
        return state.items
      }
    }

    if (state.inFlight !== null && options?.force === true) {
      state.inFlight.controller.abort()
      state.inFlight = null
    }

    const controller = new AbortController()
    const generation = ++state.generation
    const flight: NonNullable<SharedCollectionState<T>['inFlight']> = {
      generation,
      controller,
      waiters: 1,
      promise: Promise.resolve([]),
    }

    flight.promise = fetcher(controller.signal)
      .then(items => {
        if (!disposed && state.generation === generation && !controller.signal.aborted) {
          state.items = items
          setCached(items)
          state.loaded = true
        }
        return items
      })
      .finally(() => {
        if (state.inFlight === flight) {
          state.inFlight = null
        }
      })

    state.inFlight = flight
    flight.promise.catch(() => {})
    try {
      return await raceWithSignal(flight.promise, options?.signal)
    } finally {
      flight.waiters = Math.max(0, flight.waiters - 1)
      if (flight.waiters === 0 && state.inFlight === flight) {
        flight.controller.abort()
      }
    }
  }

  function publishCollection<T>(state: SharedCollectionState<T>, setCached: (next: T[]) => void, next: T[]) {
    state.generation += 1
    state.inFlight?.controller.abort()
    state.inFlight = null
    state.items = next
    state.loaded = true
    setCached(next)
  }

  function runSnapshot(entry: CourseEntry) {
    if (disposed || entry.subscribers === 0 || !entry.courseId) {
      return
    }
    if (entry.snapshotController !== null) {
      entry.snapshotDirty = true
      return
    }

    const controller = new AbortController()
    entry.snapshotController = controller
    const cid = entry.courseId

    const notesPromise = startCollectionFetch(
      entry.notesState,
      entry.setNotes,
      async signal => (await api.listNotes(cid, { signal })).notes,
      { force: true, signal: controller.signal },
    )
    const plansPromise = startCollectionFetch(
      entry.plansState,
      entry.setPlans,
      async signal => (await api.listPlans(cid, { signal })).plans,
      { force: true, signal: controller.signal },
    )

    void Promise.all([
      api.listSources(cid, { signal: controller.signal }),
      api.getCourseTree(cid, { signal: controller.signal }),
      notesPromise,
      plansPromise,
    ])
      .then(([srcRes, treeRes]) => {
        if (disposed || controller.signal.aborted || entry.subscribers === 0) {
          return
        }
        entry.setSources(srcRes.sources)
        entry.setNodes(treeRes.nodes)
        entry.setMediaSegments(treeRes.mediaSegments)
      })
      .catch((error: unknown) => {
        const wasAborted = controller.signal.aborted || isAbortError(error)
        controller.abort()
        if (wasAborted || disposed || entry.subscribers === 0) {
          return
        }
        pushToast({ tone: 'danger', message: errorMessage(error), dedupeKey: 'desk-snapshot' })
      })
      .finally(() => {
        if (entry.snapshotController === controller) {
          entry.snapshotController = null
        }
        if (!disposed && entry.subscribers > 0 && entry.snapshotDirty) {
          entry.snapshotDirty = false
          runSnapshot(entry)
        }
      })
  }

  function ensureStream(entry: CourseEntry) {
    if (entry.eventSource !== null || !isSafePathSegment(entry.courseId) || typeof EventSource === 'undefined') {
      return
    }
    const es = new EventSource(`/api/courses/${encodePathSegment(entry.courseId)}/jobs/stream`)
    es.addEventListener('job', event => {
      if (disposed || entry.subscribers === 0) {
        return
      }
      let status = ''
      const data: unknown = event.data
      if (typeof data === 'string') {
        try {
          const parsed = JSON.parse(data) as { status?: unknown }
          if (typeof parsed.status === 'string') {
            status = parsed.status
          }
        } catch {
          // Treat non-JSON job payload as immediate refresh trigger
        }
      }
      if (status === 'processing') {
        if (entry.throttleTimer === null) {
          entry.throttleTimer = setTimeout(() => {
            entry.throttleTimer = null
            if (!disposed && entry.subscribers > 0) {
              deps.onCoursesChanged()
              runSnapshot(entry)
            }
          }, 400)
        }
        return
      }
      if (entry.throttleTimer !== null) {
        clearTimeout(entry.throttleTimer)
        entry.throttleTimer = null
      }
      deps.onCoursesChanged()
      runSnapshot(entry)
    })
    entry.eventSource = es
  }

  function getOrCreateEntry(courseId: string): CourseEntry {
    const existing = entries.get(courseId)
    if (existing) {
      return existing
    }
    const [sources, setSources] = createSignal<SourceRecord[]>([])
    const [nodes, setNodes] = createSignal<CourseTreeNode[]>([])
    const [mediaSegments, setMediaSegments] = createSignal<MediaSegment[]>([])
    const [notes, setNotes] = createSignal<StudyNoteSummary[]>([])
    const [plans, setPlans] = createSignal<StudyPlan[]>([])

    const created: CourseEntry = {
      courseId,
      subscribers: 0,
      sources,
      setSources,
      nodes,
      setNodes,
      mediaSegments,
      setMediaSegments,
      notes,
      setNotes,
      plans,
      setPlans,
      notesState: { loaded: false, items: [], generation: 0, inFlight: null },
      plansState: { loaded: false, items: [], generation: 0, inFlight: null },
      snapshotController: null,
      snapshotDirty: false,
      throttleTimer: null,
      eventSource: null,
    }
    entries.set(courseId, created)
    return created
  }

  return {
    acquire(courseId: string) {
      const entry = getOrCreateEntry(courseId)
      const isFirst = entry.subscribers === 0
      entry.subscribers += 1
      if (isFirst) {
        ensureStream(entry)
        runSnapshot(entry)
      }
      let released = false
      return {
        snapshot: {
          sources: entry.sources,
          nodes: entry.nodes,
          mediaSegments: entry.mediaSegments,
          notes: entry.notes,
          plans: entry.plans,
        },
        refreshAll: () => {
          runSnapshot(entry)
        },
        release: () => {
          if (released) {
            return
          }
          released = true
          entry.subscribers = Math.max(0, entry.subscribers - 1)
          if (entry.subscribers === 0) {
            clearEntryTimersAndStream(entry)
            entries.delete(courseId)
          }
        },
      }
    },

    invalidateCourse(courseId: string) {
      const entry = entries.get(courseId)
      if (entry && entry.subscribers > 0) {
        runSnapshot(entry)
      }
    },

    async loadNotes(courseId: string, options?: { signal?: AbortSignal; force?: boolean }) {
      const entry = entries.get(courseId)
      if (!entry) {
        return (await api.listNotes(courseId, options?.signal ? { signal: options.signal } : undefined)).notes
      }
      return startCollectionFetch(
        entry.notesState,
        entry.setNotes,
        async signal => (await api.listNotes(courseId, { signal })).notes,
        options,
      )
    },

    publishNotes(courseId: string, nextNotes: StudyNoteSummary[]) {
      const entry = entries.get(courseId)
      if (entry) {
        publishCollection(entry.notesState, entry.setNotes, nextNotes)
      }
    },

    async loadPlans(courseId: string, options?: { signal?: AbortSignal; force?: boolean }) {
      const entry = entries.get(courseId)
      if (!entry) {
        return (await api.listPlans(courseId, options?.signal ? { signal: options.signal } : undefined)).plans
      }
      return startCollectionFetch(
        entry.plansState,
        entry.setPlans,
        async signal => (await api.listPlans(courseId, { signal })).plans,
        options,
      )
    },

    publishPlans(courseId: string, nextPlans: StudyPlan[]) {
      const entry = entries.get(courseId)
      if (entry) {
        publishCollection(entry.plansState, entry.setPlans, nextPlans)
      }
    },

    dispose() {
      disposed = true
      for (const entry of entries.values()) {
        clearEntryTimersAndStream(entry)
      }
      entries.clear()
    },
  }
}
