import { cleanup, fireEvent, render, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from './api/client.ts'
import { App } from './App.tsx'

const originalMatchMedia = window.matchMedia

class MockEventSource {
  static instances: MockEventSource[] = []
  private readonly listeners = new Map<string, Array<(event: MessageEvent) => void>>()
  addEventListener = vi.fn((type: string, cb: (event: MessageEvent) => void) => {
    const list = this.listeners.get(type) ?? []
    list.push(cb)
    this.listeners.set(type, list)
  })
  close = vi.fn()

  constructor() {
    MockEventSource.instances.push(this)
  }

  emit(type: string, data: unknown) {
    const event = { data: JSON.stringify(data) } as MessageEvent
    for (const cb of this.listeners.get(type) ?? []) {
      cb(event)
    }
  }
}

const coursesFixture = [
  {
    id: 'c1',
    name: '物理化学',
    term: '2026秋',
    description: '',
    createdAt: '2026-12-11T00:00:00Z',
    sourceCount: 1,
    nodeCount: 2,
    noteCount: 1,
    problemCount: 1,
    activeWeaknessCount: 0,
    latestNote: {
      id: 'n1',
      title: '物理化学考前总复习',
      mode: 'review' as const,
      updatedAt: '2026-12-11T00:00:00Z',
    },
  },
  {
    id: 'c2',
    name: '材料力学 Ⅰ',
    term: '2026秋',
    description: '',
    createdAt: '2026-12-10T00:00:00Z',
    sourceCount: 1,
    nodeCount: 2,
    noteCount: 1,
    problemCount: 0,
    activeWeaknessCount: 0,
    latestNote: {
      id: 'n2',
      title: '材料力学弯曲正应力',
      mode: 'preview' as const,
      updatedAt: '2026-12-10T00:00:00Z',
    },
  },
]

const notesByCourse: Record<
  string,
  Array<{
    id: string
    courseId: string
    nodeId: null
    scopeNodeIds: string[]
    mode: 'preview' | 'review'
    title: string
    subtitle: string
    moduleCount: number
    createdAt: string
    updatedAt: string
  }>
> = {
  c1: [
    {
      id: 'n1',
      courseId: 'c1',
      nodeId: null,
      scopeNodeIds: [],
      mode: 'review',
      title: '物理化学考前总复习',
      subtitle: '化学平衡与相平衡',
      moduleCount: 1,
      createdAt: '2026-12-11T00:00:00Z',
      updatedAt: '2026-12-11T00:00:00Z',
    },
  ],
  c2: [
    {
      id: 'n2',
      courseId: 'c2',
      nodeId: null,
      scopeNodeIds: [],
      mode: 'preview',
      title: '材料力学弯曲正应力',
      subtitle: '第 6 章',
      moduleCount: 1,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
    },
  ],
}

const noteDetailsById = {
  n1: {
    ...notesByCourse['c1']![0]!,
    modules: [
      {
        id: 'm-01',
        number: '01',
        title: '化学反应的方向、限度与亲和势',
        subtitle: '化学平衡',
        kind: 'concept' as const,
        nodeId: null,
        rows: [
          {
            cueTitle: '反应进度',
            cueQuestion: '如何定义反应进度？',
            noteMarkdown: '在等温等压条件下讨论反应进度。',
          },
        ],
      },
    ],
  },
  n2: {
    ...notesByCourse['c2']![0]!,
    modules: [
      {
        id: 'm-02',
        number: '01',
        title: '纯弯曲梁的正应力公式',
        subtitle: '第 6 章',
        kind: 'concept' as const,
        nodeId: null,
        rows: [
          {
            cueTitle: '中性轴',
            cueQuestion: '中性轴位于截面的什么位置？',
            noteMarkdown: '纯弯曲时中性轴通过截面形心。',
          },
        ],
      },
    ],
  },
}

beforeEach(() => {
  MockEventSource.instances = []
  window.history.replaceState(null, '', '/')
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  })
  vi.stubGlobal('EventSource', MockEventSource)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: originalMatchMedia,
  })
})

