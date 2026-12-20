import { cleanup, fireEvent, render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client.ts'
import { clearToasts } from '../../components/ui/Toast.tsx'
import { GatewaySettingsProvider, useGatewaySettings } from '../../settings/gatewaySettings.tsx'
import { QaWorkspace } from './QaWorkspace.tsx'

const popoverMethods = [
  ['showPopover', 'open'],
  ['hidePopover', 'closed'],
] as const
const originalPopoverDescs = new Map<string, PropertyDescriptor | undefined>()

const sampleSettings = {
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test',
  exaApiKey: '',
  ingestModel: 'model-ingest',
  reasoningModel: 'model-reasoning',
  chatModel: 'model-chat-a',
  embeddingModel: 'embed-1',
}

function setupQaModelMocks(options?: { failSave?: boolean }) {
  vi.spyOn(api, 'listThreads').mockResolvedValue({ threads: [] })
  vi.spyOn(api, 'getThreadMessages').mockResolvedValue({ messages: [] })
  vi.spyOn(api, 'getSettings').mockResolvedValue({ settings: sampleSettings })
  vi.spyOn(api, 'listGatewayModels').mockResolvedValue({
    models: [
      { id: 'model-chat-a', displayName: 'Model A', type: 'chat', inputModalities: ['text'] },
      { id: 'model-chat-b', displayName: 'Model B', type: 'chat', inputModalities: ['text', 'image'] },
      { id: 'embed-1', displayName: 'Embed 1', type: 'embedding', inputModalities: ['text'] },
    ],
  })
  const saveSpy = options?.failSave
    ? vi.spyOn(api, 'saveSettings').mockRejectedValue(new Error('save failed'))
    : vi.spyOn(api, 'saveSettings').mockImplementation(async next => ({ settings: next }))
  const streamSpy = vi.spyOn(api, 'streamChat').mockImplementation(async (_courseId, _payload, handlers) => {
    handlers.onDone({
      threadId: 't-1',
      messageId: 'm-1',
      markdown: '回答完成',
      citations: [],
      trace: [],
    })
  })
  return { saveSpy, streamSpy }
}

beforeEach(() => {
  for (const [name, newState] of popoverMethods) {
    originalPopoverDescs.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name))
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      writable: true,
      value(this: HTMLElement) {
        this.dispatchEvent(Object.assign(new Event('toggle'), { newState }))
      },
    })
  }
})

afterEach(() => {
  clearToasts()
  cleanup()
  vi.restoreAllMocks()
  for (const [name] of popoverMethods) {
    const desc = originalPopoverDescs.get(name)
    if (desc) {
      Object.defineProperty(HTMLElement.prototype, name, desc)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, name)
    }
  }
})

