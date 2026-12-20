import type { PageEvidenceUnit, SourceRecord } from '../../api/client.ts'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { api } from '../../api/client.ts'
import { IconChevronLeft, IconChevronRight, IconClose } from '../../components/Icons.tsx'
import { RichMarkdown } from '../../components/RichMarkdown.tsx'
import { Badge } from '../../components/ui/Badge.tsx'
import { Button, IconButton } from '../../components/ui/Button.tsx'
import { isAbortError } from '../../lib/errors.ts'
import { encodePathSegment, isSafePathSegment } from '../../lib/url.ts'
import { formatTimecode } from '../../ui/format.ts'

const maxCachedSources = 2

export interface ViewerTarget {
  sourceId: string | null
  sourceTitle: string
  sourceKind: string
  pageNumber: number
  totalPages: number
  bbox?: number[] | null
  cropProblemId?: string | null
  mediaStartSec?: number
  mediaEndSec?: number
}

export function EvidenceViewerPane(props: {
  embedded?: boolean
  target: ViewerTarget | null
  sources: SourceRecord[]
  onClose: () => void
  onNavigatePage: (pageNumber: number) => void
}) {
  let audioRef: HTMLMediaElement | undefined
  let videoRef: HTMLMediaElement | undefined

  const [zoom, setZoom] = createSignal(100)
  const [showMarkdownText, setShowMarkdownText] = createSignal(false)
  const [pageMeta, setPageMeta] = createSignal<PageEvidenceUnit | undefined>()
  const [loadedMetaKey, setLoadedMetaKey] = createSignal('')

  const pagesCache = new Map<string, PageEvidenceUnit[]>()
  const inFlightPages = new Map<string, Promise<PageEvidenceUnit[]>>()
  const inFlightControllers = new Map<string, AbortController>()
  let prevSourceSnapshots = new Map<string, string>()

  function abortSourcePages(sourceId: string) {
    inFlightControllers.get(sourceId)?.abort()
    inFlightControllers.delete(sourceId)
    inFlightPages.delete(sourceId)
  }

  onSettled(() => () => {
    for (const controller of inFlightControllers.values()) {
      controller.abort()
    }
    inFlightControllers.clear()
    inFlightPages.clear()
    pagesCache.clear()
  })

  function setCachedSourcePages(sourceId: string, pages: PageEvidenceUnit[]) {
    if (pagesCache.has(sourceId)) {
      pagesCache.delete(sourceId)
    }
    pagesCache.set(sourceId, pages)
    const activeId = props.target?.sourceId ?? null
    while (pagesCache.size > maxCachedSources) {
      let evictKey: string | undefined
      for (const candidateKey of pagesCache.keys()) {
        if (candidateKey !== activeId && candidateKey !== sourceId) {
          evictKey = candidateKey
          break
        }
      }
      if (evictKey === undefined) {
        evictKey = pagesCache.keys().next().value
      }
      if (evictKey === undefined) {
        break
      }
      pagesCache.delete(evictKey)
    }
  }

  function getCachedSourcePages(sourceId: string): PageEvidenceUnit[] | undefined {
    const cached = pagesCache.get(sourceId)
    if (cached !== undefined) {
      pagesCache.delete(sourceId)
      pagesCache.set(sourceId, cached)
    }
    return cached
  }

  async function loadSourcePages(sourceId: string): Promise<PageEvidenceUnit[]> {
    const cached = getCachedSourcePages(sourceId)
    if (cached !== undefined) {
      return cached
    }
    const existingFlight = inFlightPages.get(sourceId)
    if (existingFlight !== undefined) {
      return existingFlight
    }
    const controller = new AbortController()
    inFlightControllers.set(sourceId, controller)
    const flight = api
      .getSourcePages(sourceId, { signal: controller.signal })
      .then(res => {
        if (inFlightPages.get(sourceId) === flight && !controller.signal.aborted) {
          setCachedSourcePages(sourceId, res.pages)
        }
        return res.pages
      })
      .finally(() => {
        if (inFlightPages.get(sourceId) === flight) {
          inFlightPages.delete(sourceId)
          inFlightControllers.delete(sourceId)
        }
      })
    inFlightPages.set(sourceId, flight)
    return flight
  }

  const sourceRevisionById = createMemo(() => {
    const map = new Map<string, string>()
    for (const s of props.sources) {
      map.set(s.id, `${s.status}:${s.pageCount}:${s.progressMessage}`)
    }
    return map
  })

  createEffect(
    () => ({ sources: props.sources, snapshots: sourceRevisionById() }),
    ({ sources, snapshots: nextSnapshots }) => {
      for (const s of sources) {
        const sig = nextSnapshots.get(s.id)!
        const prevSig = prevSourceSnapshots.get(s.id)
        if ((prevSig !== undefined && prevSig !== sig) || s.status !== 'ready') {
          pagesCache.delete(s.id)
          abortSourcePages(s.id)
        }
      }
      for (const cachedId of [...pagesCache.keys()]) {
        if (!nextSnapshots.has(cachedId)) {
          pagesCache.delete(cachedId)
          abortSourcePages(cachedId)
        }
      }
      for (const inFlightId of [...inFlightPages.keys()]) {
        if (!nextSnapshots.has(inFlightId)) {
          abortSourcePages(inFlightId)
        }
      }
      prevSourceSnapshots = nextSnapshots
    },
  )

  const targetMetaParams = createMemo(
    () => {
      const t = props.target
      const sourceId = t?.sourceId ?? null
      const sourceRevision = sourceId !== null ? (sourceRevisionById().get(sourceId) ?? '') : ''
      const key = sourceId !== null && (t?.pageNumber ?? 0) >= 1 ? `${sourceId}:${t!.pageNumber}` : ''
      return { sourceId, pageNumber: t?.pageNumber ?? 0, sourceRevision, key }
    },
    {
      equals: (a, b) =>
        a.sourceId === b.sourceId &&
        a.pageNumber === b.pageNumber &&
        a.sourceRevision === b.sourceRevision &&
        a.key === b.key,
    },
  )

  createEffect(targetMetaParams, ({ sourceId, pageNumber, key }) => {
    if (!key || sourceId === null) {
      setPageMeta(undefined)
      return
    }
    const cached = getCachedSourcePages(sourceId)
    if (cached !== undefined) {
      setPageMeta(cached.find(p => p.pageNumber === pageNumber))
      setLoadedMetaKey(key)
      return
    }
    let cancelled = false
    setPageMeta(undefined)
    void loadSourcePages(sourceId)
      .then(pages => {
        if (!cancelled) {
          setPageMeta(pages.find(p => p.pageNumber === pageNumber))
          setLoadedMetaKey(key)
        }
      })
      .catch((error: unknown) => {
        if (!cancelled && !isAbortError(error)) {
          setLoadedMetaKey(key)
        }
      })
    return () => {
      cancelled = true
    }
  })

  const mediaSeekTarget = createMemo(
    () => {
      const t = props.target
      if (t?.sourceId === undefined || t.sourceId === null || t.mediaStartSec === undefined) {
        return null
      }
      return { sourceId: t.sourceId, sourceKind: t.sourceKind, startSec: t.mediaStartSec }
    },
    {
      equals: (a, b) =>
        a === b ||
        (a !== null &&
          b !== null &&
          a.sourceId === b.sourceId &&
          a.sourceKind === b.sourceKind &&
          a.startSec === b.startSec),
    },
  )

  createEffect(mediaSeekTarget, seek => {
    if (seek === null) {
      return
    }
    const startSec = seek.startSec
    const el = seek.sourceKind === 'video' ? videoRef : audioRef
    if (!el) {
      return
    }
    const seekToSegment = () => {
      el.pause()
      el.currentTime = startSec
    }
    if (el.readyState >= 1) {
      seekToSegment()
      return
    }
    el.addEventListener('loadedmetadata', seekToSegment, { once: true })
    return () => {
      el.removeEventListener('loadedmetadata', seekToSegment)
    }
  })

  const currentSource = createMemo(() =>
    props.target?.sourceId !== undefined && props.target.sourceId !== null
      ? props.sources.find(s => s.id === props.target?.sourceId)
      : undefined,
  )

  const isMedia = () => {
    const kind = props.target?.sourceKind ?? currentSource()?.kind
    return kind === 'audio' || kind === 'video'
  }

  const isTextNote = () =>
    pageMeta()?.kind === 'note_block' ||
    (props.target?.sourceKind === 'notes' && (pageMeta()?.imageRelPath ?? '') === '')

  const isSourcePending = () => {
    const key = targetMetaParams().key
    return props.target?.sourceKind === '' && key !== '' && loadedMetaKey() !== key
  }

  return (
    <section
      aria-label="原件参考"
      class={
        props.embedded === true
          ? 'flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface'
          : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface lg:w-[min(46%,560px)] lg:flex-none lg:border-l lg:border-separator'
      }
    >
      <div class="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-separator-subtle bg-surface px-3">
        <div class="flex min-w-0 flex-1 items-center gap-1.5">
          <Show when={props.embedded !== true}>
            <Button size="sm" variant="ghost" aria-label="返回学习区" class="lg:hidden" onClick={() => props.onClose()}>
              <IconChevronLeft />
              <span>返回</span>
            </Button>
          </Show>
          <span class="min-w-0 truncate text-xs font-medium text-heading">
            {props.target?.sourceTitle !== undefined && props.target.sourceTitle !== ''
              ? props.target.sourceTitle
              : '原件参考'}
          </span>
        </div>

        <div class="flex shrink-0 items-center gap-1">
          <Show
            when={
              props.target?.sourceId !== undefined &&
              props.target.sourceId !== null &&
              !isMedia() &&
              (props.target?.totalPages ?? 0) > 0
            }
          >
            <IconButton
              label="上一页"
              disabled={(props.target?.pageNumber ?? 1) <= 1}
              onClick={() => props.onNavigatePage((props.target?.pageNumber ?? 1) - 1)}
            >
              <IconChevronLeft />
            </IconButton>
            <span class="px-1 font-mono text-xs whitespace-nowrap text-muted tabular-nums">
              {props.target?.pageNumber} / {props.target?.totalPages}
            </span>
            <IconButton
              label="下一页"
              disabled={(props.target?.pageNumber ?? 1) >= (props.target?.totalPages ?? 1)}
              onClick={() => props.onNavigatePage((props.target?.pageNumber ?? 1) + 1)}
            >
              <IconChevronRight />
            </IconButton>
            <Show when={!isTextNote()}>
              <Button size="sm" variant="ghost" onClick={() => setZoom(z => (z >= 150 ? 100 : z + 25))}>
                {zoom()}%
              </Button>
              <Button
                size="sm"
                variant={showMarkdownText() ? 'accent-soft' : 'ghost'}
                onClick={() => setShowMarkdownText(v => !v)}
              >
                {showMarkdownText() ? '看原图' : '文本'}
              </Button>
            </Show>
          </Show>

          <Show when={props.embedded !== true}>
            <IconButton label="关闭原件参考" class="max-lg:hidden" onClick={() => props.onClose()}>
              <IconClose />
            </IconButton>
          </Show>
        </div>
      </div>

      <div class="thin-scroll flex-1 overflow-auto bg-background/60 p-4">
        <Show
          when={
            (props.target?.sourceId !== undefined && props.target.sourceId !== null) ||
            (props.target?.cropProblemId !== undefined && props.target.cropProblemId !== null)
          }
          fallback={
            <div class="py-10 text-center text-sm text-muted">点击左侧章节、问答引用或原题定位即可在此对照原页。</div>
          }
        >
          <Show when={!isMedia()}>
            <div class="flex flex-col items-center gap-3">
              <Show
                when={(showMarkdownText() || isTextNote()) && pageMeta()}
                fallback={
                  <Show
                    when={!isTextNote() && !isSourcePending()}
                    fallback={
                      <div class="py-10 text-center text-sm text-muted">
                        {isSourcePending() ? '正在加载原件内容…' : '正在加载笔记内容…'}
                      </div>
                    }
                  >
                    <div
                      class="relative inline-block max-w-full overflow-hidden rounded-lg bg-white outline outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
                      style={{ width: `${zoom()}%` }}
                    >
                      <Show
                        when={
                          props.target?.sourceId !== undefined &&
                          props.target.sourceId !== null &&
                          isSafePathSegment(props.target.sourceId)
                        }
                        fallback={
                          <Show
                            when={
                              props.target?.cropProblemId !== undefined &&
                              props.target.cropProblemId !== null &&
                              isSafePathSegment(props.target.cropProblemId)
                            }
                          >
                            <img
                              class="block h-auto max-w-full"
                              src={`/api/problems/${encodePathSegment(props.target!.cropProblemId!)}/crop`}
                              alt="题目原图"
                            />
                          </Show>
                        }
                      >
                        <img
                          class="block h-auto max-w-full"
                          src={`/api/sources/${encodePathSegment(props.target!.sourceId!)}/page/${Math.max(1, Math.trunc(props.target!.pageNumber))}`}
                          alt={`${props.target!.sourceTitle} 第 ${props.target!.pageNumber} 页`}
                        />
                        <Show when={props.target?.bbox && props.target.bbox.length === 4}>
                          <svg
                            class="pointer-events-none absolute inset-0 h-full w-full"
                            viewBox="0 0 1000 1000"
                            preserveAspectRatio="none"
                          >
                            <rect
                              class="bbox-rect"
                              x={props.target!.bbox![1]}
                              y={props.target!.bbox![0]}
                              width={Math.max(10, (props.target!.bbox![3] ?? 0) - (props.target!.bbox![1] ?? 0))}
                              height={Math.max(10, (props.target!.bbox![2] ?? 0) - (props.target!.bbox![0] ?? 0))}
                              rx="6"
                            />
                          </svg>
                        </Show>
                      </Show>
                    </div>
                  </Show>
                }
              >
                <div class="w-full max-w-2xl space-y-3 rounded-[11px] border border-separator-subtle bg-surface p-5">
                  <Show when={isTextNote() && pageMeta()?.title !== undefined && pageMeta()?.title !== ''}>
                    <h3 class="text-sm font-semibold text-heading">{pageMeta()?.title}</h3>
                  </Show>
                  <Show when={pageMeta()?.hasPuaChars || currentSource()?.puaWarning}>
                    <p class="text-xs text-muted">注：原 PDF 文字层含私有编码，以下由原图视觉解析生成。</p>
                  </Show>
                  <RichMarkdown content={pageMeta()?.markdownText ?? ''} />
                  <Show when={pageMeta()?.visualDescription}>
                    <div class="border-t border-separator-subtle pt-3 text-xs text-muted">
                      <div class="mb-1 font-semibold text-heading">图示说明</div>
                      <RichMarkdown
                        class="text-xs leading-relaxed text-muted"
                        content={pageMeta()?.visualDescription ?? ''}
                      />
                    </div>
                  </Show>
                </div>
              </Show>
            </div>
          </Show>

          <Show
            when={
              isMedia() &&
              props.target?.sourceId !== undefined &&
              props.target.sourceId !== null &&
              isSafePathSegment(props.target.sourceId)
            }
          >
            <div class="mx-auto flex max-w-2xl flex-col gap-3">
              <MediaPlayer
                kind={props.target?.sourceKind === 'video' ? 'video' : 'audio'}
                src={`/api/sources/${encodePathSegment(props.target!.sourceId!)}/media`}
                onMediaRef={(kind, el) => {
                  if (kind === 'video') {
                    videoRef = el
                  } else {
                    audioRef = el
                  }
                }}
              />

              <Show when={props.target?.mediaStartSec !== undefined}>
                <div>
                  <Badge tone="accent">
                    已定位 {formatTimecode(props.target?.mediaStartSec ?? 0)}
                    <Show when={props.target?.mediaEndSec !== undefined}>
                      {` - ${formatTimecode(props.target?.mediaEndSec ?? 0)}`}
                    </Show>
                  </Badge>
                </div>
              </Show>

              <SourceMediaTimeline
                sourceId={props.target!.sourceId!}
                sourceRevision={sourceRevisionById().get(props.target!.sourceId!) ?? ''}
                loadSourcePages={loadSourcePages}
                onSeek={sec => {
                  const el = props.target?.sourceKind === 'video' ? videoRef : audioRef
                  if (el) {
                    el.pause()
                    el.currentTime = sec
                  }
                }}
              />
            </div>
          </Show>
        </Show>
      </div>
    </section>
  )
}

