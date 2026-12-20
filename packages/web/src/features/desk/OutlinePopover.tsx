import type { CourseTreeNode, MediaSegment, SourceRecord } from '../../api/client.ts'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconLocate,
  IconPlus,
  IconSearch,
  IconTrash,
} from '../../components/Icons.tsx'
import { Badge } from '../../components/ui/Badge.tsx'
import { Button, IconButton } from '../../components/ui/Button.tsx'
import { ProgressRing } from '../../components/ui/ProgressRing.tsx'
import { cn } from '../../lib/cn.ts'
import { formatTimecode } from '../../ui/format.ts'

const kindLabels = new Map<string, string>([
  ['textbook', '教材'],
  ['slides', '课件'],
  ['notes', '笔记'],
  ['homework', '作业'],
  ['exam', '试卷'],
  ['answer_key', '答案'],
  ['audio', '录音'],
  ['video', '视频'],
])

function NodeBranch(props: {
  node: CourseTreeNode
  childrenMap: Map<string | null, CourseTreeNode[]>
  selectedNodeId: string | null
  depth: number
  onSelect: (node: CourseTreeNode) => void
  onInspectPage: (node: CourseTreeNode) => void
}) {
  const [expanded, setExpanded] = createSignal(true)
  const children = () => props.childrenMap.get(props.node.id) ?? []
  const hasChildren = () => children().length > 0
  const selected = () => props.selectedNodeId === props.node.id

  return (
    <div class="flex flex-col">
      <div
        class={cn(
          'group relative flex items-center gap-1 rounded-[7px] py-1 pr-1.5 text-xs transition-colors duration-[var(--duration-fast)]',
          selected()
            ? 'bg-chosen font-medium text-heading before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-accent'
            : 'text-muted hover:bg-hover hover:text-heading',
        )}
        style={{ 'padding-left': `${props.depth * 14 + 6}px` }}
      >
        <Show when={hasChildren()} fallback={<span class="w-4 shrink-0" />}>
          <button
            type="button"
            aria-label={expanded() ? '折叠章节' : '展开章节'}
            onClick={e => {
              e.stopPropagation()
              setExpanded(v => !v)
            }}
            class="flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-heading"
          >
            <Show when={expanded()} fallback={<IconChevronRight class="size-3" />}>
              <IconChevronDown class="size-3" />
            </Show>
          </button>
        </Show>

        <button
          type="button"
          onClick={() => props.onSelect(props.node)}
          class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-start outline-none"
        >
          <span class="min-w-0 flex-1 truncate">{props.node.title}</span>
          <Show when={props.node.activeWeaknessCount > 0}>
            <span
              class="size-1.5 shrink-0 rounded-full bg-warning"
              title={`${props.node.activeWeaknessCount} 个薄弱点`}
            />
          </Show>
          <Show when={props.node.accuracyScore > 0 && props.node.activeWeaknessCount === 0}>
            <span class="shrink-0 font-mono text-[10.5px] text-success tabular-nums">
              {Math.round(props.node.accuracyScore * 100)}%
            </span>
          </Show>
        </button>

        <Show when={props.node.pageStart !== null || props.node.timeStartSec !== null}>
          <IconButton
            label="对照原件"
            class="opacity-0 transition-opacity duration-[var(--duration-fast)] group-focus-within:opacity-100 group-hover:opacity-100"
            onClick={e => {
              e.stopPropagation()
              props.onInspectPage(props.node)
            }}
          >
            <IconLocate class="size-3.5" />
          </IconButton>
        </Show>
      </div>

      <Show when={expanded() && hasChildren()}>
        <div class="flex flex-col gap-0.5">
          <For each={children()} keyed={node => node.id}>
            {child => (
              <NodeBranch
                node={child()}
                childrenMap={props.childrenMap}
                selectedNodeId={props.selectedNodeId}
                depth={props.depth + 1}
                onSelect={props.onSelect}
                onInspectPage={props.onInspectPage}
              />
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}

function MediaSegmentsSection(props: {
  mediaSegments: MediaSegment[]
  onSelectMediaSegment: (seg: MediaSegment) => void
  onClose: () => void
}) {
  const [hasOpened, setHasOpened] = createSignal(false)
  return (
    <details
      class="mt-2.5 border-t border-separator-subtle pt-2"
      onToggle={e => {
        if (e.currentTarget.open) {
          setHasOpened(true)
        }
      }}
    >
      <summary class="quiet-summary">课堂录音 ({props.mediaSegments.length})</summary>
      <Show when={hasOpened()}>
        <div class="flex flex-col gap-0.5 pt-1">
          <For each={props.mediaSegments} keyed={seg => seg.id}>
            {seg => (
              <button
                type="button"
                onClick={() => {
                  props.onSelectMediaSegment(seg())
                  props.onClose()
                }}
                class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-start text-xs text-muted hover:bg-hover hover:text-heading"
              >
                <span class="min-w-0 flex-1 truncate">{seg().title}</span>
                <span class="shrink-0 font-mono text-[11px] tabular-nums">{formatTimecode(seg().timeStartSec)}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </details>
  )
}

function SourcesSection(props: {
  sources: SourceRecord[]
  defaultOpen: boolean
  onSelectSource: (source: SourceRecord) => void
  onReprocessSource: (sourceId: string) => void
  onDeleteSource: (sourceId: string) => void
  onClose: () => void
}) {
  const [hasOpened, setHasOpened] = createSignal(false)
  return (
    <details
      class="mt-2.5 border-t border-separator-subtle pt-2"
      open={props.defaultOpen}
      onToggle={e => {
        if (e.currentTarget.open) {
          setHasOpened(true)
        }
      }}
    >
      <summary class="quiet-summary">资料库 ({props.sources.length})</summary>
      <Show when={hasOpened() || props.defaultOpen}>
        <div class="flex flex-col gap-0.5 pt-1">
          <For each={props.sources} keyed={src => src.id}>
            {src => (
              <div class="group flex items-center justify-between gap-1 rounded-[7px] px-2 py-1 hover:bg-hover">
                <button
                  type="button"
                  onClick={() => {
                    props.onSelectSource(src())
                    props.onClose()
                  }}
                  class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-start text-xs"
                >
                  <Badge tone="neutral">{kindLabels.get(src().kind) ?? src().kind}</Badge>
                  <span class="min-w-0 flex-1 truncate text-muted group-hover:text-heading">{src().title}</span>
                </button>

                <Show when={src().status === 'processing' || src().status === 'pending'}>
                  <Badge tone="accent">解析中</Badge>
                </Show>
                <Show when={src().status === 'failed'}>
                  <button
                    type="button"
                    onClick={() => props.onReprocessSource(src().id)}
                    class="cursor-pointer rounded bg-danger-soft px-1.5 py-0.5 text-[11px] text-danger-soft-foreground"
                  >
                    重试
                  </button>
                </Show>
                <IconButton
                  label={`删除 ${src().title}`}
                  class="opacity-0 group-hover:opacity-100"
                  onClick={() => props.onDeleteSource(src().id)}
                >
                  <IconTrash class="size-3.5" />
                </IconButton>
              </div>
            )}
          </For>
        </div>
      </Show>
    </details>
  )
}

export function OutlinePopover(props: {
  deskActive: boolean
  open: boolean
  courseName: string
  nodes: CourseTreeNode[]
  sources: SourceRecord[]
  mediaSegments: MediaSegment[]
  selectedNodeId: string | null
  onClose: () => void
  onSelectNode: (node: CourseTreeNode) => void
  onInspectNodeSource: (node: CourseTreeNode) => void
  onSelectSource: (source: SourceRecord) => void
  onSelectMediaSegment: (seg: MediaSegment) => void
  onReprocessSource: (sourceId: string) => void
  onDeleteSource: (sourceId: string) => void
  onRequestImportInField: () => void
}) {
  let panelRef: HTMLDivElement | undefined
  const [filter, setFilter] = createSignal('')
  const activeOpen = createMemo(() => props.deskActive && props.open)

  createEffect(
    () => props.open,
    isOpen => {
      if (!isOpen) {
        panelRef = undefined
      }
    },
  )

  createEffect(activeOpen, isOpen => {
    if (!isOpen) {
      return
    }
    const onPointerDown = (event: MouseEvent) => {
      if (panelRef && !panelRef.contains(event.target as Node)) {
        props.onClose()
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        props.onClose()
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  })

  const outlineCourseName = createMemo(() => props.courseName)

  createEffect(outlineCourseName, () => {
    setFilter('')
  })

  const normalizedFilter = createMemo(() => filter().trim().toLowerCase())

  const indexedNodes = createMemo(() => {
    if (!activeOpen()) {
      return []
    }
    return props.nodes.map(node => ({ node, titleLower: node.title.toLowerCase() }))
  })

  const childrenMap = createMemo(() => {
    const map = new Map<string | null, CourseTreeNode[]>()
    if (!activeOpen()) {
      return map
    }
    const q = normalizedFilter()
    const visible: CourseTreeNode[] = []
    const visibleSet = new Set<string>()
    for (const entry of indexedNodes()) {
      if (!q || entry.titleLower.includes(q)) {
        visible.push(entry.node)
        visibleSet.add(entry.node.id)
      }
    }
    for (const node of visible) {
      const parentKey = node.parentId !== null && visibleSet.has(node.parentId) ? node.parentId : null
      let list = map.get(parentKey)
      if (!list) {
        list = []
        map.set(parentKey, list)
      }
      list.push(node)
    }
    return map
  })

  const rootNodes = () => childrenMap().get(null) ?? []
  const processingCount = createMemo(() => {
    if (!activeOpen()) {
      return 0
    }
    let count = 0
    for (const src of props.sources) {
      if (src.status === 'processing' || src.status === 'pending') {
        count += 1
      }
    }
    return count
  })

  return (
    <Show when={props.open}>
      <div
        ref={panelRef}
        role="dialog"
        aria-label="课程章节与资料目录"
        class="ribbon-item fixed top-11 left-3 z-40 flex max-h-[min(74dvh,560px)] w-[min(340px,calc(100vw-24px))] flex-col overflow-hidden rounded-[12px] border border-separator bg-surface text-foreground shadow-sm dark:shadow-none"
      >
        <div class="flex shrink-0 items-center justify-between gap-2 border-b border-separator-subtle px-3 py-2.5">
          <div class="min-w-0 flex-1">
            <div class="truncate text-xs font-semibold text-heading">{props.courseName || '课程目录'}</div>
            <div class="text-[11px] text-muted tabular-nums">
              {props.nodes.length} 章节 · {props.sources.length} 资料
            </div>
          </div>
          <IconButton label="收起目录" onClick={() => props.onClose()}>
            <IconClose class="size-3.5" />
          </IconButton>
        </div>

        <div class="shrink-0 border-b border-separator-subtle px-2.5 py-2">
          <div class="flex h-8 items-center gap-1.5 rounded-lg border border-separator-subtle bg-inset px-2.5 focus-within:border-accent">
            <IconSearch class="size-3.5 shrink-0 text-muted" />
            <input
              type="search"
              autofocus
              value={filter()}
              onInput={e => setFilter(e.currentTarget.value)}
              placeholder="筛选章节目录…"
              class="min-w-0 flex-1 bg-transparent text-xs text-heading placeholder:text-muted outline-none [&::-webkit-search-cancel-button]:hidden"
            />
          </div>
        </div>

        <div class="thin-scroll min-h-0 flex-1 overflow-y-auto p-2">
          <Show
            when={props.nodes.length > 0}
            fallback={
              <div class="px-2 py-6 text-center text-xs text-muted">尚未构建课程知识树，可先导入教材或课件</div>
            }
          >
            <div class="flex flex-col gap-0.5">
              <For each={rootNodes()} keyed={node => node.id}>
                {node => (
                  <NodeBranch
                    node={node()}
                    childrenMap={childrenMap()}
                    selectedNodeId={props.selectedNodeId}
                    depth={0}
                    onSelect={n => {
                      props.onSelectNode(n)
                      props.onClose()
                    }}
                    onInspectPage={n => {
                      props.onInspectNodeSource(n)
                      props.onClose()
                    }}
                  />
                )}
              </For>
            </div>
          </Show>

          <Show when={props.mediaSegments.length > 0}>
            <MediaSegmentsSection
              mediaSegments={props.mediaSegments}
              onSelectMediaSegment={props.onSelectMediaSegment}
              onClose={props.onClose}
            />
          </Show>

          <Show when={props.sources.length > 0}>
            <SourcesSection
              sources={props.sources}
              defaultOpen={props.nodes.length === 0}
              onSelectSource={props.onSelectSource}
              onReprocessSource={props.onReprocessSource}
              onDeleteSource={props.onDeleteSource}
              onClose={props.onClose}
            />
          </Show>
        </div>

        <div class="flex shrink-0 items-center justify-between gap-2 border-t border-separator-subtle bg-elevated px-3 py-2">
          <Show when={processingCount() > 0} fallback={<span class="text-[11px] text-muted">资料随点并排对照</span>}>
            <div class="flex items-center gap-1.5 text-xs text-accent-soft-foreground">
              <ProgressRing progress={0.4} size={14} strokeWidth={2} label="后台解析中" />
              <span>解析中 ({processingCount()})</span>
            </div>
          </Show>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              props.onClose()
              props.onRequestImportInField()
            }}
          >
            <IconPlus class="size-3.5" />
            <span>导入资料</span>
          </Button>
        </div>
      </div>
    </Show>
  )
}
