import { errorMessage } from '../lib/errors.ts'
import { encodePathSegment } from '../lib/url.ts'

export interface CourseSummary {
  id: string
  name: string
  term: string
  description: string
  createdAt: string
  sourceCount: number
  processingSourceCount?: number
  nodeCount: number
  noteCount?: number
  problemCount: number
  activeWeaknessCount: number
  latestNote?: {
    id: string
    title: string
    mode: 'preview' | 'review'
    updatedAt: string
  } | null
  latestPlan?: {
    id: string
    title: string
    mode: 'preview' | 'review'
    completedSteps: number
    totalSteps: number
  } | null
}

export interface SourceRecord {
  id: string
  courseId: string
  kind: string
  title: string
  originalFilename: string
  pageCount: number
  durationSec: number
  puaWarning: boolean
  status: string
  progressMessage: string
  errorMessage: string
  createdAt: string
}

export interface CourseTreeNode {
  id: string
  courseId: string
  sourceId: string | null
  sourceTitle: string
  parentId: string | null
  orderIndex: number
  level: number
  kind: string
  title: string
  summary: string
  keyFormulas: string[]
  prerequisites: string[]
  pageStart: number | null
  pageEnd: number | null
  timeStartSec: number | null
  timeEndSec: number | null
  masteryStatus: string
  accuracyScore: number
  activeWeaknessCount: number
  problemCount: number
  anchoredEvidenceCount: number
}

export interface MediaSegment {
  id: string
  sourceId: string
  sourceTitle: string
  nodeId: string | null
  title: string
  timeStartSec: number
  timeEndSec: number
  summary: string
}

export interface PageEvidenceUnit {
  id: string
  sourceId: string
  kind?: string
  pageNumber: number | null
  timeStartSec: number | null
  timeEndSec: number | null
  title: string
  markdownText: string
  visualDescription: string
  hasPuaChars: boolean
  imageRelPath?: string | null
  generatorModel: string
}

export interface ValidatedCitation {
  kind: 'page' | 'problem' | 'media'
  label: string
  sourceId: string | null
  sourceTitle?: string
  pageNumber?: number | null
  problemId?: string
  problemCode?: string
  startSec?: number
  endSec?: number
}

export interface TraceStep {
  tool: string
  summary: string
}

export interface ChatThread {
  id: string
  courseId: string
  title: string
  createdAt: string
  updatedAt: string
}

export interface ChatMessageItem {
  id: string
  threadId: string
  role: 'user' | 'assistant'
  contentMarkdown: string
  citations: ValidatedCitation[]
  trace: TraceStep[]
  createdAt: string
}

interface StudyPlanStep {
  stepOrder: number
  title: string
  nodeId: string | null
  objective: string
  keyFormulas: string[]
  mustReadPages: Array<{
    sourceId: string
    sourceTitle: string
    pageStart: number
    pageEnd: number
  }>
  mediaClips: Array<{
    sourceId: string
    sourceTitle: string
    startSec: number
    endSec: number
    note: string
  }>
  recommendedProblemIds: string[]
  selfCheckPrompt: string
  completed: boolean
}

export interface StudyPlan {
  id: string
  courseId: string
  mode: 'preview' | 'review'
  title: string
  steps: StudyPlanStep[]
  createdAt: string
}

interface CornellRow {
  cueTitle: string
  cueQuestion: string
  noteMarkdown: string
  answerMarkdown?: string
}

interface CornellModule {
  id: string
  number: string
  title: string
  subtitle: string
  kind: 'concept' | 'examples' | 'self_test'
  nodeId: string | null
  rows: CornellRow[]
}

export interface StudyNoteSummary {
  id: string
  courseId: string
  nodeId: string | null
  scopeNodeIds: string[]
  mode: 'preview' | 'review'
  title: string
  subtitle: string
  moduleCount: number
  createdAt: string
  updatedAt: string
}

export interface StudyNoteDetail {
  id: string
  courseId: string
  nodeId: string | null
  scopeNodeIds: string[]
  mode: 'preview' | 'review'
  title: string
  subtitle: string
  modules: CornellModule[]
  createdAt: string
  updatedAt: string
}

export interface ProblemItem {
  id: string
  courseId: string
  sourceId: string | null
  sourceTitle: string
  nodeIds: string[]
  origin: 'corpus' | 'ai_generated'
  problemCode: string
  stemMarkdown: string
  visualDescription: string
  hasCropImage: boolean
  pageNumber: number | null
  bbox: number[] | null
  answerMarkdown: string
  solutionMarkdown: string
  verificationCode: string
  targetWeaknessId: string | null
  latestAttempt: {
    id: string
    verdict: 'correct' | 'partial' | 'wrong'
    feedbackMarkdown: string
    createdAt: string
  } | null
  createdAt: string
}