function MediaPlayer(props: {
  kind: 'audio' | 'video'
  src: string
  onMediaRef: (kind: 'audio' | 'video', el: HTMLMediaElement | undefined) => void
}) {
  let mediaEl: HTMLMediaElement | undefined

  onSettled(() => () => {
    if (mediaEl) {
      mediaEl.pause()
      mediaEl.removeAttribute('src')
      mediaEl.load()
      mediaEl = undefined
    }
    props.onMediaRef(props.kind, undefined)
  })

  return (
    <Show
      when={props.kind === 'video'}
      fallback={
        <audio
          ref={el => {
            mediaEl = el
            props.onMediaRef('audio', el)
          }}
          controls
          class="w-full rounded-lg"
          src={props.src}
        />
      }
    >
      <video
        ref={el => {
          mediaEl = el
          props.onMediaRef('video', el)
        }}
        controls
        class="max-h-85 w-full rounded-lg"
        src={props.src}
      />
    </Show>
  )
}

function SourceMediaTimeline(props: {
  sourceId: string
  sourceRevision: string
  loadSourcePages: (sourceId: string) => Promise<PageEvidenceUnit[]>
  onSeek: (sec: number) => void
}) {
  const [segments, setSegments] = createSignal<PageEvidenceUnit[]>([])

  const timelineTarget = createMemo(() => ({ sourceId: props.sourceId, sourceRevision: props.sourceRevision }), {
    equals: (a, b) => a.sourceId === b.sourceId && a.sourceRevision === b.sourceRevision,
  })

  createEffect(timelineTarget, ({ sourceId }) => {
    let cancelled = false
    setSegments([])
    void props
      .loadSourcePages(sourceId)
      .then(pages => {
        if (!cancelled) {
          setSegments(pages)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  })

  return (
    <div class="flex flex-col gap-2">
      <div class="text-xs font-medium text-muted">时间轴分段</div>
      <For each={segments()}>
        {seg => (
          <div class="space-y-1.5 rounded-[11px] border border-separator-subtle bg-surface p-3.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-sm font-medium text-heading">{seg.title}</span>
              <Button size="sm" variant="secondary" onClick={() => props.onSeek(seg.timeStartSec ?? 0)}>
                定位 {formatTimecode(seg.timeStartSec ?? 0)}
              </Button>
            </div>
            <div class="text-xs text-muted">
              <RichMarkdown content={seg.markdownText} />
            </div>
          </div>
        )}
      </For>
    </div>
  )
}
