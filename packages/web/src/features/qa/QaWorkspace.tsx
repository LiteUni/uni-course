import type { ChatMessageItem, ChatThread, SourceRecord, TraceStep, ValidatedCitation } from '../../api/client.ts'
import type { CitationTarget } from '../../components/RichMarkdown.tsx'
import { createEffect, createMemo, createSignal, flush, For, onSettled, Show, untrack } from 'solid-js'
import { api } from '../../api/client.ts'
import { IconPlus } from '../../components/Icons.tsx'
import { RichMarkdown } from '../../components/RichMarkdown.tsx'
import { Badge, NoticeBanner } from '../../components/ui/Badge.tsx'
import { Button } from '../../components/ui/Button.tsx'
import { CitationChip } from '../../components/ui/CitationChip.tsx'
import { Select } from '../../components/ui/Field.tsx'
import { errorMessage, isAbortError } from '../../lib/errors.ts'
import { buildGatewayModelOptions, useGatewaySettings } from '../../settings/gatewaySettings.tsx'

const messagePageSize = 100

function uniqueCitations(list: ValidatedCitation[]): ValidatedCitation[] {
  const seen = new Set<string>()
  return list.filter(cite => {
    const key = `${cite.kind}:${cite.sourceId ?? ''}:${cite.pageNumber ?? ''}:${cite.problemId ?? ''}:${cite.startSec ?? ''}:${cite.label}`
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })
}