function mockAppApis() {
  vi.spyOn(api, 'listCourses').mockResolvedValue({ courses: coursesFixture })
  vi.spyOn(api, 'listSources').mockResolvedValue({ sources: [] })
  vi.spyOn(api, 'getCourseTree').mockResolvedValue({ nodes: [], mediaSegments: [] })
  vi.spyOn(api, 'listNotes').mockImplementation(async courseId => ({ notes: notesByCourse[courseId] ?? [] }))
  const getNoteSpy = vi.spyOn(api, 'getNote').mockImplementation(async noteId => ({
    note: noteId === 'n2' ? noteDetailsById.n2 : noteDetailsById.n1,
  }))
  vi.spyOn(api, 'listPlans').mockResolvedValue({ plans: [] })
  vi.spyOn(api, 'listThreads').mockResolvedValue({ threads: [] })
  vi.spyOn(api, 'listProblems').mockResolvedValue({ problems: [] })
  vi.spyOn(api, 'listWeaknesses').mockResolvedValue({ weaknesses: [] })
  vi.spyOn(api, 'getSettings').mockResolvedValue({
    settings: {
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      exaApiKey: '',
      ingestModel: 'm-ingest',
      reasoningModel: 'm-reason',
      chatModel: 'm-chat',
      embeddingModel: 'm-embed',
    },
  })
  vi.spyOn(api, 'listGatewayModels').mockResolvedValue({ models: [] })
  return { getNoteSpy }
}

function getCourseCardButton(view: ReturnType<typeof render>, courseName: string, actionName: '讲义' | '刷题') {
  const headerButton = view.getByRole('button', { name: `${courseName}2026秋` })
  const card = headerButton.closest('article')!
  return within(card).getByRole('button', { name: actionName })
}

