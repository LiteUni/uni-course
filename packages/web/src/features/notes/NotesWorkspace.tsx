import type { CourseTreeNode, StudyNoteDetail, StudyNoteSummary } from '../../api/client.ts'
import type { CitationTarget } from '../../components/RichMarkdown.tsx'
import { createEffect, createMemo, createSignal, createStore, For, onSettled, Show, untrack } from 'solid-js'
import { api } from '../../api/client.ts'
import { IconDownload, IconEye, IconPlus, IconTrash } from '../../components/Icons.tsx'
import { ActionDock, ActionDockDivider } from '../../components/ui/ActionDock.tsx'
import { Badge, NoticeBanner } from '../../components/ui/Badge.tsx'
import { Button, IconButton } from '../../components/ui/Button.tsx'
import { EmptyState } from '../../components/ui/EmptyState.tsx'
import { Select } from '../../components/ui/Field.tsx'
import { InkStar } from '../../components/ui/InkMarks.tsx'
import { PageRail } from '../../components/ui/PageRail.tsx'
import { sanitizeDownloadName, triggerBlobDownload, triggerTextDownload } from '../../lib/download.ts'
import { errorMessage, isAbortError } from '../../lib/errors.ts'
import { noteFontChangedEvent, readStoredHandFont, writeStoredHandFont } from '../../ui/theme.ts'
import { useCourseDataCoordinator } from '../desk/courseDataCoordinator.ts'
import { CornellModuleCard } from './CornellModuleCard.tsx'
import { NoteAnnotationLegend } from './NoteAnnotationLegend.tsx'
import { NoteComposerPanel } from './NoteComposerPanel.tsx'

