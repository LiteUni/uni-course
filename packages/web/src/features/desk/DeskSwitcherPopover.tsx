import type { CourseSummary, SourceRecord, StudyNoteSummary, StudyPlan } from '../../api/client.ts'
import type { CourseTab } from '../../router/routes.ts'
import type { DeskSheet, DeskSummaryItem } from './deskTypes.ts'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { IconSearch, IconSplit } from '../../components/Icons.tsx'
import { Keycap } from '../../components/ui/Keycap.tsx'
import { sheetKindTitle } from './deskTypes.ts'

interface SwitcherCandidate {
  key: string
  section: string
  title: string
  subtitle: string
  searchLower: string
  isFront?: boolean
  openInFront: () => void
  openBeside?: () => void
}

const workspaceSpecs: ReadonlyArray<{ tab: CourseTab; title: string; desc: string }> = [
  { tab: 'notes', title: '康奈尔讲义', desc: '分栏笔记 · 遮挡自测 · 页边标尺' },
  { tab: 'plan', title: '预习与复习路线', desc: '步骤清单 · 原件必读页 · 手绘完成勾选' },
  { tab: 'qa', title: '资料问答', desc: '严格引用页码/时间戳的课程讨论' },
  { tab: 'practice', title: '刷题与薄弱点', desc: '专项巩固 · 拍照作答 · 错因归类' },
]