describe('app multi-desk Field and Desk lifecycle', () => {
  it('supports multiple concurrent course Desks, preserves scroll and self-test progress, and closes only the exited Desk on X', async () => {
    const { getNoteSpy } = mockAppApis()
    const view = render(() => <App />)

    await waitFor(() => {
      expect(view.getByRole('button', { name: '物理化学2026秋' })).toBeInTheDocument()
      expect(view.getByRole('button', { name: '材料力学 Ⅰ2026秋' })).toBeInTheDocument()
    })

    expect(view.queryByRole('button', { name: /进入书桌/ })).toBeNull()
    expect(view.queryByRole('button', { name: '展开书桌' })).toBeNull()

    fireEvent.click(getCourseCardButton(view, '物理化学', '讲义'))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/courses/c1/notes/n1')
      expect(view.getByText('在等温等压条件下讨论反应进度。')).toBeInTheDocument()
    })

    const concealBtn1 = view.getByRole('button', { name: '遮挡自测' })
    const noteBody1 = view.getByText('在等温等压条件下讨论反应进度。')
    fireEvent.click(concealBtn1)
    flush()
    expect(concealBtn1).toHaveAttribute('aria-pressed', 'true')
    const scroller1 = noteBody1.closest('.thin-scroll') as HTMLDivElement
    scroller1.scrollTop = 320

    fireEvent.click(view.getByRole('button', { name: '返回场地' }))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/')
      expect(view.getByRole('button', { name: '进入书桌 1：物理化学 · 讲义' })).toBeInTheDocument()
      expect(view.getByRole('button', { name: '展开书桌' })).toBeInTheDocument()
    })

    fireEvent.click(getCourseCardButton(view, '材料力学 Ⅰ', '讲义'))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/courses/c2/notes/n2')
      expect(view.getByText('纯弯曲时中性轴通过截面形心。')).toBeInTheDocument()
    })

    expect(view.getByRole('button', { name: '切换至书桌 1：物理化学 · 讲义' })).toBeInTheDocument()
    expect(view.getByRole('button', { name: '切换至书桌 2：材料力学 Ⅰ · 讲义' })).toBeInTheDocument()

    fireEvent.click(view.getByRole('button', { name: '切换至书桌 1：物理化学 · 讲义' }))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/courses/c1/notes/n1')
      expect(view.getByRole('button', { name: '遮挡自测' })).toHaveAttribute('aria-pressed', 'true')
      expect(scroller1.scrollTop).toBe(320)
    })
    expect(concealBtn1.isConnected).toBe(true)
    expect(noteBody1.isConnected).toBe(true)
    expect(getNoteSpy).toHaveBeenCalledTimes(2)

    fireEvent.click(view.getByRole('button', { name: '切换至书桌 2：材料力学 Ⅰ · 讲义' }))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/courses/c2/notes/n2')
    })

    fireEvent.click(view.getByRole('button', { name: '退出当前课程' }))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/')
      expect(view.queryByRole('button', { name: /进入书桌 2/ })).toBeNull()
      expect(view.getByRole('button', { name: '进入书桌 1：物理化学 · 讲义' })).toBeInTheDocument()
    })

    fireEvent.click(view.getByRole('button', { name: '进入书桌 1：物理化学 · 讲义' }))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/courses/c1/notes/n1')
      expect(view.getByRole('button', { name: '遮挡自测' })).toHaveAttribute('aria-pressed', 'true')
      expect(scroller1.scrollTop).toBe(320)
    })

    fireEvent.click(view.getByRole('button', { name: '并排打开分栏' }))
    flush()
    fireEvent.click(view.getByRole('button', { name: '问答+' }))
    flush()
    await waitFor(() => {
      expect(view.getAllByRole('button', { name: '关闭此分栏' })).toHaveLength(2)
    })

    fireEvent.click(view.getAllByRole('button', { name: '关闭此分栏' })[1]!)
    await waitFor(() => {
      expect(window.location.pathname).toBe('/courses/c1/notes/n1')
      expect(view.getByRole('button', { name: '退出当前课程' })).toBeInTheDocument()
    })

    fireEvent.click(view.getByRole('button', { name: '退出当前课程' }))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/')
      expect(view.queryByRole('button', { name: /进入书桌/ })).toBeNull()
      expect(view.queryByRole('button', { name: '展开书桌' })).toBeNull()
    })
  })

  it('opens a second Desk when choosing a different workspace tab of the same course from Field', async () => {
    mockAppApis()
    const view = render(() => <App />)

    await waitFor(() => {
      expect(view.getByRole('button', { name: '物理化学2026秋' })).toBeInTheDocument()
    })

    fireEvent.click(getCourseCardButton(view, '物理化学', '讲义'))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/courses/c1/notes/n1')
      expect(view.getByText('在等温等压条件下讨论反应进度。')).toBeInTheDocument()
    })

    fireEvent.click(view.getByRole('button', { name: '遮挡自测' }))
    flush()
    fireEvent.click(view.getByRole('button', { name: '返回场地' }))

    await waitFor(() => {
      expect(window.location.pathname).toBe('/')
    })

    fireEvent.click(getCourseCardButton(view, '物理化学', '刷题'))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/courses/c1/practice')
      expect(view.getByRole('button', { name: '切换至书桌 1：物理化学 · 讲义' })).toBeInTheDocument()
      expect(view.getByRole('button', { name: '切换至书桌 2：物理化学 · 刷题' })).toBeInTheDocument()
    })

    fireEvent.click(view.getByRole('button', { name: '退出当前课程' }))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/')
      expect(view.getByRole('button', { name: '进入书桌 1：物理化学 · 讲义' })).toBeInTheDocument()
      expect(view.queryByRole('button', { name: /进入书桌 2/ })).toBeNull()
    })

    fireEvent.click(view.getByRole('button', { name: '进入书桌 1：物理化学 · 讲义' }))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/courses/c1/notes/n1')
      expect(view.getByRole('button', { name: '遮挡自测' })).toHaveAttribute('aria-pressed', 'true')
    })
  })

  it('coalesces processing SSE job progress events and refreshes immediately on ready', async () => {
    mockAppApis()
    const listCoursesSpy = vi.mocked(api.listCourses)
    const listSourcesSpy = vi.mocked(api.listSources)
    const view = render(() => <App />)

    await waitFor(() => {
      expect(view.getByRole('button', { name: '物理化学2026秋' })).toBeInTheDocument()
    })

    fireEvent.click(getCourseCardButton(view, '物理化学', '讲义'))
    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
      expect(listSourcesSpy).toHaveBeenCalledTimes(1)
    })

    const es = MockEventSource.instances[0]!
    listCoursesSpy.mockClear()
    listSourcesSpy.mockClear()

    vi.useFakeTimers()
    es.emit('job', { type: 'job', courseId: 'c1', sourceId: 's1', status: 'processing', progressMessage: '1/10' })
    es.emit('job', { type: 'job', courseId: 'c1', sourceId: 's1', status: 'processing', progressMessage: '2/10' })
    es.emit('job', { type: 'job', courseId: 'c1', sourceId: 's1', status: 'processing', progressMessage: '3/10' })
    expect(listSourcesSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(400)
    expect(listSourcesSpy).toHaveBeenCalledTimes(1)
    expect(listCoursesSpy).toHaveBeenCalledTimes(1)

    es.emit('job', { type: 'job', courseId: 'c1', sourceId: 's1', status: 'processing', progressMessage: '4/10' })
    expect(listSourcesSpy).toHaveBeenCalledTimes(1)
    es.emit('job', { type: 'job', courseId: 'c1', sourceId: 's1', status: 'ready', progressMessage: '' })
    expect(listSourcesSpy).toHaveBeenCalledTimes(2)
    expect(listCoursesSpy).toHaveBeenCalledTimes(2)
  })

  it('shares a single EventSource across multiple Desks on the same course and invalidates on import', async () => {
    mockAppApis()
    const listSourcesSpy = vi.mocked(api.listSources)
    vi.spyOn(api, 'importDirectory').mockResolvedValue({
      registered: [{ sourceId: 's-new', kind: 'slides', title: '新资料', deduplicated: false }],
      queuedCount: 1,
    })

    const view = render(() => <App />)
    await waitFor(() => {
      expect(view.getByRole('button', { name: '物理化学2026秋' })).toBeInTheDocument()
    })

    fireEvent.click(getCourseCardButton(view, '物理化学', '讲义'))
    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
    })

    fireEvent.click(view.getByRole('button', { name: '返回场地' }))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/')
    })

    fireEvent.click(getCourseCardButton(view, '物理化学', '刷题'))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/courses/c1/practice')
    })
    expect(MockEventSource.instances).toHaveLength(1)
    expect(MockEventSource.instances[0]!.close).not.toHaveBeenCalled()

    // Triggering import from Field while Desks for c1 remain mounted invalidates only once per import
    listSourcesSpy.mockClear()
    fireEvent.click(view.getByRole('button', { name: '返回场地' }))
    await waitFor(() => {
      expect(window.location.pathname).toBe('/')
    })
    const card = view.getByRole('button', { name: '物理化学2026秋' }).closest('article')!
    fireEvent.click(within(card).getByRole('button', { name: '导入' }))
    flush()
    fireEvent.input(view.getByLabelText('文件夹路径'), { target: { value: '/tmp/pchem' } })
    fireEvent.click(view.getByRole('button', { name: '开始导入' }))
    await waitFor(() => {
      expect(listSourcesSpy).toHaveBeenCalledTimes(1)
    })

    // Closing Desk 2 keeps shared EventSource alive for Desk 1; closing Desk 1 closes EventSource
    fireEvent.click(view.getByRole('button', { name: '进入书桌 2：物理化学 · 刷题' }))
    await waitFor(() => expect(window.location.pathname).toBe('/courses/c1/practice'))
    fireEvent.click(view.getByRole('button', { name: '退出当前课程' }))
    await waitFor(() => expect(window.location.pathname).toBe('/'))
    expect(MockEventSource.instances[0]!.close).not.toHaveBeenCalled()

    fireEvent.click(view.getByRole('button', { name: '进入书桌 1：物理化学 · 讲义' }))
    await waitFor(() => expect(window.location.pathname).toBe('/courses/c1/notes/n1'))
    fireEvent.click(view.getByRole('button', { name: '退出当前课程' }))
    await waitFor(() => {
      expect(MockEventSource.instances[0]!.close).toHaveBeenCalledTimes(1)
    })
  })
})