describe('qaWorkspace chat model switcher', () => {
  it('switches chat model via composer toolbar, excludes embedding models, persists via settings, and syncs across provider consumers', async () => {
    const { saveSpy, streamSpy } = setupQaModelMocks()

    function MirrorChatModel() {
      const gateway = useGatewaySettings()
      return <span data-testid="mirror-chat-model">{gateway.chatModel()}</span>
    }

    const view = render(() => (
      <GatewaySettingsProvider>
        <MirrorChatModel />
        <QaWorkspace
          active={true}
          courseId="c-1"
          sources={[]}
          onSelectThreadId={vi.fn()}
          onConsumeAskDraft={vi.fn()}
          onOpenCitation={vi.fn()}
        />
      </GatewaySettingsProvider>
    ))

    const modelTrigger = view.getByRole('button', { name: '切换聊天模型' })
    await waitFor(() => {
      expect(modelTrigger.textContent).toContain('Model A')
      expect(view.getByTestId('mirror-chat-model').textContent).toBe('model-chat-a')
    })

    fireEvent.click(modelTrigger)
    flush()
    expect(modelTrigger.getAttribute('aria-expanded')).toBe('true')
    const modelMenu = document.getElementById(modelTrigger.getAttribute('aria-controls')!)!
    const options = [...modelMenu.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    const optionTexts = options.map(el => el.textContent ?? '')
    expect(optionTexts.some(text => text.includes('Model B'))).toBe(true)
    expect(optionTexts.some(text => text.includes('Embed 1'))).toBe(false)

    fireEvent.click(options.find(el => el.textContent?.includes('Model B'))!)

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith({
        ...sampleSettings,
        chatModel: 'model-chat-b',
      })
      expect(view.getByTestId('mirror-chat-model').textContent).toBe('model-chat-b')
    })

    const textarea = view.getByPlaceholderText('输入问题，Enter 发送，Shift+Enter 换行')
    fireEvent.input(textarea, { target: { value: '请解释弯曲正应力公式' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(1)
    })
    expect(streamSpy.mock.calls[0]?.[1]).toEqual({ question: '请解释弯曲正应力公式' })
  })

  it('passes the selected model as a per-request override when saving settings fails', async () => {
    const { streamSpy } = setupQaModelMocks({ failSave: true })

    const view = render(() => (
      <GatewaySettingsProvider>
        <QaWorkspace
          active={true}
          courseId="c-1"
          sources={[]}
          onSelectThreadId={vi.fn()}
          onConsumeAskDraft={vi.fn()}
          onOpenCitation={vi.fn()}
        />
      </GatewaySettingsProvider>
    ))

    const modelTrigger = view.getByRole('button', { name: '切换聊天模型' })
    await waitFor(() => {
      expect(modelTrigger.textContent).toContain('Model A')
    })

    fireEvent.click(modelTrigger)
    flush()
    const modelMenu = document.getElementById(modelTrigger.getAttribute('aria-controls')!)!
    const optionB = [...modelMenu.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(el =>
      el.textContent?.includes('Model B'),
    )!
    fireEvent.click(optionB)
    flush()

    const textarea = view.getByPlaceholderText('输入问题，Enter 发送，Shift+Enter 换行')
    fireEvent.input(textarea, { target: { value: '临时模型提问' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(1)
    })
    expect(streamSpy.mock.calls[0]?.[1]).toEqual({
      question: '临时模型提问',
      model: 'model-chat-b',
    })
  })

  it('buffers SSE onDelta chunks into one requestAnimationFrame update and flushes before onDone', async () => {
    const { streamSpy } = setupQaModelMocks()
    let rafCallback: FrameRequestCallback | undefined
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      rafCallback = cb
      return 1
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    let resolveDone!: () => void
    const donePromise = new Promise<void>(resolve => {
      resolveDone = resolve
    })

    streamSpy.mockImplementation(async (_courseId, _payload, handlers) => {
      handlers.onDelta('第一段')
      handlers.onDelta('第二段')
      flush()
      expect(document.body.textContent).not.toContain('第一段')

      rafCallback?.(16)
      flush()
      expect(document.body.textContent).toContain('第一段第二段')

      handlers.onDelta('尾段')
      await donePromise
      handlers.onDone({
        threadId: 't-1',
        messageId: 'm-1',
        markdown: '第一段第二段尾段',
        citations: [],
        trace: [],
      })
    })

    const view = render(() => (
      <GatewaySettingsProvider>
        <QaWorkspace
          active={true}
          courseId="c-1"
          sources={[]}
          onSelectThreadId={vi.fn()}
          onConsumeAskDraft={vi.fn()}
          onOpenCitation={vi.fn()}
        />
      </GatewaySettingsProvider>
    ))

    const textarea = view.getByPlaceholderText('输入问题，Enter 发送，Shift+Enter 换行')
    fireEvent.input(textarea, { target: { value: '流式缓冲测试' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(view.getByText('第一段第二段')).toBeInTheDocument()
    })

    resolveDone()
    await waitFor(() => {
      expect(view.queryByText('检索推演中')).toBeNull()
    })
  })

  it('aborts in-flight SSE stream on unmount and recovers streaming state on stream error', async () => {
    const { streamSpy } = setupQaModelMocks()
    let capturedSignal: AbortSignal | undefined
    streamSpy.mockImplementation(async (_courseId, _payload, _handlers, options) => {
      capturedSignal = options?.signal
      return new Promise(() => {})
    })

    const view = render(() => (
      <GatewaySettingsProvider>
        <QaWorkspace
          active={true}
          courseId="c-1"
          sources={[]}
          onSelectThreadId={vi.fn()}
          onConsumeAskDraft={vi.fn()}
          onOpenCitation={vi.fn()}
        />
      </GatewaySettingsProvider>
    ))

    const textarea = view.getByPlaceholderText('输入问题，Enter 发送，Shift+Enter 换行')
    fireEvent.input(textarea, { target: { value: '切页中断测试' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(capturedSignal).toBeDefined()
      expect(capturedSignal?.aborted).toBe(false)
    })

    view.unmount()
    expect(capturedSignal?.aborted).toBe(true)

    cleanup()
    streamSpy.mockRejectedValueOnce(new Error('network reset'))
    const view2 = render(() => (
      <GatewaySettingsProvider>
        <QaWorkspace
          active={true}
          courseId="c-1"
          sources={[]}
          onSelectThreadId={vi.fn()}
          onConsumeAskDraft={vi.fn()}
          onOpenCitation={vi.fn()}
        />
      </GatewaySettingsProvider>
    ))

    const textarea2 = view2.getByPlaceholderText('输入问题，Enter 发送，Shift+Enter 换行')
    fireEvent.input(textarea2, { target: { value: '报错恢复测试' } })
    flush()
    fireEvent.click(view2.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(view2.getByText('network reset')).toBeInTheDocument()
      expect(view2.getByRole('button', { name: '发送' })).toBeInTheDocument()
    })
  })

  it('guards foreign activeThreadId, clears stale messages across thread switches, and cancels active stream on dropdown switch', async () => {
    const tA1 = {
      id: 't-a1',
      courseId: 'c-1',
      title: '线程A1',
      createdAt: '2026-12-11T00:00:00Z',
      updatedAt: '2026-12-11T00:00:00Z',
    }
    const tA2 = {
      id: 't-a2',
      courseId: 'c-1',
      title: '线程A2',
      createdAt: '2026-12-11T00:01:00Z',
      updatedAt: '2026-12-11T00:01:00Z',
    }
    const listSpy = vi.spyOn(api, 'listThreads').mockResolvedValue({ threads: [tA1, tA2] })
    const getMsgsSpy = vi.spyOn(api, 'getThreadMessages').mockImplementation(async tid => ({
      messages: [
        {
          id: `msg-${tid}`,
          threadId: tid,
          role: 'assistant',
          contentMarkdown: `内容来自 ${tid}`,
          citations: [],
          trace: [],
          createdAt: '2026-12-11T00:00:00Z',
        },
      ],
    }))
    vi.spyOn(api, 'getSettings').mockResolvedValue({ settings: sampleSettings })
    vi.spyOn(api, 'listGatewayModels').mockResolvedValue({ models: [] })

    let streamSignal: AbortSignal | undefined
    const streamSpy = vi.spyOn(api, 'streamChat').mockImplementation(async (_cid, _payload, _h, options) => {
      streamSignal = options?.signal
      return new Promise(() => {})
    })

    const [activeThreadId, setActiveThreadId] = createSignal<string | undefined>('foreign-thread')
    const onSelectThreadId = vi.fn((tid: string | undefined) => setActiveThreadId(tid))

    const view = render(() => (
      <GatewaySettingsProvider>
        <QaWorkspace
          active={true}
          courseId="c-1"
          activeThreadId={activeThreadId()}
          sources={[]}
          onSelectThreadId={onSelectThreadId}
          onConsumeAskDraft={vi.fn()}
          onOpenCitation={vi.fn()}
        />
      </GatewaySettingsProvider>
    ))

    await waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(1)
    })
    expect(getMsgsSpy).not.toHaveBeenCalledWith('foreign-thread', expect.anything())

    await waitFor(() => {
      expect(view.getByText('内容来自 t-a1')).toBeInTheDocument()
    })

    // Start streaming on t-a1 then switch via dropdown to t-a2; active stream must abort and stale messages must clear
    const textarea = view.getByPlaceholderText('输入问题，Enter 发送，Shift+Enter 换行')
    fireEvent.input(textarea, { target: { value: '追问一句' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(1)
      expect(streamSignal?.aborted).toBe(false)
    })

    const selectTrigger = view.getByRole('button', { name: '选择历史对话' })
    fireEvent.click(selectTrigger)
    flush()
    const listbox = document.getElementById(selectTrigger.getAttribute('aria-controls')!)!
    const optA2 = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')].find(el =>
      el.textContent?.includes('线程A2'),
    )!
    fireEvent.click(optA2)
    flush()
    expect(streamSignal?.aborted).toBe(true)
    expect(view.queryByText('内容来自 t-a1')).toBeNull()

    await waitFor(() => {
      expect(view.getByText('内容来自 t-a2')).toBeInTheDocument()
    })
  })

  it('prevents duplicate concurrent ask submits, keeps liveChunks DOM append-only, and reconciles sequentially after onDone', async () => {
    setupQaModelMocks()
    const callOrder: string[] = []
    vi.spyOn(api, 'listThreads')
      .mockResolvedValueOnce({ threads: [] })
      .mockImplementation(async () => {
        callOrder.push('listThreads')
        return {
          threads: [
            {
              id: 't-new',
              courseId: 'c-1',
              title: '并发问题',
              createdAt: '2026-12-11T00:00:00Z',
              updatedAt: '2026-12-11T00:00:00Z',
            },
          ],
        }
      })
    vi.spyOn(api, 'getThreadMessages').mockImplementation(async tid => {
      callOrder.push(`getThreadMessages:${tid}`)
      return {
        messages: [
          {
            id: 'u-1',
            threadId: tid,
            role: 'user',
            contentMarkdown: '并发问题',
            citations: [],
            trace: [],
            createdAt: '2026-12-11T00:00:00Z',
          },
          {
            id: 'm-new',
            threadId: tid,
            role: 'assistant',
            contentMarkdown: '官方核定回答',
            citations: [],
            trace: [],
            createdAt: '2026-12-11T00:00:01Z',
          },
        ],
      }
    })

    let releaseChunk2!: () => void
    const chunk2Gate = new Promise<void>(resolve => {
      releaseChunk2 = resolve
    })
    let releaseDone!: () => void
    const doneGate = new Promise<void>(resolve => {
      releaseDone = resolve
    })
    let rafId = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      const id = ++rafId
      queueMicrotask(() => cb(id * 16))
      return id
    })

    const streamSpy = vi.spyOn(api, 'streamChat').mockImplementation(async (_cid, _payload, handlers) => {
      handlers.onDelta('首块内容')
      await chunk2Gate
      handlers.onDelta('续块内容')
      await doneGate
      handlers.onDone({
        threadId: 't-new',
        messageId: 'm-new',
        markdown: '首块内容续块内容',
        citations: [],
        trace: [],
      })
    })

    const [activeThreadId, setActiveThreadId] = createSignal<string | undefined>(undefined)
    const view = render(() => (
      <GatewaySettingsProvider>
        <QaWorkspace
          active={true}
          courseId="c-1"
          activeThreadId={activeThreadId()}
          sources={[]}
          onSelectThreadId={tid => setActiveThreadId(tid)}
          onConsumeAskDraft={vi.fn()}
          onOpenCitation={vi.fn()}
        />
      </GatewaySettingsProvider>
    ))

    const textarea = view.getByPlaceholderText('输入问题，Enter 发送，Shift+Enter 换行')
    fireEvent.input(textarea, { target: { value: '并发问题' } })
    flush()
    const sendBtn = view.getByRole('button', { name: '发送' })
    fireEvent.click(sendBtn)
    fireEvent.click(sendBtn)

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(1)
      expect(view.getByText('首块内容')).toBeInTheDocument()
    })

    const liveContainer = view.getByText('首块内容').closest('div')!
    const initialChildNodes = [...liveContainer.childNodes]
    callOrder.length = 0
    releaseChunk2()

    await waitFor(() => {
      expect(liveContainer.textContent).toBe('首块内容续块内容')
    })
    // Append-only liveChunks leaves existing chunk nodes connected rather than replacing container text
    expect(initialChildNodes.every(n => n.isConnected)).toBe(true)

    releaseDone()
    await waitFor(() => {
      expect(view.queryByText('检索推演中')).toBeNull()
      expect(view.getByText('官方核定回答')).toBeInTheDocument()
    })
    expect(callOrder).toEqual(['listThreads', 'getThreadMessages:t-new'])
  })

  it('ignores stale onDone and onError callbacks from a superseded stream without cancelling the active rAF', async () => {
    setupQaModelMocks()
    let staleHandlers!: Parameters<typeof api.streamChat>[2]
    const rafCallbacks: FrameRequestCallback[] = []
    let nextRafId = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      rafCallbacks.push(cb)
      return ++nextRafId
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    vi.spyOn(api, 'streamChat')
      .mockImplementationOnce(async (_cid, _payload, handlers) => {
        staleHandlers = handlers
        return new Promise(() => {})
      })
      .mockImplementationOnce(async (_cid, _payload, handlers) => {
        handlers.onDelta('新流首块')
        return new Promise(() => {})
      })

    const view = render(() => (
      <GatewaySettingsProvider>
        <QaWorkspace
          active={true}
          courseId="c-1"
          sources={[]}
          onSelectThreadId={vi.fn()}
          onConsumeAskDraft={vi.fn()}
          onOpenCitation={vi.fn()}
        />
      </GatewaySettingsProvider>
    ))

    const textarea = view.getByPlaceholderText('输入问题，Enter 发送，Shift+Enter 换行')
    fireEvent.input(textarea, { target: { value: '旧问题' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(staleHandlers).toBeDefined()
    })

    // Switching to 新对话 cancels stream 1, then starting stream 2 schedules a fresh rAF
    fireEvent.click(view.getByRole('button', { name: '新对话' }))
    flush()
    fireEvent.input(textarea, { target: { value: '新问题' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(rafCallbacks).toHaveLength(1)
    })

    cancelRafSpy.mockClear()
    staleHandlers.onError('stale error')
    staleHandlers.onDone({
      threadId: 't-stale',
      messageId: 'm-stale',
      markdown: '陈旧回答',
      citations: [],
      trace: [],
    })
    expect(cancelRafSpy).not.toHaveBeenCalled()

    rafCallbacks[0]?.(16)
    flush()
    expect(view.getByText('新流首块')).toBeInTheDocument()
  })

  it('clears pre-tool liveChunks and pending rAF preamble chunks when onTrace arrives', async () => {
    const { streamSpy } = setupQaModelMocks()
    const rafCallbacks: FrameRequestCallback[] = []
    let nextRafId = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      rafCallbacks.push(cb)
      return ++nextRafId
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    let releaseDone!: () => void
    const doneGate = new Promise<void>(resolve => {
      releaseDone = resolve
    })

    const view = render(() => (
      <GatewaySettingsProvider>
        <QaWorkspace
          active={true}
          courseId="c-1"
          sources={[]}
          onSelectThreadId={vi.fn()}
          onConsumeAskDraft={vi.fn()}
          onOpenCitation={vi.fn()}
        />
      </GatewaySettingsProvider>
    ))

    streamSpy.mockImplementation(async (_cid, _payload, handlers) => {
      handlers.onDelta('工具前试探文字')
      rafCallbacks[0]?.(16)
      flush()
      expect(view.getByText('工具前试探文字')).toBeInTheDocument()

      handlers.onDelta('尚未刷新的前导')
      handlers.onTrace({ tool: 'search', summary: '检索教材' })
      flush()
      expect(cancelRafSpy).toHaveBeenCalled()
      expect(view.queryByText('工具前试探文字')).toBeNull()
      expect(view.getByText('检索教材')).toBeInTheDocument()

      handlers.onDelta('最终答案')
      rafCallbacks.at(-1)?.(32)
      flush()
      expect(view.getByText('最终答案')).toBeInTheDocument()
      expect(view.queryByText(/尚未刷新的前导/)).toBeNull()

      await doneGate
      handlers.onDone({
        threadId: 't-1',
        messageId: 'm-1',
        markdown: '最终答案',
        citations: [],
        trace: [{ tool: 'search', summary: '检索教材' }],
      })
    })

    const textarea = view.getByPlaceholderText('输入问题，Enter 发送，Shift+Enter 换行')
    fireEvent.input(textarea, { target: { value: '工具回合流式测试' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(view.getByText('最终答案')).toBeInTheDocument()
    })
    releaseDone()
    await waitFor(() => {
      expect(view.queryByText('检索推演中')).toBeNull()
    })
  })

  it('loads latest 100 messages, prepends deduplicated older messages while preserving scroll position, and keeps older rows after follow-up reconcile', async () => {
    const thread = {
      id: 't-long',
      courseId: 'c-1',
      title: '长对话',
      createdAt: '2026-12-20T00:00:00Z',
      updatedAt: '2026-12-20T00:02:00Z',
    }
    vi.spyOn(api, 'listThreads').mockResolvedValue({ threads: [thread] })
    vi.spyOn(api, 'getSettings').mockResolvedValue({ settings: sampleSettings })
    vi.spyOn(api, 'listGatewayModels').mockResolvedValue({ models: [] })

    const olderMsg = {
      id: 'm-1',
      threadId: 't-long',
      role: 'user' as const,
      contentMarkdown: '更早的问题',
      citations: [],
      trace: [],
      createdAt: '2026-12-20T00:00:00Z',
    }
    const midMsg = {
      id: 'm-2',
      threadId: 't-long',
      role: 'assistant' as const,
      contentMarkdown: '中间的回答',
      citations: [],
      trace: [],
      createdAt: '2026-12-20T00:01:00Z',
    }
    const latestMsg = {
      id: 'm-3',
      threadId: 't-long',
      role: 'assistant' as const,
      contentMarkdown: '最新的回答',
      citations: [],
      trace: [],
      createdAt: '2026-12-20T00:02:00Z',
    }
    const followUpUser = {
      id: 'm-4',
      threadId: 't-long',
      role: 'user' as const,
      contentMarkdown: '追问问题',
      citations: [],
      trace: [],
      createdAt: '2026-12-20T00:03:00Z',
    }
    const followUpAssistant = {
      id: 'm-5',
      threadId: 't-long',
      role: 'assistant' as const,
      contentMarkdown: '追问回答',
      citations: [],
      trace: [],
      createdAt: '2026-12-20T00:03:01Z',
    }

    const getMsgsSpy = vi
      .spyOn(api, 'getThreadMessages')
      .mockResolvedValueOnce({ messages: [midMsg, latestMsg], hasMore: true })
      .mockResolvedValueOnce({ messages: [olderMsg, midMsg], hasMore: false })
      .mockResolvedValueOnce({ messages: [midMsg, latestMsg, followUpUser, followUpAssistant], hasMore: true })

    vi.spyOn(api, 'streamChat').mockImplementation(async (_cid, _payload, handlers) => {
      handlers.onDone({
        threadId: 't-long',
        messageId: 'm-5',
        markdown: '追问回答',
        citations: [],
        trace: [],
      })
    })

    const view = render(() => (
      <GatewaySettingsProvider>
        <QaWorkspace
          active={true}
          courseId="c-1"
          activeThreadId="t-long"
          sources={[]}
          onSelectThreadId={vi.fn()}
          onConsumeAskDraft={vi.fn()}
          onOpenCitation={vi.fn()}
        />
      </GatewaySettingsProvider>
    ))

    await waitFor(() => {
      expect(view.getByText('中间的回答')).toBeInTheDocument()
      expect(view.getByRole('button', { name: '加载更早消息' })).toBeInTheDocument()
    })
    expect(getMsgsSpy.mock.calls[0]?.[0]).toBe('t-long')
    expect(getMsgsSpy.mock.calls[0]?.[1]?.limit).toBe(100)
    expect(getMsgsSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)

    const scroller = view.getByText('中间的回答').closest('.thin-scroll') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => (view.queryByText('更早的问题') ? 950 : 400),
    })
    scroller.scrollTop = 40

    fireEvent.click(view.getByRole('button', { name: '加载更早消息' }))
    await waitFor(() => {
      expect(view.getByText('更早的问题')).toBeInTheDocument()
    })
    expect(getMsgsSpy.mock.calls[1]?.[0]).toBe('t-long')
    expect(getMsgsSpy.mock.calls[1]?.[1]?.limit).toBe(100)
    expect(getMsgsSpy.mock.calls[1]?.[1]?.beforeCreatedAt).toBe('2026-12-20T00:01:00Z')
    expect(getMsgsSpy.mock.calls[1]?.[1]?.beforeId).toBe('m-2')
    expect(getMsgsSpy.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal)
    expect(view.getAllByText('中间的回答')).toHaveLength(1)
    expect(view.queryByRole('button', { name: '加载更早消息' })).toBeNull()
    expect(scroller.scrollTop).toBe(590)

    const textarea = view.getByPlaceholderText('输入问题，Enter 发送，Shift+Enter 换行')
    fireEvent.input(textarea, { target: { value: '追问问题' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(view.getByText('追问回答')).toBeInTheDocument()
    })
    expect(view.getByText('更早的问题')).toBeInTheDocument()
    expect(view.queryByRole('button', { name: '加载更早消息' })).toBeNull()
  })
})