export function DeskSwitcherPopover(props: {
  deskActive: boolean
  open: boolean
  desks?: ReadonlyArray<DeskSummaryItem> | undefined
  sheets: ReadonlyArray<DeskSheet>
  frontSheetId: string
  notes: ReadonlyArray<StudyNoteSummary>
  plans: ReadonlyArray<StudyPlan>
  sources: ReadonlyArray<SourceRecord>
  courses: ReadonlyArray<CourseSummary>
  courseId: string
  onClose: () => void
  onSelectDesk?: ((deskId: string) => void) | undefined
  onFocusColumn: (sheetId: string) => void
  onSwitchCourse: (courseId: string) => void
  onReplaceFrontWithTab: (tab: CourseTab, extra?: { noteId?: string; planId?: string }) => void
  onOpenBesideTab: (tab: CourseTab, extra?: { noteId?: string; planId?: string }) => void
  onOpenSourceBeside: (source: SourceRecord) => void
}) {
  let inputRef: HTMLInputElement | undefined
  const [query, setQuery] = createSignal('')
  const [selectedIndex, setSelectedIndex] = createSignal(0)
  const activeOpen = createMemo(() => props.deskActive && props.open)

  const makeCandidate = (item: Omit<SwitcherCandidate, 'searchLower'>): SwitcherCandidate => ({
    ...item,
    searchLower: `${item.section}\n${item.title}\n${item.subtitle}`.toLowerCase(),
  })

  const noteTitleById = createMemo(() => {
    const map = new Map<string, string>()
    if (!activeOpen()) {
      return map
    }
    for (const n of props.notes) {
      map.set(n.id, n.title)
    }
    return map
  })

  const planTitleById = createMemo(() => {
    const map = new Map<string, string>()
    if (!activeOpen()) {
      return map
    }
    for (const p of props.plans) {
      map.set(p.id, p.title)
    }
    return map
  })

  const deskCandidates = createMemo<SwitcherCandidate[]>(() => {
    if (!activeOpen() || (props.desks?.length ?? 0) <= 1) {
      return []
    }
    return props.desks!.map(d =>
      makeCandidate({
        key: `desk-${d.id}`,
        section: '已开书桌',
        title: `书桌 ${d.index} · ${d.courseName}`,
        subtitle: `${d.tabLabel} · ${d.sheetCount} 栏`,
        isFront: d.active,
        openInFront: () => props.onSelectDesk?.(d.id),
      }),
    )
  })

  const sheetCandidates = createMemo<SwitcherCandidate[]>(() => {
    if (!activeOpen()) {
      return []
    }
    const notesMap = noteTitleById()
    const plansMap = planTitleById()
    return props.sheets.map((sheet, idx) =>
      makeCandidate({
        key: `open-${sheet.id}`,
        section: '桌上已开',
        title: `${idx + 1}. ${sheetKindTitle(sheet.kind)}`,
        subtitle:
          sheet.kind === 'notes' && sheet.noteId !== undefined
            ? (notesMap.get(sheet.noteId) ?? '讲义纸面')
            : sheet.kind === 'plan' && sheet.planId !== undefined
              ? (plansMap.get(sheet.planId) ?? '学习路线')
              : sheet.kind === 'evidence'
                ? '原件对照窗口'
                : '当前分栏',
        isFront: sheet.id === props.frontSheetId,
        openInFront: () => props.onFocusColumn(sheet.id),
      }),
    )
  })

  const workspaceCandidates = createMemo<SwitcherCandidate[]>(() => {
    if (!activeOpen()) {
      return []
    }
    return workspaceSpecs.map(ws =>
      makeCandidate({
        key: `ws-${ws.tab}`,
        section: '学习工作区',
        title: ws.title,
        subtitle: ws.desc,
        openInFront: () => props.onReplaceFrontWithTab(ws.tab),
        openBeside: () => props.onOpenBesideTab(ws.tab),
      }),
    )
  })

  const courseCandidates = createMemo<SwitcherCandidate[]>(() => {
    if (!activeOpen() || props.courses.length <= 1) {
      return []
    }
    const out: SwitcherCandidate[] = []
    for (const course of props.courses) {
      if (course.id === props.courseId) {
        continue
      }
      out.push(
        makeCandidate({
          key: `course-${course.id}`,
          section: '切换课程',
          title: course.name,
          subtitle: `${course.noteCount ?? 0} 讲义 · ${course.nodeCount} 节 · ${course.sourceCount} 资料`,
          openInFront: () => props.onSwitchCourse(course.id),
        }),
      )
    }
    return out
  })

  const noteCandidates = createMemo<SwitcherCandidate[]>(() => {
    if (!activeOpen()) {
      return []
    }
    return props.notes.slice(0, 6).map(note =>
      makeCandidate({
        key: `note-${note.id}`,
        section: '讲义条目',
        title: note.title,
        subtitle: `${note.mode === 'preview' ? '预习' : '复习'} · ${note.moduleCount} 模块`,
        openInFront: () => props.onReplaceFrontWithTab('notes', { noteId: note.id }),
        openBeside: () => props.onOpenBesideTab('notes', { noteId: note.id }),
      }),
    )
  })

  const planCandidates = createMemo<SwitcherCandidate[]>(() => {
    if (!activeOpen()) {
      return []
    }
    return props.plans.slice(0, 4).map(plan => {
      let done = 0
      for (const s of plan.steps) {
        if (s.completed) {
          done += 1
        }
      }
      return makeCandidate({
        key: `plan-${plan.id}`,
        section: '学习路线',
        title: plan.title,
        subtitle: `${done}/${plan.steps.length} 步完成`,
        openInFront: () => props.onReplaceFrontWithTab('plan', { planId: plan.id }),
        openBeside: () => props.onOpenBesideTab('plan', { planId: plan.id }),
      })
    })
  })

  const sourceCandidates = createMemo<SwitcherCandidate[]>(() => {
    if (!activeOpen()) {
      return []
    }
    return props.sources.slice(0, 6).map(src =>
      makeCandidate({
        key: `src-${src.id}`,
        section: '原件资料（点击并排对照）',
        title: src.title,
        subtitle: src.originalFilename,
        openInFront: () => props.onOpenSourceBeside(src),
        openBeside: () => props.onOpenSourceBeside(src),
      }),
    )
  })

  const allCandidates = createMemo<SwitcherCandidate[]>(() => {
    if (!activeOpen()) {
      return []
    }
    return [
      ...deskCandidates(),
      ...sheetCandidates(),
      ...workspaceCandidates(),
      ...courseCandidates(),
      ...noteCandidates(),
      ...planCandidates(),
      ...sourceCandidates(),
    ]
  })

  const candidates = createMemo<SwitcherCandidate[]>(() => {
    const q = query().trim().toLowerCase()
    const items = allCandidates()
    return q === '' ? items : items.filter(it => it.searchLower.includes(q))
  })

  createEffect(
    () => props.open,
    isOpen => {
      if (!isOpen) {
        inputRef = undefined
        setQuery('')
        setSelectedIndex(0)
        return
      }
      queueMicrotask(() => {
        if (inputRef?.isConnected === true) {
          inputRef.focus()
        }
      })
    },
  )

  createEffect(
    () => candidates().length,
    len => {
      if (untrack(selectedIndex) >= len) {
        setSelectedIndex(Math.max(0, len - 1))
      }
    },
  )

  createEffect(activeOpen, isOpen => {
    if (!isOpen) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        props.onClose()
        return
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        const len = candidates().length
        if (len > 0) {
          setSelectedIndex(prev => (prev + 1) % len)
        }
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        const len = candidates().length
        if (len > 0) {
          setSelectedIndex(prev => (prev - 1 + len) % len)
        }
        return
      }
      if (event.key === 'Enter') {
        const picked = candidates()[selectedIndex()]
        if (!picked) {
          return
        }
        event.preventDefault()
        if ((event.metaKey || event.ctrlKey) && picked.openBeside) {
          picked.openBeside()
        } else {
          picked.openInFront()
        }
        props.onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  })

  return (
    <Show when={props.open}>
      <div
        role="dialog"
        aria-label="书桌栏位快速切换器"
        class="desk-switcher-panel pointer-events-auto flex max-h-[min(68dvh,520px)] w-[min(430px,calc(100vw-24px))] flex-col overflow-hidden rounded-[14px] border border-separator bg-surface shadow-sm dark:shadow-none"
      >
        <div class="flex h-10 shrink-0 items-center gap-2 border-b border-separator-subtle px-3">
          <IconSearch class="size-4 shrink-0 text-muted" />
          <input
            ref={inputRef}
            type="search"
            value={query()}
            onInput={e => {
              setQuery(e.currentTarget.value)
              setSelectedIndex(0)
            }}
            placeholder="跳转到讲义、路线、资料，或 ⌘↩ 并排打开…"
            class="min-w-0 flex-1 bg-transparent text-[13px] text-heading outline-none placeholder:text-muted [&::-webkit-search-cancel-button]:hidden"
          />
          <Keycap keys="⌘↩ 并排" class="hidden sm:inline-flex" />
        </div>

        <div class="thin-scroll min-h-0 flex-1 overflow-y-auto p-1.5">
          <Show
            when={candidates().length > 0}
            fallback={<div class="py-8 text-center text-xs text-muted">没有匹配项</div>}
          >
            <For each={candidates()} keyed={cand => cand.key}>
              {(cand, idx) => {
                const selected = createMemo(() => selectedIndex() === idx())
                const showSection = createMemo(() => idx() === 0 || candidates()[idx() - 1]?.section !== cand().section)
                return (
                  <>
                    <Show when={showSection()}>
                      <div class="px-2 pt-2 pb-1 text-[11px] font-semibold text-muted">{cand().section}</div>
                    </Show>
                    <div
                      onPointerEnter={() => setSelectedIndex(idx())}
                      class={[
                        'group flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 transition-colors duration-[var(--duration-fast)]',
                        selected() ? 'bg-chosen text-heading' : 'text-foreground hover:bg-hover',
                      ]}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          cand().openInFront()
                          props.onClose()
                        }}
                        class="min-w-0 flex-1 cursor-pointer text-start outline-none"
                      >
                        <div class="flex items-center gap-2">
                          <span class="truncate text-[13px] font-medium text-heading">{cand().title}</span>
                          <Show when={cand().isFront}>
                            <span class="size-1.5 shrink-0 rounded-full bg-accent" />
                          </Show>
                        </div>
                        <div class="truncate text-[11px] text-muted">{cand().subtitle}</div>
                      </button>

                      <Show when={cand().openBeside}>
                        {openBesideFn => (
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation()
                              openBesideFn()()
                              props.onClose()
                            }}
                            title="并排在右侧新开一栏"
                            class="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[6px] border border-separator bg-inset px-2 py-0.5 text-[11px] font-medium text-heading hover:bg-inset-hover"
                          >
                            <IconSplit class="size-3" />
                            <span>并排</span>
                          </button>
                        )}
                      </Show>
                    </div>
                  </>
                )
              }}
            </For>
          </Show>
        </div>
      </div>
    </Show>
  )
}