export function NotesWorkspace(props: {
  active: boolean
  courseId: string
  nodes: CourseTreeNode[]
  selectedNodeId: string | null
  activeNoteId?: string | undefined
  moduleHash?: string | undefined
  avoidBottomLeftCorner?: boolean
  onSelectNoteId: (noteId: string | undefined, replace?: boolean) => void
  onSelectModuleHash: (moduleId: string) => void
  onOpenCitation: (target: CitationTarget) => void
  onAskAboutModule: (draftQuestion: string) => void
  onNotesChanged: () => void
}) {
  let scrollContainerRef: HTMLDivElement | undefined
  const [notes, setNotes] = createSignal<StudyNoteSummary[]>([])
  const [notesCourseId, setNotesCourseId] = createSignal('')
  const [activeNote, setActiveNote] = createSignal<StudyNoteDetail | null>(null)
  const [loadingList, setLoadingList] = createSignal(false)
  const [loadingDetail, setLoadingDetail] = createSignal(false)
  const [composerOpen, setComposerOpen] = createSignal(false)
  const [mode, setMode] = createSignal<'preview' | 'review'>('preview')
  const [scopeNodeIds, setScopeNodeIds] = createSignal<string[]>([])
  const [focusNote, setFocusNote] = createSignal('')
  const [generating, setGenerating] = createSignal(false)
  const [errorMsg, setErrorMsg] = createSignal('')

  const [concealed, setConcealed] = createSignal(false)
  const [revealedRows, setRevealedRows] = createStore<Record<string, boolean>>({})
  const [revealedAnswers, setRevealedAnswers] = createStore<Record<string, boolean>>({})
  const [handwritingFont, setHandwritingFont] = createSignal(readStoredHandFont())
  const [showLegend, setShowLegend] = createSignal(false)
  const [confirmDelete, setConfirmDelete] = createSignal(false)
  const [deleting, setDeleting] = createSignal(false)
  const [exportingPdf, setExportingPdf] = createSignal(false)
  const [exportingTypst, setExportingTypst] = createSignal(false)
  const [dockCollapsed, setDockCollapsed] = createSignal(false)
  const coordinator = useCourseDataCoordinator()
  let listAbort: AbortController | null = null
  let workspaceEpoch = 0
  let deletingInFlight = false
  let generatingInFlight = false

  function clearBooleanRecord(setMap: typeof setRevealedRows) {
    setMap(draft => {
      for (const key of Object.keys(draft)) {
        delete draft[key]
      }
    })
  }

  onSettled(() => {
    const onFontEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ hand?: boolean }>).detail
      if (typeof detail?.hand === 'boolean') {
        setHandwritingFont(detail.hand)
      } else {
        setHandwritingFont(readStoredHandFont())
      }
    }
    window.addEventListener(noteFontChangedEvent, onFontEvent)
    return () => {
      workspaceEpoch += 1
      listAbort?.abort()
      listAbort = null
      window.removeEventListener(noteFontChangedEvent, onFontEvent)
    }
  })

  function pickFallbackNoteId(list: StudyNoteSummary[], selectedNodeId: string | null): string | undefined {
    const first = list[0]
    if (!first) {
      return undefined
    }
    const nodeMatch =
      selectedNodeId !== null
        ? list.find(n => n.nodeId === selectedNodeId || n.scopeNodeIds.includes(selectedNodeId))
        : undefined
    return (nodeMatch ?? first).id
  }

  async function refreshList(courseId: string, force = false) {
    listAbort?.abort()
    const controller = new AbortController()
    listAbort = controller
    const epoch = workspaceEpoch
    setLoadingList(true)
    try {
      const nextNotes =
        coordinator !== null
          ? await coordinator.loadNotes(courseId, { signal: controller.signal, force })
          : (await api.listNotes(courseId, { signal: controller.signal })).notes
      if (controller.signal.aborted || epoch !== workspaceEpoch || courseId !== props.courseId) {
        return
      }
      setNotes(nextNotes)
      setNotesCourseId(courseId)
      setComposerOpen(nextNotes.length === 0)
      if (props.active && (props.activeNoteId === undefined || props.activeNoteId === '')) {
        const fallbackId = pickFallbackNoteId(nextNotes, props.selectedNodeId)
        if (fallbackId !== undefined) {
          props.onSelectNoteId(fallbackId, true)
        }
      }
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return
      }
      if (epoch === workspaceEpoch && courseId === props.courseId) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (listAbort === controller) {
        listAbort = null
      }
      if (!controller.signal.aborted && epoch === workspaceEpoch && courseId === props.courseId) {
        setLoadingList(false)
      }
    }
  }

  const workspaceCourseId = createMemo(() => props.courseId)

  createEffect(workspaceCourseId, cid => {
    workspaceEpoch += 1
    listAbort?.abort()
    listAbort = null
    generatingInFlight = false
    deletingInFlight = false
    setGenerating(false)
    setDeleting(false)
    setLoadingList(false)
    setLoadingDetail(false)
    setNotesCourseId('')
    setNotes([])
    setActiveNote(null)
    setScopeNodeIds([])
    setFocusNote('')
    setErrorMsg('')
    setConcealed(false)
    setConfirmDelete(false)
    clearBooleanRecord(setRevealedRows)
    clearBooleanRecord(setRevealedAnswers)
    if (cid) {
      void refreshList(cid)
    }
  })

  createEffect(
    () => ({
      list: notes(),
      active: props.active,
      listCid: notesCourseId(),
      cid: props.courseId,
      activeNoteId: props.activeNoteId,
      selectedNodeId: props.selectedNodeId,
    }),
    ({ list, active, listCid, cid, activeNoteId, selectedNodeId }) => {
      if (!active || listCid !== cid || list.length === 0 || (activeNoteId !== undefined && activeNoteId !== '')) {
        return
      }
      const fallbackId = pickFallbackNoteId(list, selectedNodeId)
      if (fallbackId === undefined) {
        return
      }
      let cancelled = false
      queueMicrotask(() => {
        if (
          !cancelled &&
          props.active &&
          props.courseId === cid &&
          (props.activeNoteId === undefined || props.activeNoteId === '')
        ) {
          props.onSelectNoteId(fallbackId, true)
        }
      })
      return () => {
        cancelled = true
      }
    },
  )

  const selectedNode = createMemo(() => props.selectedNodeId)

  createEffect(selectedNode, nodeId => {
    if (nodeId === null) {
      return
    }
    setScopeNodeIds([nodeId])
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled || !props.active) {
        return
      }
      const current = activeNote()
      if (current) {
        const targetModule = current.modules.find(m => m.nodeId === nodeId)
        if (targetModule) {
          props.onSelectModuleHash(targetModule.id)
          return
        }
      }
      const matchingNote = notes().find(n => n.nodeId === nodeId || n.scopeNodeIds.includes(nodeId))
      if (matchingNote && matchingNote.id !== props.activeNoteId) {
        props.onSelectNoteId(matchingNote.id, false)
      }
    })
    return () => {
      cancelled = true
    }
  })

  const noteTarget = createMemo(() => ({ noteId: props.activeNoteId, expectedCourseId: props.courseId }), {
    equals: (a, b) => a.noteId === b.noteId && a.expectedCourseId === b.expectedCourseId,
  })

  createEffect(noteTarget, ({ noteId, expectedCourseId }) => {
    setLoadingDetail(false)
    if (noteId === undefined || noteId === '' || expectedCourseId === '') {
      setActiveNote(null)
      return
    }
    const existing = untrack(activeNote)
    if (existing !== null && existing.id === noteId && existing.courseId === expectedCourseId) {
      setErrorMsg('')
      return
    }
    setActiveNote(null)
    const epoch = workspaceEpoch
    const controller = new AbortController()
    setLoadingDetail(true)
    setErrorMsg('')
    setConfirmDelete(false)
    clearBooleanRecord(setRevealedRows)
    clearBooleanRecord(setRevealedAnswers)
    void api
      .getNote(noteId, { signal: controller.signal })
      .then(res => {
        if (
          controller.signal.aborted ||
          epoch !== workspaceEpoch ||
          expectedCourseId !== props.courseId ||
          props.activeNoteId !== noteId
        ) {
          return
        }
        if (res.note.courseId !== expectedCourseId) {
          setActiveNote(null)
          setLoadingDetail(false)
          props.onSelectNoteId(undefined, true)
          return
        }
        setActiveNote(res.note)
        setLoadingDetail(false)
      })
      .catch(error => {
        if (controller.signal.aborted || isAbortError(error)) {
          return
        }
        if (epoch === workspaceEpoch && expectedCourseId === props.courseId && props.activeNoteId === noteId) {
          setErrorMsg(errorMessage(error))
          setActiveNote(null)
          setLoadingDetail(false)
        }
      })

    return () => {
      controller.abort()
    }
  })

  const scrollTarget = createMemo(() => ({ hash: props.moduleHash, note: activeNote() }), {
    equals: (a, b) => a.hash === b.hash && a.note === b.note,
  })

  createEffect(scrollTarget, ({ hash, note }) => {
    if (hash !== undefined && hash !== '' && note) {
      let cancelled = false
      queueMicrotask(() => {
        if (!cancelled) {
          document.getElementById(hash)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
        }
      })
      return () => {
        cancelled = true
      }
    }
    return undefined
  })

  const chapterNodes = createMemo(() => props.nodes.filter(n => n.level <= 2))
  const noteOptions = createMemo(() =>
    notes().map(n => ({
      value: n.id,
      label: n.title,
      description: n.mode === 'preview' ? '预习' : '复习',
    })),
  )
  const railItems = createMemo(() =>
    (activeNote()?.modules ?? []).map(mod => ({
      id: mod.id,
      number: mod.number,
      label: mod.title,
    })),
  )

  function jumpToModule(moduleId: string) {
    props.onSelectModuleHash(moduleId)
    document.getElementById(moduleId)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }

  function toggleHandwritingFont() {
    const next = !handwritingFont()
    setHandwritingFont(next)
    writeStoredHandFont(next)
  }

  function toggleScopeNode(nodeId: string) {
    setScopeNodeIds(prev => (prev.includes(nodeId) ? prev.filter(id => id !== nodeId) : [...prev, nodeId]))
  }

  function toggleRowReveal(rowKey: string) {
    setRevealedRows(draft => {
      draft[rowKey] = !(draft[rowKey] ?? false)
    })
  }

  function toggleAnswerReveal(rowKey: string) {
    setRevealedAnswers(draft => {
      draft[rowKey] = !(draft[rowKey] ?? false)
    })
  }

  async function handleGenerate(event: SubmitEvent) {
    event.preventDefault()
    const courseId = props.courseId
    if (!courseId || generatingInFlight) {
      return
    }
    generatingInFlight = true
    const epoch = workspaceEpoch
    setGenerating(true)
    setErrorMsg('')
    try {
      const res = await api.createNote(courseId, {
        mode: mode(),
        ...(scopeNodeIds().length > 0 ? { scopeNodeIds: scopeNodeIds() } : {}),
        ...(focusNote().trim() ? { focusNote: focusNote().trim() } : {}),
      })
      if (epoch !== workspaceEpoch || props.courseId !== courseId) {
        return
      }
      setActiveNote(res.note)
      setFocusNote('')
      setComposerOpen(false)
      const nextSummary: StudyNoteSummary = {
        id: res.note.id,
        courseId: res.note.courseId,
        nodeId: res.note.nodeId,
        scopeNodeIds: res.note.scopeNodeIds,
        mode: res.note.mode,
        title: res.note.title,
        subtitle: res.note.subtitle,
        moduleCount: res.note.modules.length,
        createdAt: res.note.createdAt,
        updatedAt: res.note.updatedAt,
      }
      const nextList = [nextSummary, ...notes().filter(n => n.id !== res.note.id)]
      setNotes(nextList)
      setNotesCourseId(courseId)
      coordinator?.publishNotes(courseId, nextList)
      props.onSelectNoteId(res.note.id, false)
      props.onNotesChanged()
    } catch (error) {
      if (epoch === workspaceEpoch && props.courseId === courseId) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (epoch === workspaceEpoch) {
        generatingInFlight = false
        setGenerating(false)
      }
    }
  }

  async function handleDeleteCurrent() {
    const note = activeNote()
    if (
      !note ||
      loadingDetail() ||
      deletingInFlight ||
      note.id !== props.activeNoteId ||
      note.courseId !== props.courseId
    ) {
      return
    }
    if (!confirmDelete()) {
      setConfirmDelete(true)
      return
    }
    deletingInFlight = true
    setDeleting(true)
    const noteId = note.id
    const courseId = note.courseId
    const epoch = workspaceEpoch
    setErrorMsg('')
    try {
      await api.deleteNote(noteId)
      if (epoch !== workspaceEpoch || props.courseId !== courseId) {
        return
      }
      setConfirmDelete(false)
      const remaining = notes().filter(n => n.id !== noteId)
      setNotes(remaining)
      coordinator?.publishNotes(courseId, remaining)
      if (props.activeNoteId === noteId) {
        setActiveNote(null)
        props.onSelectNoteId(remaining[0]?.id, true)
      }
      props.onNotesChanged()
    } catch (error) {
      if (epoch === workspaceEpoch && props.courseId === courseId) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (epoch === workspaceEpoch) {
        deletingInFlight = false
        setDeleting(false)
      }
    }
  }

  async function handleExportTypst(part: 'combined' | 'cornell' | 'note') {
    const note = activeNote()
    if (
      !note ||
      loadingDetail() ||
      exportingTypst() ||
      note.id !== props.activeNoteId ||
      note.courseId !== props.courseId
    ) {
      return
    }
    setExportingTypst(true)
    setErrorMsg('')
    const epoch = workspaceEpoch
    const courseId = note.courseId
    try {
      const bundle = await api.getNoteTypst(note.id)
      if (epoch !== workspaceEpoch || props.courseId !== courseId) {
        return
      }
      const safeTitle = sanitizeDownloadName(note.title)
      if (part === 'cornell') {
        triggerTextDownload('cornell.typ', bundle.cornellTyp)
      } else if (part === 'note') {
        triggerTextDownload(`${safeTitle}.typ`, bundle.noteTyp)
      } else {
        triggerTextDownload(`${safeTitle}-康奈尔讲义.typ`, bundle.combinedTyp)
      }
    } catch (error) {
      if (epoch === workspaceEpoch && props.courseId === courseId) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      setExportingTypst(false)
    }
  }

  async function handleExportPdf() {
    const note = activeNote()
    if (
      !note ||
      loadingDetail() ||
      exportingPdf() ||
      note.id !== props.activeNoteId ||
      note.courseId !== props.courseId
    ) {
      return
    }
    setExportingPdf(true)
    setErrorMsg('')
    const epoch = workspaceEpoch
    const courseId = note.courseId
    try {
      const blob = await api.downloadNotePdf(note.id)
      if (epoch !== workspaceEpoch || props.courseId !== courseId) {
        return
      }
      const safeTitle = sanitizeDownloadName(note.title)
      triggerBlobDownload(`${safeTitle}-康奈尔讲义.pdf`, blob)
    } catch (error) {
      if (epoch === workspaceEpoch && props.courseId === courseId) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      setExportingPdf(false)
    }
  }

  function toggleTopPanel(current: boolean, setOpen: (next: boolean) => void) {
    const next = !current
    setOpen(next)
    if (next) {
      scrollContainerRef?.scrollTo?.({ top: 0, behavior: 'smooth' })
    }
  }

  return (
    <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      <div
        ref={scrollContainerRef}
        class={[
          'thin-scroll relative flex-1 overflow-x-clip overflow-y-auto px-4 pt-6 sm:px-8',
          dockCollapsed() ? 'pb-16 sm:pb-14' : 'pb-20',
        ]}
      >
        <div class="mx-auto flex w-full max-w-[58rem] min-w-0 items-start gap-4">
          <Show when={!loadingDetail() && railItems().length > 1}>
            <PageRail
              items={railItems()}
              activeId={props.moduleHash ?? railItems()[0]?.id}
              onSelect={id => jumpToModule(id)}
              class="sticky top-8 hidden shrink-0 @[940px]:flex"
            />
          </Show>

          <div class="mx-auto flex w-full max-w-[52rem] min-w-0 flex-1 flex-col gap-5">
            <Show when={showLegend()}>
              <NoteAnnotationLegend
                hasActiveNote={activeNote() !== null && !loadingDetail()}
                exportingTypst={exportingTypst()}
                onExportTypst={part => void handleExportTypst(part)}
              />
            </Show>

            <Show when={composerOpen()}>
              <NoteComposerPanel
                mode={mode()}
                focusNote={focusNote()}
                scopeNodeIds={scopeNodeIds()}
                chapterNodes={chapterNodes()}
                generating={generating()}
                onModeChange={setMode}
                onFocusNoteChange={setFocusNote}
                onToggleScopeNode={toggleScopeNode}
                onResetScope={() => setScopeNodeIds([])}
                onSubmit={e => void handleGenerate(e)}
              />
            </Show>

            <Show when={errorMsg()}>
              <NoticeBanner tone="danger">{errorMsg()}</NoticeBanner>
            </Show>

            <Show when={loadingList() || loadingDetail()}>
              <div class="rounded-[11px] border border-separator-subtle bg-background/40 px-5 py-8 text-center text-sm text-muted">
                正在加载讲义…
              </div>
            </Show>

            <Show
              when={!loadingDetail() && activeNote()}
              fallback={
                <Show when={!loadingList() && notes().length === 0 && !composerOpen()}>
                  <EmptyState
                    class="py-10"
                    description="导入课程资料后，选择预习或复习模式即可生成康奈尔双栏讲义，配合左侧遮挡栏主动回想。"
                  />
                </Show>
              }
            >
              {noteSignal => {
                const note = () => noteSignal()

                return (
                  <article class={['flex flex-col gap-5', handwritingFont() && 'note-font-hand']}>
                    <header class="flex flex-wrap items-baseline justify-between gap-2 border-b border-separator pb-4">
                      <div class="min-w-0 space-y-1">
                        <div class="flex flex-wrap items-center gap-2">
                          <InkStar class="text-accent" />
                          <Badge tone={note().mode === 'preview' ? 'accent' : 'warning'}>
                            {note().mode === 'preview' ? '预习讲义' : '复习讲义'}
                          </Badge>
                          <h2 class="text-xl font-semibold tracking-tight text-balance text-heading">{note().title}</h2>
                        </div>
                        <Show when={note().subtitle}>
                          <p class="text-xs text-muted">{note().subtitle}</p>
                        </Show>
                      </div>

                      <Show when={concealed()}>
                        <div class="flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setRevealedRows(draft => {
                                for (const m of note().modules) {
                                  m.rows.forEach((_, idx) => {
                                    draft[`${m.id}:${idx}`] = true
                                  })
                                }
                              })
                            }}
                          >
                            全部揭开
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => clearBooleanRecord(setRevealedRows)}>
                            全部遮挡
                          </Button>
                        </div>
                      </Show>
                    </header>

                    <Show when={note().modules.length > 1}>
                      <nav aria-label="讲义模块目录" class="flex flex-wrap gap-1 @[940px]:hidden">
                        <For each={note().modules}>
                          {mod => (
                            <a
                              href={`#${mod.id}`}
                              onClick={e => {
                                e.preventDefault()
                                jumpToModule(mod.id)
                              }}
                              class={[
                                'inline-flex items-center gap-1 rounded-[6px] border px-2 py-1 text-xs transition-colors duration-[var(--duration-fast)]',
                                props.moduleHash === mod.id
                                  ? 'border-accent/40 bg-chosen font-medium text-heading'
                                  : 'border-separator-subtle bg-surface text-muted hover:bg-hover hover:text-heading',
                              ]}
                            >
                              <span class="cornell-module-num font-mono font-semibold tabular-nums">{mod.number}</span>
                              <span>{mod.title}</span>
                            </a>
                          )}
                        </For>
                      </nav>
                    </Show>

                    <div class="divide-y divide-separator">
                      <For each={note().modules} keyed={mod => mod.id}>
                        {(mod, idx) => (
                          <CornellModuleCard
                            module={mod()}
                            concealed={concealed()}
                            revealedRows={revealedRows}
                            revealedAnswers={revealedAnswers}
                            deferOffscreen={idx() > 1}
                            onToggleRowReveal={toggleRowReveal}
                            onToggleAnswerReveal={toggleAnswerReveal}
                            onOpenCitation={props.onOpenCitation}
                            onAskAboutModule={props.onAskAboutModule}
                          />
                        )}
                      </For>
                    </div>
                  </article>
                )
              }}
            </Show>
          </div>
        </div>
      </div>

      <ActionDock
        ariaLabel="讲义工具栏"
        collapsed={dockCollapsed()}
        collapsedLabel="工具栏"
        avoidStartCorner={props.avoidBottomLeftCorner ?? true}
        hasActiveState={concealed() || composerOpen() || showLegend()}
        onCollapsedChange={setDockCollapsed}
      >
        <div role="group" aria-label="讲义选择与生成" class="flex shrink-0 items-center gap-0.5">
          <Show when={notes().length > 0}>
            <Select
              size="sm"
              variant="ghost"
              wrapperClass="w-auto max-w-[11.5rem] shrink-0"
              aria-label="选择讲义"
              options={noteOptions()}
              value={activeNote()?.id ?? props.activeNoteId ?? ''}
              onChange={id => props.onSelectNoteId(id, false)}
            />
          </Show>

          <Button
            size="sm"
            variant={composerOpen() ? 'primary' : 'ghost'}
            aria-expanded={composerOpen()}
            onClick={() => toggleTopPanel(composerOpen(), setComposerOpen)}
          >
            <IconPlus />
            <span>生成讲义</span>
          </Button>
        </div>

        <Show when={!loadingDetail() && activeNote()}>
          <ActionDockDivider />

          <div role="group" aria-label="阅读与自测视图" class="flex shrink-0 items-center gap-0.5">
            <Button
              size="sm"
              variant={concealed() ? 'primary' : 'ghost'}
              aria-pressed={concealed()}
              onClick={() => {
                const next = !concealed()
                setConcealed(next)
                clearBooleanRecord(setRevealedRows)
              }}
            >
              <IconEye />
              <span>遮挡自测</span>
            </Button>

            <Button
              size="sm"
              variant={handwritingFont() ? 'chosen' : 'ghost'}
              aria-pressed={handwritingFont()}
              onClick={() => toggleHandwritingFont()}
            >
              手写体
            </Button>

            <Button
              size="sm"
              variant={showLegend() ? 'accent-soft' : 'ghost'}
              aria-expanded={showLegend()}
              onClick={() => toggleTopPanel(showLegend(), setShowLegend)}
            >
              图例
            </Button>
          </div>

          <ActionDockDivider />

          <div role="group" aria-label="导出与管理" class="flex shrink-0 items-center gap-0.5">
            <Button size="sm" variant="ghost" disabled={exportingPdf()} onClick={() => void handleExportPdf()}>
              <IconDownload />
              <span>{exportingPdf() ? '导出 PDF…' : '导出 PDF'}</span>
            </Button>

            <Button
              size="sm"
              variant="ghost"
              disabled={exportingTypst()}
              onClick={() => void handleExportTypst('combined')}
            >
              <IconDownload />
              <span>{exportingTypst() ? '导出 Typst…' : '导出 Typst'}</span>
            </Button>

            <IconButton
              label={confirmDelete() ? '确认删除讲义' : '删除当前讲义'}
              disabled={deleting()}
              class={confirmDelete() ? 'bg-danger-soft text-danger-soft-foreground' : ''}
              onClick={() => void handleDeleteCurrent()}
            >
              <IconTrash />
            </IconButton>
          </div>
        </Show>
      </ActionDock>
    </div>
  )
}