export function QaWorkspace(props: {
  active: boolean
  courseId: string
  sources: SourceRecord[]
  activeThreadId?: string | undefined
  askDraft?: string | undefined
  onSelectThreadId: (threadId: string | undefined, replace?: boolean) => void
  onConsumeAskDraft: () => void
  onOpenCitation: (target: CitationTarget) => void
}) {
  const gateway = useGatewaySettings()
  const [threads, setThreads] = createSignal<ChatThread[]>([])
  const [threadsCourseId, setThreadsCourseId] = createSignal('')
  const [messages, setMessages] = createSignal<ChatMessageItem[]>([])
  const [hasMoreMessages, setHasMoreMessages] = createSignal(false)
  const [loadingOlder, setLoadingOlder] = createSignal(false)
  const [question, setQuestion] = createSignal('')
  const [scopeSourceId, setScopeSourceId] = createSignal('')
  const [streaming, setStreaming] = createSignal(false)
  const [liveTrace, setLiveTrace] = createSignal<TraceStep[]>([])
  const [liveChunks, setLiveChunks] = createSignal<Array<{ id: number; text: string }>>([])
  const [errorMsg, setErrorMsg] = createSignal('')
  let autoSelectedCourse = ''
  let pendingChunks: string[] = []
  let liveTextRafId: number | null = null
  let activeStreamAbort: AbortController | null = null
  let threadsAbort: AbortController | null = null
  let olderMessagesAbort: AbortController | null = null
  let scrollerRef: HTMLDivElement | undefined
  let workspaceEpoch = 0
  let nextChunkId = 0
  let completedStreamKey = ''

  function cancelLiveTextFrame() {
    if (liveTextRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(liveTextRafId)
    }
    liveTextRafId = null
    pendingChunks = []
  }

  function flushLiveTextBuffer() {
    if (liveTextRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(liveTextRafId)
    }
    liveTextRafId = null
    if (pendingChunks.length > 0) {
      const text = pendingChunks.join('')
      pendingChunks = []
      if (text !== '') {
        setLiveChunks(prev => [...prev, { id: ++nextChunkId, text }])
      }
    }
  }

  function cancelActiveStream() {
    workspaceEpoch += 1
    activeStreamAbort?.abort()
    activeStreamAbort = null
  }

  function cancelThreadsLoad() {
    threadsAbort?.abort()
    threadsAbort = null
  }

  function cancelOlderMessagesLoad() {
    olderMessagesAbort?.abort()
    olderMessagesAbort = null
    setLoadingOlder(false)
  }

  function clearLoadedMessages() {
    cancelOlderMessagesLoad()
    setMessages([])
    setHasMoreMessages(false)
  }

  onSettled(() => () => {
    cancelLiveTextFrame()
    cancelActiveStream()
    cancelThreadsLoad()
    cancelOlderMessagesLoad()
  })

  async function loadThreads(courseId: string) {
    cancelThreadsLoad()
    const controller = new AbortController()
    threadsAbort = controller
    try {
      const res = await api.listThreads(courseId, { signal: controller.signal })
      if (controller.signal.aborted || courseId !== props.courseId) {
        return
      }
      setThreads(res.threads)
      setThreadsCourseId(courseId)
      if (
        !streaming() &&
        props.activeThreadId !== undefined &&
        props.activeThreadId !== '' &&
        !res.threads.some(t => t.id === props.activeThreadId)
      ) {
        clearLoadedMessages()
        props.onSelectThreadId(undefined, true)
        return
      }
      const first = res.threads[0]
      if (
        props.active &&
        first &&
        autoSelectedCourse !== courseId &&
        (props.activeThreadId === undefined || props.activeThreadId === '') &&
        (props.askDraft === undefined || props.askDraft === '')
      ) {
        autoSelectedCourse = courseId
        props.onSelectThreadId(first.id, true)
      }
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return
      }
      if (courseId === props.courseId) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (threadsAbort === controller) {
        threadsAbort = null
      }
    }
  }

  createEffect(
    () => props.active && props.courseId !== '',
    shouldLoad => {
      if (shouldLoad) {
        gateway.ensureLoaded()
      }
    },
  )

  const workspaceCourseId = createMemo(() => props.courseId)

  createEffect(workspaceCourseId, cid => {
    autoSelectedCourse = ''
    completedStreamKey = ''
    cancelActiveStream()
    cancelThreadsLoad()
    cancelLiveTextFrame()
    setStreaming(false)
    setThreadsCourseId('')
    setThreads([])
    clearLoadedMessages()
    setScopeSourceId('')
    setQuestion('')
    setErrorMsg('')
    setLiveTrace([])
    setLiveChunks([])
    if (cid) {
      void loadThreads(cid)
    }
  })

  createEffect(
    () => ({
      list: threads(),
      active: props.active,
      listCid: threadsCourseId(),
      cid: props.courseId,
      activeThreadId: props.activeThreadId,
      askDraft: props.askDraft,
    }),
    ({ list, active, listCid, cid, activeThreadId, askDraft }) => {
      const first = list[0]
      if (
        active &&
        listCid === cid &&
        first &&
        activeStreamAbort === null &&
        autoSelectedCourse !== cid &&
        (activeThreadId === undefined || activeThreadId === '') &&
        (askDraft === undefined || askDraft === '')
      ) {
        autoSelectedCourse = cid
        let cancelled = false
        queueMicrotask(() => {
          if (
            !cancelled &&
            activeStreamAbort === null &&
            props.active &&
            props.courseId === cid &&
            (props.activeThreadId === undefined || props.activeThreadId === '')
          ) {
            props.onSelectThreadId(first.id, true)
          }
        })
        return () => {
          cancelled = true
        }
      }
      return undefined
    },
  )

  const threadTarget = createMemo(
    () => {
      const expectedCourseId = props.courseId
      const tid = props.activeThreadId ?? ''
      const listLoaded = expectedCourseId !== '' && threadsCourseId() === expectedCourseId
      const knownOwned = listLoaded && tid !== '' && threads().some(t => t.id === tid)
      return { tid, expectedCourseId, listLoaded, knownOwned }
    },
    {
      equals: (a, b) =>
        a.tid === b.tid &&
        a.expectedCourseId === b.expectedCourseId &&
        a.listLoaded === b.listLoaded &&
        a.knownOwned === b.knownOwned,
    },
  )

  createEffect(threadTarget, ({ tid, expectedCourseId, listLoaded, knownOwned }, prev) => {
    const streamKey = `${expectedCourseId}:${tid}`
    if (tid !== '' && completedStreamKey === streamKey) {
      completedStreamKey = ''
      return
    }
    if (tid === '') {
      if (prev?.tid !== undefined && prev.tid !== '') {
        clearLoadedMessages()
      }
      return
    }
    if (!listLoaded) {
      clearLoadedMessages()
      return
    }
    if (!knownOwned) {
      clearLoadedMessages()
      if (!untrack(streaming)) {
        props.onSelectThreadId(undefined, true)
      }
      return
    }
    if (prev?.tid !== tid) {
      clearLoadedMessages()
    } else {
      cancelOlderMessagesLoad()
    }
    const controller = new AbortController()
    void api
      .getThreadMessages(tid, { limit: messagePageSize, signal: controller.signal })
      .then(res => {
        if (controller.signal.aborted || expectedCourseId !== props.courseId || (props.activeThreadId ?? '') !== tid) {
          return
        }
        setMessages(res.messages)
        setHasMoreMessages(res.hasMore === true)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAbortError(error)) {
          return
        }
        if (expectedCourseId === props.courseId && (props.activeThreadId ?? '') === tid) {
          setErrorMsg(errorMessage(error))
        }
      })
    return () => {
      controller.abort()
    }
  })

  const incomingDraft = createMemo(() => props.askDraft)

  createEffect(incomingDraft, draft => {
    if (draft !== undefined && draft !== '') {
      cancelActiveStream()
      cancelLiveTextFrame()
      setStreaming(false)
      setLiveTrace([])
      setLiveChunks([])
      setQuestion(draft)
      clearLoadedMessages()
      props.onConsumeAskDraft()
    }
  })

  function selectThread(threadId: string) {
    if (threadId === (props.activeThreadId ?? '')) {
      return
    }
    completedStreamKey = ''
    cancelActiveStream()
    cancelLiveTextFrame()
    cancelOlderMessagesLoad()
    setStreaming(false)
    setLiveTrace([])
    setLiveChunks([])
    setErrorMsg('')
    props.onSelectThreadId(threadId || undefined, false)
  }

  async function loadOlderMessages() {
    const tid = props.activeThreadId ?? ''
    const targetCourseId = props.courseId
    const oldest = messages()[0]
    if (!tid || !targetCourseId || !oldest || !hasMoreMessages() || olderMessagesAbort !== null) {
      return
    }
    const controller = new AbortController()
    olderMessagesAbort = controller
    setLoadingOlder(true)
    try {
      const res = await api.getThreadMessages(tid, {
        limit: messagePageSize,
        beforeCreatedAt: oldest.createdAt,
        beforeId: oldest.id,
        signal: controller.signal,
      })
      if (controller.signal.aborted || props.courseId !== targetCourseId || (props.activeThreadId ?? '') !== tid) {
        return
      }
      const prevHeight = scrollerRef?.scrollHeight ?? 0
      const prevTop = scrollerRef?.scrollTop ?? 0
      setMessages(prev => {
        const existingIds = new Set(prev.map(m => m.id))
        const older = res.messages.filter(m => !existingIds.has(m.id))
        return older.length > 0 ? [...older, ...prev] : prev
      })
      setHasMoreMessages(res.hasMore === true)
      flush()
      if (scrollerRef) {
        const heightDelta = scrollerRef.scrollHeight - prevHeight
        if (heightDelta > 0) {
          scrollerRef.scrollTop = prevTop + heightDelta
        }
      }
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return
      }
      if (props.courseId === targetCourseId && (props.activeThreadId ?? '') === tid) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (olderMessagesAbort === controller) {
        olderMessagesAbort = null
        setLoadingOlder(false)
      }
    }
  }

  async function handleAsk(event?: SubmitEvent | KeyboardEvent) {
    event?.preventDefault()
    const q = question().trim()
    if (!q || activeStreamAbort !== null || !props.courseId) {
      return
    }

    const controller = new AbortController()
    activeStreamAbort = controller
    const epoch = ++workspaceEpoch
    cancelLiveTextFrame()

    setErrorMsg('')
    setStreaming(true)
    setLiveTrace([])
    setLiveChunks([])
    setQuestion('')

    const targetCourseId = props.courseId
    const ownerThreadId = props.activeThreadId ?? ''
    const tempUserMsg: ChatMessageItem = {
      id: `local-${Date.now()}`,
      threadId: ownerThreadId,
      role: 'user',
      contentMarkdown: q,
      citations: [],
      trace: [],
      createdAt: new Date().toISOString(),
    }
    setMessages(prev => [...prev, tempUserMsg])

    const isCurrentStream = () =>
      epoch === workspaceEpoch &&
      !controller.signal.aborted &&
      props.courseId === targetCourseId &&
      (props.activeThreadId ?? '') === ownerThreadId

    let donePayload: {
      threadId: string
      messageId: string
      markdown: string
      citations: ValidatedCitation[]
      trace: TraceStep[]
    } | null = null

    try {
      await gateway.flushPendingSave()
      if (!isCurrentStream()) {
        return
      }
      const overrideModel = gateway.unsavedChatModel()

      await api.streamChat(
        targetCourseId,
        {
          ...(ownerThreadId !== '' ? { threadId: ownerThreadId } : {}),
          question: q,
          ...(scopeSourceId() !== '' ? { scopeSourceIds: [scopeSourceId()] } : {}),
          ...(overrideModel !== undefined ? { model: overrideModel } : {}),
        },
        {
          onTrace: step => {
            if (!isCurrentStream()) {
              return
            }
            // Clear tentative pre-tool preamble chunks so tool-turn text doesn't prefix the final answer
            cancelLiveTextFrame()
            setLiveChunks(prev => (prev.length === 0 ? prev : []))
            setLiveTrace(prev => [...prev, step])
          },
          onDelta: chunk => {
            if (!isCurrentStream()) {
              return
            }
            pendingChunks.push(chunk)
            if (liveTextRafId === null) {
              if (typeof requestAnimationFrame === 'function') {
                liveTextRafId = requestAnimationFrame(() => {
                  liveTextRafId = null
                  if (isCurrentStream()) {
                    flushLiveTextBuffer()
                  } else {
                    pendingChunks = []
                  }
                })
              } else {
                flushLiveTextBuffer()
              }
            }
          },
          onDone: done => {
            if (!isCurrentStream()) {
              return
            }
            cancelLiveTextFrame()
            donePayload = done
            const now = new Date().toISOString()
            const assistantMsg: ChatMessageItem = {
              id: done.messageId,
              threadId: done.threadId,
              role: 'assistant',
              contentMarkdown: done.markdown,
              citations: done.citations,
              trace: done.trace,
              createdAt: now,
            }
            if (threadsCourseId() !== targetCourseId) {
              setThreadsCourseId(targetCourseId)
            }
            if (!threads().some(t => t.id === done.threadId)) {
              setThreads(prev => [
                {
                  id: done.threadId,
                  courseId: targetCourseId,
                  title: q.slice(0, 48),
                  createdAt: now,
                  updatedAt: now,
                },
                ...prev,
              ])
            }
            setMessages(prev => [
              ...prev.map(m => (m.id === tempUserMsg.id ? { ...m, threadId: done.threadId } : m)),
              assistantMsg,
            ])
            setStreaming(false)
            setLiveChunks([])
            setLiveTrace([])
            if (props.active && done.threadId !== ownerThreadId) {
              completedStreamKey = `${targetCourseId}:${done.threadId}`
              props.onSelectThreadId(done.threadId, false)
            }
          },
          onError: msg => {
            if (!isCurrentStream()) {
              return
            }
            flushLiveTextBuffer()
            setStreaming(false)
            setErrorMsg(msg)
          },
        },
        { signal: controller.signal },
      )

      if (
        donePayload !== null &&
        epoch === workspaceEpoch &&
        !controller.signal.aborted &&
        props.courseId === targetCourseId
      ) {
        const settledDone: { threadId: string } = donePayload
        const currentSelected = props.activeThreadId ?? ''
        if (currentSelected === settledDone.threadId || currentSelected === ownerThreadId) {
          const threadsRes = await api.listThreads(targetCourseId, { signal: controller.signal })
          if (epoch === workspaceEpoch && !controller.signal.aborted && props.courseId === targetCourseId) {
            setThreads(threadsRes.threads)
            setThreadsCourseId(targetCourseId)
            const msgRes = await api.getThreadMessages(settledDone.threadId, {
              limit: messagePageSize,
              signal: controller.signal,
            })
            if (
              epoch === workspaceEpoch &&
              !controller.signal.aborted &&
              props.courseId === targetCourseId &&
              ((props.activeThreadId ?? '') === settledDone.threadId || (props.activeThreadId ?? '') === '') &&
              msgRes.messages.length > 0
            ) {
              const firstIncomingId = msgRes.messages[0]!.id
              const current = messages()
              const overlapIdx = current.findIndex(m => m.id === firstIncomingId)
              if (overlapIdx > 0) {
                setMessages([...current.slice(0, overlapIdx), ...msgRes.messages])
              } else {
                setMessages(msgRes.messages)
                setHasMoreMessages(msgRes.hasMore === true)
              }
            }
          }
        }
      }
    } catch (error) {
      if (
        epoch === workspaceEpoch &&
        !controller.signal.aborted &&
        !isAbortError(error) &&
        props.courseId === targetCourseId
      ) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (activeStreamAbort === controller) {
        activeStreamAbort = null
        setStreaming(false)
      }
    }
  }

  const threadOptions = createMemo(() => [
    { value: '', label: '当前新对话' },
    ...threads().map(t => ({ value: t.id, label: t.title })),
  ])

  const scopeOptions = createMemo(() => [
    { value: '', label: '全部资料' },
    ...props.sources.map(s => ({ value: s.id, label: s.title })),
  ])

  const chatModelOptions = createMemo(() => buildGatewayModelOptions(gateway.models(), gateway.chatModel()))

  return (
    <div class="flex min-h-0 flex-1 flex-col bg-surface">
      <div ref={scrollerRef} class="thin-scroll flex-1 overflow-x-clip overflow-y-auto px-4 py-5 sm:px-6 sm:py-6">
        <div class="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-5">
          <Show when={threads().length > 0 || messages().length > 0}>
            <div class="flex items-center justify-between gap-2">
              <Select
                size="sm"
                variant="ghost"
                wrapperClass="max-w-xs min-w-0 flex-1"
                aria-label="选择历史对话"
                options={threadOptions()}
                value={props.activeThreadId ?? ''}
                onChange={tid => selectThread(tid)}
              />

              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  completedStreamKey = ''
                  cancelActiveStream()
                  cancelLiveTextFrame()
                  setStreaming(false)
                  setLiveTrace([])
                  setLiveChunks([])
                  setErrorMsg('')
                  props.onSelectThreadId(undefined, false)
                  clearLoadedMessages()
                }}
              >
                <IconPlus />
                <span>新对话</span>
              </Button>
            </div>
          </Show>

          <Show
            when={messages().length > 0 || streaming()}
            fallback={
              <div class="flex flex-col items-center gap-2 py-14 text-center">
                <h2 class="text-lg font-semibold tracking-tight text-heading">向课程资料提问</h2>
                <p class="max-w-md text-sm leading-6 text-muted">
                  输入概念推导、公式条件、习题编号或课堂问题，结论附带可跳转的原页引用。
                </p>
              </div>
            }
          >
            <div class="flex min-w-0 flex-col gap-6">
              <Show when={hasMoreMessages()}>
                <div class="flex justify-center">
                  <Button size="sm" variant="ghost" disabled={loadingOlder()} onClick={() => void loadOlderMessages()}>
                    {loadingOlder() ? '加载中…' : '加载更早消息'}
                  </Button>
                </div>
              </Show>
              <For each={messages()} keyed={msg => msg.id}>
                {msg => (
                  <Show
                    when={msg().role === 'assistant'}
                    fallback={
                      <div class="ml-auto max-w-[82%] rounded-[11px] bg-inset px-3.5 py-2 text-sm leading-6 text-pretty text-heading">
                        {msg().contentMarkdown}
                      </div>
                    }
                  >
                    <article class="flex min-w-0 flex-col gap-2.5">
                      <Show when={msg().trace.length > 0}>
                        <details class="text-xs text-muted">
                          <summary class="quiet-summary w-fit">已核查 {msg().trace.length} 步检索轨迹</summary>
                          <div class="flex flex-wrap gap-1.5 pt-2">
                            <For each={msg().trace}>{step => <Badge tone="neutral">{step.summary}</Badge>}</For>
                          </div>
                        </details>
                      </Show>

                      <RichMarkdown
                        content={msg().contentMarkdown}
                        onCiteClick={target => props.onOpenCitation(target)}
                      />

                      <Show when={msg().citations.length > 0}>
                        <div class="flex flex-wrap gap-1.5 pt-1">
                          <For each={uniqueCitations(msg().citations)}>
                            {cite => (
                              <CitationChip
                                kind={cite.kind}
                                onClick={() =>
                                  props.onOpenCitation({
                                    kind: cite.kind,
                                    ...(cite.sourceId !== null && cite.sourceId !== ''
                                      ? { sourceId: cite.sourceId }
                                      : {}),
                                    ...(cite.pageNumber !== null && cite.pageNumber !== undefined
                                      ? { pageNumber: cite.pageNumber }
                                      : {}),
                                    ...(cite.problemId !== undefined && cite.problemId !== ''
                                      ? { problemId: cite.problemId }
                                      : {}),
                                    ...(cite.startSec !== undefined ? { startSec: cite.startSec } : {}),
                                    ...(cite.endSec !== undefined ? { endSec: cite.endSec } : {}),
                                  })
                                }
                              >
                                {cite.label}
                              </CitationChip>
                            )}
                          </For>
                        </div>
                      </Show>
                    </article>
                  </Show>
                )}
              </For>

              <Show when={streaming()}>
                <article class="flex min-w-0 flex-col gap-2.5">
                  <div class="flex flex-wrap gap-1.5">
                    <Badge tone="accent">检索推演中</Badge>
                    <For each={liveTrace()}>{step => <Badge tone="neutral">{step.summary}</Badge>}</For>
                  </div>
                  <Show when={liveChunks().length > 0}>
                    <div class="text-sm leading-relaxed whitespace-pre-wrap text-foreground">
                      <For each={liveChunks()} keyed={chunk => chunk.id}>
                        {chunk => <>{chunk().text}</>}
                      </For>
                    </div>
                  </Show>
                </article>
              </Show>
            </div>
          </Show>

          <Show when={errorMsg()}>
            <NoticeBanner tone="danger">{errorMsg()}</NoticeBanner>
          </Show>
        </div>
      </div>

      <div class="shrink-0 bg-surface px-4 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:px-6">
        <div class="mx-auto w-full max-w-3xl">
          <form
            class="flex flex-col rounded-xl border border-separator bg-inset/65 transition-colors duration-[var(--duration-fast)] focus-within:border-accent focus-within:bg-surface"
            onSubmit={e => void handleAsk(e)}
          >
            <textarea
              class="max-h-48 min-h-16 w-full resize-none border-0 bg-transparent px-4 pt-3 pb-2 text-sm leading-6 text-heading outline-none placeholder:text-muted/75"
              placeholder="输入问题，Enter 发送，Shift+Enter 换行"
              value={question()}
              onInput={e => setQuestion(e.currentTarget.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void handleAsk(e)
                }
              }}
            />
            <div class="flex items-center justify-between gap-2 border-t border-separator-subtle px-2.5 py-1.5">
              <div class="flex min-w-0 flex-1 items-center gap-1">
                <Select
                  size="sm"
                  variant="ghost"
                  wrapperClass="max-w-[150px] min-w-0 shrink sm:max-w-[190px]"
                  aria-label="限定检索资料范围"
                  options={scopeOptions()}
                  value={scopeSourceId()}
                  onChange={sid => setScopeSourceId(sid)}
                />

                <Select
                  size="sm"
                  variant="ghost"
                  searchable
                  allowCustomValue
                  placeholder="选择模型"
                  searchPlaceholder="搜索或输入模型…"
                  wrapperClass="max-w-[180px] min-w-0 shrink sm:max-w-[240px]"
                  aria-label="切换聊天模型"
                  options={chatModelOptions()}
                  value={gateway.chatModel()}
                  onChange={next => {
                    void gateway.updateModelRole('chat', next)
                  }}
                />
              </div>

              <Button
                type="submit"
                size="sm"
                variant="primary"
                class="shrink-0"
                disabled={streaming() || !question().trim()}
              >
                {streaming() ? '生成中…' : '发送'}
              </Button>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}