export interface WeaknessItem {
  id: string
  courseId: string
  nodeId: string | null
  nodeTitle: string
  title: string
  errorPattern: string
  severity: number
  attemptCount: number
  resolvedAt: string | null
  updatedAt: string
}

export interface GatewaySettings {
  baseUrl: string
  apiKey: string
  exaApiKey: string
  ingestModel: string
  reasoningModel: string
  chatModel: string
  embeddingModel: string
}

export interface GatewayModelEntry {
  id: string
  displayName: string
  type: string
  inputModalities: string[]
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  if (!res.ok) {
    const text = await res.text()
    throw new Error(text || `HTTP ${res.status}`)
  }
  return (await res.json()) as T
}

function signalInit(options?: { signal?: AbortSignal }): RequestInit | undefined {
  return options?.signal ? { signal: options.signal } : undefined
}

export const api = {
  listCourses: async (options?: { signal?: AbortSignal }) =>
    fetchJson<{ courses: CourseSummary[] }>('/api/courses', signalInit(options)),
  createCourse: async (body: { name: string; term: string; description: string }) =>
    fetchJson<{ course: CourseSummary }>('/api/courses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),

  listSources: async (courseId: string, options?: { signal?: AbortSignal }) =>
    fetchJson<{ sources: SourceRecord[] }>(`/api/courses/${encodePathSegment(courseId)}/sources`, signalInit(options)),
  uploadSource: async (
    courseId: string,
    file: File,
    kind: string,
    title?: string,
    options?: { signal?: AbortSignal },
  ) => {
    const form = new FormData()
    form.append('file', file)
    form.append('kind', kind)
    if (title !== undefined && title.length > 0) {
      form.append('title', title)
    }
    return fetchJson<{ registered: Array<{ id: string; title: string; deduplicated: boolean }> }>(
      `/api/courses/${encodePathSegment(courseId)}/sources/upload`,
      { method: 'POST', body: form, ...(options?.signal ? { signal: options.signal } : {}) },
    )
  },
  importDirectory: async (
    courseId: string,
    dirPath: string,
    filterSubpaths?: string[],
    options?: { signal?: AbortSignal },
  ) =>
    fetchJson<{
      registered: Array<{ sourceId: string; kind: string; title: string; deduplicated: boolean }>
      queuedCount: number
    }>(`/api/courses/${encodePathSegment(courseId)}/sources/import-directory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dirPath,
        ...(filterSubpaths && filterSubpaths.length > 0 ? { filterSubpaths } : {}),
      }),
      ...(options?.signal ? { signal: options.signal } : {}),
    }),
  deleteSource: async (sourceId: string) =>
    fetchJson<{ ok: boolean }>(`/api/sources/${encodePathSegment(sourceId)}`, { method: 'DELETE' }),
  reprocessSource: async (sourceId: string) =>
    fetchJson<{ ok: boolean }>(`/api/sources/${encodePathSegment(sourceId)}/reprocess`, { method: 'POST' }),

  getCourseTree: async (courseId: string, options?: { signal?: AbortSignal }) =>
    fetchJson<{ nodes: CourseTreeNode[]; mediaSegments: MediaSegment[] }>(
      `/api/courses/${encodePathSegment(courseId)}/tree`,
      signalInit(options),
    ),
  getSourcePages: async (sourceId: string, options?: { signal?: AbortSignal }) =>
    fetchJson<{ pages: PageEvidenceUnit[] }>(`/api/sources/${encodePathSegment(sourceId)}/pages`, signalInit(options)),

  listThreads: async (courseId: string, options?: { signal?: AbortSignal }) =>
    fetchJson<{ threads: ChatThread[] }>(`/api/courses/${encodePathSegment(courseId)}/threads`, signalInit(options)),
  getThreadMessages: async (
    threadId: string,
    options?: { signal?: AbortSignal; limit?: number; beforeCreatedAt?: string; beforeId?: string },
  ) => {
    const sp = new URLSearchParams()
    if (options?.limit !== undefined) {
      sp.set('limit', String(options.limit))
    }
    if (options?.beforeCreatedAt !== undefined && options.beforeCreatedAt.length > 0) {
      sp.set('beforeCreatedAt', options.beforeCreatedAt)
    }
    if (options?.beforeId !== undefined && options.beforeId.length > 0) {
      sp.set('beforeId', options.beforeId)
    }
    const qs = sp.toString()
    return fetchJson<{ messages: ChatMessageItem[]; hasMore?: boolean }>(
      `/api/threads/${encodePathSegment(threadId)}/messages${qs ? `?${qs}` : ''}`,
      signalInit(options),
    )
  },

  async streamChat(
    courseId: string,
    payload: { threadId?: string; question: string; scopeSourceIds?: string[]; model?: string },
    handlers: {
      onTrace: (step: TraceStep) => void
      onDelta: (chunk: string) => void
      onDone: (result: {
        threadId: string
        messageId: string
        markdown: string
        citations: ValidatedCitation[]
        trace: TraceStep[]
        modelUsed?: string
      }) => void
      onError: (message: string) => void
    },
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const res = await fetch(`/api/courses/${encodePathSegment(courseId)}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        ...(options?.signal ? { signal: options.signal } : {}),
      })
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '')
        handlers.onError(text || `HTTP ${res.status}`)
        return
      }
      reader = res.body.getReader()
      const decoder = new TextDecoder()
      const maxSsePendingChars = 4 * 1024 * 1024
      let buffer = ''
      let scanOffset = 0
      let currentEvent = 'message'
      let dataLines: string[] = []
      let pendingEventChars = 0
      let settled = false

      const dispatchEvent = () => {
        if (settled) {
          return
        }
        if (dataLines.length === 0) {
          currentEvent = 'message'
          pendingEventChars = 0
          return
        }
        const raw = dataLines.join('\n').trim()
        dataLines = []
        pendingEventChars = 0
        const eventType = currentEvent
        currentEvent = 'message'
        if (!raw) {
          return
        }
        let data: Record<string, unknown>
        try {
          data = JSON.parse(raw) as Record<string, unknown>
        } catch {
          return
        }
        if (eventType === 'trace') {
          handlers.onTrace(data as unknown as TraceStep)
        } else if (eventType === 'delta') {
          handlers.onDelta(String(data['chunk'] ?? ''))
        } else if (eventType === 'done') {
          settled = true
          handlers.onDone(data as unknown as Parameters<typeof handlers.onDone>[0])
        } else if (eventType === 'error') {
          settled = true
          handlers.onError(String(data['message'] ?? '请求失败'))
        }
      }

      const failStreamSize = () => {
        settled = true
        dataLines = []
        pendingEventChars = 0
        buffer = ''
        handlers.onError('流式响应超出大小限制')
      }

      const processLine = (line: string) => {
        if (settled) {
          return
        }
        if (line === '') {
          dispatchEvent()
        } else if (line.startsWith('event:') || line.startsWith('data:')) {
          pendingEventChars += line.length + 1
          if (pendingEventChars > maxSsePendingChars) {
            failStreamSize()
            return
          }
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim()
          } else {
            dataLines.push(line.slice(5).trimStart())
          }
        }
      }

      const drainBufferLines = (flushTail: boolean) => {
        let lineStart = 0
        let cursor = scanOffset
        while (lineStart <= buffer.length) {
          if (settled) {
            break
          }
          const nl = buffer.indexOf('\n', cursor)
          if (nl === -1) {
            break
          }
          const lineEnd = nl > lineStart && buffer.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
          processLine(buffer.slice(lineStart, lineEnd))
          lineStart = nl + 1
          cursor = lineStart
        }
        if (settled) {
          return
        }
        const remaining = buffer.slice(lineStart)
        if (flushTail) {
          buffer = ''
          scanOffset = 0
          if (remaining !== '') {
            processLine(remaining)
          }
          dispatchEvent()
          return
        }
        buffer = remaining
        scanOffset = buffer.length
      }

      while (true) {
        const { value, done } = await reader.read()
        if (done) {
          buffer += decoder.decode()
          if (pendingEventChars + buffer.length > maxSsePendingChars) {
            failStreamSize()
            break
          }
          drainBufferLines(true)
          break
        }
        const decoded = decoder.decode(value, { stream: true })
        buffer += decoded
        if (pendingEventChars + buffer.length > maxSsePendingChars) {
          failStreamSize()
          break
        }
        drainBufferLines(false)
        if (settled) {
          break
        }
      }
      if (!settled && options?.signal?.aborted !== true) {
        handlers.onError('连接意外中断，未收到完整响应')
      }
    } catch (error) {
      if (options?.signal?.aborted === true) {
        return
      }
      handlers.onError(errorMessage(error))
    } finally {
      if (reader) {
        try {
          await reader.cancel()
        } catch {}
        try {
          reader.releaseLock()
        } catch {}
      }
    }
  },

  listPlans: async (courseId: string, options?: { signal?: AbortSignal }) =>
    fetchJson<{ plans: StudyPlan[] }>(`/api/courses/${encodePathSegment(courseId)}/plans`, signalInit(options)),
  createPlan: async (
    courseId: string,
    body: { mode: 'preview' | 'review'; scopeNodeIds?: string[]; focusNote?: string },
    options?: { signal?: AbortSignal },
  ) =>
    fetchJson<{ plan: StudyPlan }>(`/api/courses/${encodePathSegment(courseId)}/plans`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {}),
    }),
  togglePlanStep: async (planId: string, stepOrder: number, completed: boolean, options?: { signal?: AbortSignal }) =>
    fetchJson<{ plan: StudyPlan }>(
      `/api/plans/${encodePathSegment(planId)}/steps/${encodePathSegment(String(stepOrder))}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ completed }),
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    ),

  listNotes: async (courseId: string, options?: { signal?: AbortSignal }) =>
    fetchJson<{ notes: StudyNoteSummary[] }>(`/api/courses/${encodePathSegment(courseId)}/notes`, signalInit(options)),
  getNote: async (noteId: string, options?: { signal?: AbortSignal }) =>
    fetchJson<{ note: StudyNoteDetail }>(`/api/notes/${encodePathSegment(noteId)}`, signalInit(options)),
  createNote: async (
    courseId: string,
    body: { mode: 'preview' | 'review'; scopeNodeIds?: string[]; focusNote?: string },
  ) =>
    fetchJson<{ note: StudyNoteDetail }>(`/api/courses/${encodePathSegment(courseId)}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  deleteNote: async (noteId: string) =>
    fetchJson<{ ok: boolean }>(`/api/notes/${encodePathSegment(noteId)}`, { method: 'DELETE' }),
  getNoteTypst: async (noteId: string) =>
    fetchJson<{ cornellTyp: string; noteTyp: string; combinedTyp: string }>(
      `/api/notes/${encodePathSegment(noteId)}/typst`,
    ),
  downloadNotePdf: async (noteId: string): Promise<Blob> => {
    const res = await fetch(`/api/notes/${encodePathSegment(noteId)}/pdf`)
    if (!res.ok) {
      const text = await res.text()
      throw new Error(text || `HTTP ${res.status}`)
    }
    return res.blob()
  },

  listProblems: async (
    courseId: string,
    query?: { nodeId?: string; origin?: string; weaknessId?: string },
    options?: { signal?: AbortSignal },
  ) => {
    const sp = new URLSearchParams()
    if (query?.nodeId !== undefined && query.nodeId.length > 0) {
      sp.set('nodeId', query.nodeId)
    }
    if (query?.origin !== undefined && query.origin.length > 0) {
      sp.set('origin', query.origin)
    }
    if (query?.weaknessId !== undefined && query.weaknessId.length > 0) {
      sp.set('weaknessId', query.weaknessId)
    }
    const qs = sp.toString()
    return fetchJson<{ problems: ProblemItem[] }>(
      `/api/courses/${encodePathSegment(courseId)}/problems${qs ? `?${qs}` : ''}`,
      signalInit(options),
    )
  },
  submitAttempt: async (
    courseId: string,
    problemId: string,
    body: { userAnswerText: string; userAnswerImageDataUrl?: string },
    options?: { signal?: AbortSignal },
  ) =>
    fetchJson<{
      attemptId: string
      verdict: 'correct' | 'partial' | 'wrong'
      feedbackMarkdown: string
      detectedWeaknesses: WeaknessItem[]
    }>(`/api/courses/${encodePathSegment(courseId)}/problems/${encodePathSegment(problemId)}/attempt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {}),
    }),
  listWeaknesses: async (courseId: string, options?: { signal?: AbortSignal }) =>
    fetchJson<{ weaknesses: WeaknessItem[] }>(
      `/api/courses/${encodePathSegment(courseId)}/weaknesses`,
      signalInit(options),
    ),
  resolveWeakness: async (weaknessId: string, resolved: boolean) =>
    fetchJson<{ weakness: WeaknessItem }>(`/api/weaknesses/${encodePathSegment(weaknessId)}/resolve`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolved }),
    }),
  generateTargetedDrill: async (
    courseId: string,
    body: { weaknessId?: string; nodeId?: string; focusPrompt?: string },
    options?: { signal?: AbortSignal },
  ) =>
    fetchJson<{ problem: ProblemItem; verificationComputed: Record<string, unknown> }>(
      `/api/courses/${encodePathSegment(courseId)}/drills/generate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    ),

  getSettings: async () => fetchJson<{ settings: GatewaySettings }>('/api/settings'),
  saveSettings: async (settings: GatewaySettings) =>
    fetchJson<{ settings: GatewaySettings }>('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings),
    }),
  listGatewayModels: async () => fetchJson<{ models: GatewayModelEntry[] }>('/api/settings/models'),
}
