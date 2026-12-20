import type { CourseSummary, CourseTreeNode, ProblemItem } from '../../api/client.ts'
import type { CitationTarget } from '../../components/RichMarkdown.tsx'
import type { AppRoute, CourseTab, ReferenceQuery } from '../../router/routes.ts'
import type { CourseSubscription } from './courseDataCoordinator.ts'
import type { DeskSheet, DeskSummaryItem } from './deskTypes.ts'
import { createEffect, createMemo, createSignal, For, lazy, onSettled, Show, untrack } from 'solid-js'
import { api } from '../../api/client.ts'
import { ChunkBoundary } from '../../components/ui/ChunkBoundary.tsx'
import { pushToast } from '../../components/ui/Toast.tsx'
import { errorMessage } from '../../lib/errors.ts'
import { createSpring, panelFrequency } from '../../ui/spring.ts'
import { computeDeskColumnWidth, computeDeskPerWindow } from '../../ui/stage.ts'
import { createCourseDataCoordinator, useCourseDataCoordinator } from './courseDataCoordinator.ts'
import { DeskColumnHead } from './DeskColumnHead.tsx'
import { DeskScrubber } from './DeskScrubber.tsx'
import {
  buildViewerTarget,
  findPrimaryEvidenceRef,
  findPrimaryStudySheet,
  reconcileDeskRouteSheets,
  resolveCitationRef,
  resolveNodeSourceRef,
  resolveProblemSourceRef,
  resolveSourceOpenRef,
  updateNotesSheetNoteId,
  updatePracticeSheet,
  upsertEvidenceSheet,
} from './deskSheets.ts'
import { routeFromDeskSheet, sheetFromCourseRoute } from './deskTypes.ts'
import { OutlinePopover } from './OutlinePopover.tsx'

const NotesWorkspace = lazy(async () => import('../notes/NotesWorkspace.tsx'), { export: 'NotesWorkspace' })
const PlanWorkspace = lazy(async () => import('../planner/PlanWorkspace.tsx'), { export: 'PlanWorkspace' })
const PracticeWorkspace = lazy(async () => import('../practice/PracticeWorkspace.tsx'), { export: 'PracticeWorkspace' })
const QaWorkspace = lazy(async () => import('../qa/QaWorkspace.tsx'), { export: 'QaWorkspace' })
const EvidenceViewerPane = lazy(async () => import('../viewer/EvidenceViewerPane.tsx'), {
  export: 'EvidenceViewerPane',
})

let nextSheetSeq = 1
function createSheetId(prefix: string): string {
  nextSheetSeq += 1
  return `${prefix}-${nextSheetSeq}`
}

export function DeskStage(props: {
  active: boolean
  route: Extract<AppRoute, { kind: 'course' }>
  refQuery: ReferenceQuery | null
  courses: CourseSummary[]
  desks: ReadonlyArray<DeskSummaryItem>
  stagedSheets: DeskSheet[] | null
  switcherRequested: boolean
  onConsumeSwitcherRequest: () => void
  onConsumeStagedSheets: () => void
  onSyncRoute: (route: AppRoute, ref?: ReferenceQuery | null, replace?: boolean) => void
  onSelectDesk: (deskId: string) => void
  onSwitchCourseDesk: (courseId: string) => void
  onBackToField: () => void
  onExitCourse: () => void
  onRequestImportInField: (courseId: string) => void
  onCoursesChanged: () => void
  onSheetCountChange?: (count: number) => void
}) {
  let stripRef: HTMLDivElement | undefined
  let typingTimerId: ReturnType<typeof setTimeout> | undefined
  const [stripWidth, setStripWidth] = createSignal(1280)
  const initialStaged = untrack(() => props.stagedSheets)
  const hasInitialStaged = initialStaged !== null && initialStaged.length > 0
  const initialSheetsList: DeskSheet[] = hasInitialStaged
    ? initialStaged
    : [
        sheetFromCourseRoute(
          untrack(() => props.route),
          'col-primary',
        ),
      ]
  const initialFrontSheetId = hasInitialStaged
    ? (initialStaged.find(s => s.kind !== 'evidence') ?? initialStaged[0]!).id
    : 'col-primary'

  const [sheets, setSheets] = createSignal<DeskSheet[]>(initialSheetsList)
  const [frontSheetId, setFrontSheetId] = createSignal(initialFrontSheetId)
  const [hoveredSheetId, setHoveredSheetId] = createSignal<string | null>(null)
  const [typingSheetId, setTypingSheetId] = createSignal<string | null>(null)
  const [outlineOpen, setOutlineOpen] = createSignal(false)
  const [switcherOpen, setSwitcherOpen] = createSignal(false)
  const [courseSub, setCourseSub] = createSignal<CourseSubscription | null>(null)

  const sharedCoordinator = useCourseDataCoordinator()
  const ownsCoordinator = sharedCoordinator === null
  const coordinator =
    sharedCoordinator ?? createCourseDataCoordinator({ onCoursesChanged: () => props.onCoursesChanged() })

  let lastCourseId = hasInitialStaged ? initialStaged[0]!.courseId : untrack(() => props.route.courseId)
  let disposed = false

  onSettled(() => {
    let observer: ResizeObserver | undefined
    if (stripRef !== undefined) {
      const measure = () => {
        if (stripRef !== undefined) {
          setStripWidth(stripRef.clientWidth || window.innerWidth)
        }
      }
      measure()
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(measure)
        observer.observe(stripRef)
      }
    }
    return () => {
      disposed = true
      if (ownsCoordinator) {
        coordinator.dispose()
      }
      observer?.disconnect()
      clearTimeout(typingTimerId)
    }
  })

  const sheetCount = createMemo(() => sheets().length)

  createEffect(sheetCount, count => {
    props.onSheetCountChange?.(count)
  })

  const activeCourseId = createMemo(() => props.route.courseId)

  createEffect(activeCourseId, cid => {
    if (!cid) {
      setCourseSub(null)
      return
    }
    const sub = coordinator.acquire(cid)
    setCourseSub(sub)
    return () => {
      sub.release()
    }
  })

  const sources = createMemo(() => courseSub()?.snapshot.sources() ?? [])
  const nodes = createMemo(() => courseSub()?.snapshot.nodes() ?? [])
  const mediaSegments = createMemo(() => courseSub()?.snapshot.mediaSegments() ?? [])
  const notesList = createMemo(() => courseSub()?.snapshot.notes() ?? [])
  const plansList = createMemo(() => courseSub()?.snapshot.plans() ?? [])

  function notifyCourseDataChanged(refreshSnapshot = true) {
    props.onCoursesChanged()
    if (!disposed && refreshSnapshot) {
      courseSub()?.refreshAll()
    }
  }

  createEffect(
    () => props.switcherRequested,
    requested => {
      if (requested) {
        setSwitcherOpen(true)
        props.onConsumeSwitcherRequest()
      }
    },
  )

  // Reconcile staged tray launches and URL route changes into Desk columns without clobbering companion sheets
  createEffect(
    () => ({
      route: props.route,
      refQuery: props.refQuery,
      staged: props.stagedSheets,
    }),
    (curr, prev) => {
      if (curr.staged !== null && curr.staged.length > 0) {
        const firstStudy = curr.staged.find(s => s.kind !== 'evidence') ?? curr.staged[0]!
        lastCourseId = curr.staged[0]!.courseId
        if (curr.staged !== untrack(sheets)) {
          setSheets(curr.staged)
        }
        setFrontSheetId(firstStudy.id)
        props.onConsumeStagedSheets()
        return
      }
      if (
        prev?.staged !== undefined &&
        prev.staged !== null &&
        prev.staged.length > 0 &&
        curr.route === prev.route &&
        curr.refQuery === prev.refQuery
      ) {
        return
      }

      const r = curr.route
      const refQ = curr.refQuery
      if (r.courseId !== lastCourseId) {
        lastCourseId = r.courseId
        const mainSheet = sheetFromCourseRoute(r, 'col-primary')
        const nextList: DeskSheet[] =
          refQ !== null
            ? [mainSheet, { id: 'col-evidence', kind: 'evidence', courseId: r.courseId, ref: refQ }]
            : [mainSheet]
        setSheets(nextList)
        setFrontSheetId(mainSheet.id)
        return
      }

      const reconciled = reconcileDeskRouteSheets(untrack(sheets), r, refQ, untrack(frontSheetId), createSheetId)
      if (reconciled.sheets !== untrack(sheets)) {
        setSheets([...reconciled.sheets])
      }
      if (reconciled.frontSheetId !== untrack(frontSheetId)) {
        setFrontSheetId(reconciled.frontSheetId)
      }
    },
  )

  const targetPerWindow = createMemo(() => computeDeskPerWindow(sheetCount(), stripWidth(), 440, 1))
  const animatedPerWindow = createSpring(targetPerWindow, { frequency: panelFrequency })

  const columnWidthPx = createMemo(() =>
    computeDeskColumnWidth(stripWidth(), Math.max(1, animatedPerWindow.value()), 1),
  )
  const columnWidthCss = createMemo(() => `${columnWidthPx().toFixed(1)}px`)

  const courseName = createMemo(() => props.courses.find(c => c.id === props.route.courseId)?.name ?? '')
  const primaryEvidenceRef = createMemo(() => findPrimaryEvidenceRef(sheets(), props.refQuery))

  function updateSheet(
    sheetId: string,
    updater: (prev: DeskSheet) => DeskSheet,
    syncMode: 'none' | 'push' | 'replace' = 'push',
  ) {
    let updatedSheet: DeskSheet | undefined
    setSheets(prev =>
      prev.map(s => {
        if (s.id !== sheetId) {
          return s
        }
        updatedSheet = updater(s)
        return updatedSheet
      }),
    )
    if (syncMode !== 'none' && updatedSheet && updatedSheet.kind !== 'evidence' && sheetId === frontSheetId()) {
      props.onSyncRoute(routeFromDeskSheet(updatedSheet), primaryEvidenceRef(), syncMode === 'replace')
    }
  }

  function openRefBeside(ref: ReferenceQuery) {
    const nextSheets = upsertEvidenceSheet(sheets(), props.route.courseId, ref, createSheetId)
    setSheets(nextSheets)
    const studySheet = findPrimaryStudySheet(nextSheets, frontSheetId(), props.route)
    props.onSyncRoute(routeFromDeskSheet(studySheet), ref, false)
  }

  function openProblemBeside(problemId: string, syncUrl: boolean) {
    const newSheet: DeskSheet = {
      id: createSheetId('prob'),
      kind: 'practice',
      courseId: props.route.courseId,
      practiceView: 'problems',
      problemId,
    }
    setSheets(prev => [...prev, newSheet])
    setFrontSheetId(newSheet.id)
    if (syncUrl) {
      props.onSyncRoute(routeFromDeskSheet(newSheet), primaryEvidenceRef(), false)
    }
  }

  function openCitation(target: CitationTarget) {
    const ref = resolveCitationRef(target)
    if (ref !== null) {
      openRefBeside(ref)
      return
    }
    if (target.kind === 'problem' && target.problemId !== undefined) {
      openProblemBeside(target.problemId, true)
    }
  }

  function inspectProblemSource(prob: ProblemItem) {
    const ref = resolveProblemSourceRef(prob)
    if (ref !== null) {
      openRefBeside(ref)
    }
  }

  function switchColumnToTab(sheetId: string, tab: CourseTab, openBeside: boolean) {
    if (openBeside) {
      splitNewColumn(tab)
      return
    }
    const replacement = sheetFromCourseRoute(
      {
        kind: 'course',
        courseId: props.route.courseId,
        tab,
        ...(props.route.nodeId !== undefined ? { nodeId: props.route.nodeId } : {}),
      },
      sheetId,
    )
    setSheets(prev => prev.map(s => (s.id === sheetId ? replacement : s)))
    setFrontSheetId(sheetId)
    props.onSyncRoute(routeFromDeskSheet(replacement), primaryEvidenceRef(), false)
  }

  function splitNewColumn(
    tab: CourseTab,
    extra?: { noteId?: string; planId?: string; nodeId?: string; askDraft?: string },
  ) {
    const newId = createSheetId(tab)
    const nodeId = extra?.nodeId ?? props.route.nodeId
    const nextSheet = sheetFromCourseRoute(
      {
        kind: 'course',
        courseId: props.route.courseId,
        tab,
        ...(extra?.noteId !== undefined ? { noteId: extra.noteId } : {}),
        ...(extra?.planId !== undefined ? { planId: extra.planId } : {}),
        ...(extra?.askDraft !== undefined ? { askDraft: extra.askDraft } : {}),
        ...(nodeId !== undefined ? { nodeId } : {}),
      },
      newId,
    )
    setSheets(prev => [...prev, nextSheet])
    setFrontSheetId(newId)
    props.onSyncRoute(routeFromDeskSheet(nextSheet), primaryEvidenceRef(), false)
    queueMicrotask(() => {
      if (!disposed) {
        stripRef?.scrollTo?.({ left: stripRef.scrollWidth, behavior: 'smooth' })
      }
    })
  }

  function closeColumn(sheetId: string) {
    const list = sheets()
    if (list.length <= 1) {
      props.onExitCourse()
      return
    }
    const targetSheet = list.find(s => s.id === sheetId)
    const remaining = list.filter(s => s.id !== sheetId)
    setSheets(remaining)
    const nextFront =
      frontSheetId() === sheetId
        ? (remaining.find(s => s.kind !== 'evidence') ?? remaining[0]!)
        : (remaining.find(s => s.id === frontSheetId()) ?? remaining[0]!)
    setFrontSheetId(nextFront.id)
    const refAfter =
      targetSheet?.kind === 'evidence'
        ? findPrimaryEvidenceRef(remaining, null)
        : findPrimaryEvidenceRef(remaining, props.refQuery)
    const studySheet =
      nextFront.kind !== 'evidence'
        ? nextFront
        : remaining.find((s): s is Exclude<DeskSheet, { kind: 'evidence' }> => s.kind !== 'evidence')
    if (studySheet) {
      props.onSyncRoute(routeFromDeskSheet(studySheet), refAfter, false)
    }
  }

  function focusColumn(sheetId: string) {
    const idx = sheets().findIndex(s => s.id === sheetId)
    if (idx < 0) {
      return
    }
    setFrontSheetId(sheetId)
    const target = sheets()[idx]!
    if (target.kind !== 'evidence') {
      props.onSyncRoute(routeFromDeskSheet(target), primaryEvidenceRef(), false)
    }
    if (stripRef) {
      const colW = columnWidthPx()
      stripRef.scrollTo?.({ left: Math.max(0, idx * (colW + 1) - 16), behavior: 'smooth' })
    }
  }

  function handleSelectNode(node: CourseTreeNode) {
    const front = sheets().find(s => s.id === frontSheetId()) ?? sheets()[0]
    if (!front || front.kind === 'evidence') {
      props.onSyncRoute(
        { kind: 'course', courseId: props.route.courseId, tab: 'notes', nodeId: node.id },
        primaryEvidenceRef(),
      )
      return
    }
    if (front.kind === 'qa') {
      switchColumnToTab(front.id, 'notes', false)
    }
    updateSheet(front.id, s => (s.kind === 'qa' || s.kind === 'evidence' ? s : { ...s, nodeId: node.id }), 'push')
  }

  const selectedNodeObj = createMemo(() => {
    const nid = props.route.nodeId
    return nid !== undefined ? nodes().find(n => n.id === nid) : undefined
  })

  const sheetIds = createMemo(() => sheets().map(s => s.id), {
    equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
  })

  const sheetById = createMemo(() => {
    const map = new Map<string, DeskSheet>()
    for (const s of sheets()) {
      map.set(s.id, s)
    }
    return map
  })

  return (
    <div
      class="relative flex h-full w-full overflow-hidden bg-surface text-foreground"
      onInput={e => {
        const t = e.target as HTMLElement | null
        const colId = t?.closest('[data-desk-col-id]')?.getAttribute('data-desk-col-id') ?? null
        if (colId !== null) {
          setTypingSheetId(colId)
          clearTimeout(typingTimerId)
          typingTimerId = setTimeout(() => {
            setTypingSheetId(prev => (prev === colId ? null : prev))
          }, 900)
        }
      }}
    >
      <div
        ref={stripRef}
        class="thin-scroll flex h-full w-full snap-x snap-mandatory overflow-x-auto overflow-y-hidden"
      >
        <div class="flex h-full min-w-full" style={{ '--desk-column-width': columnWidthCss() }}>
          <For each={sheetIds()}>
            {(sheetId, idx) => {
              const sheet = createMemo(() => sheetById().get(sheetId))
              return (
                <Show when={sheet()}>
                  {sheetSignal => {
                    const isFront = () => frontSheetId() === sheetId
                    const sheetKind = createMemo(() => sheetSignal().kind)
                    const sheetCourseId = createMemo(() => sheetSignal().courseId)
                    const sheetNodeId = createMemo(() => {
                      const s = sheetSignal()
                      return 'nodeId' in s ? (s.nodeId ?? null) : null
                    })
                    const activeNoteId = createMemo(() => {
                      const s = sheetSignal()
                      return s.kind === 'notes' ? s.noteId : undefined
                    })
                    const noteModuleHash = createMemo(() => {
                      const s = sheetSignal()
                      return s.kind === 'notes' ? s.moduleHash : undefined
                    })
                    const activePlanId = createMemo(() => {
                      const s = sheetSignal()
                      return s.kind === 'plan' ? s.planId : undefined
                    })
                    const activeThreadId = createMemo(() => {
                      const s = sheetSignal()
                      return s.kind === 'qa' ? s.threadId : undefined
                    })
                    const qaAskDraft = createMemo(() => {
                      const s = sheetSignal()
                      return s.kind === 'qa' ? s.askDraft : undefined
                    })
                    const practiceSubView = createMemo<'problems' | 'weaknesses'>(() => {
                      const s = sheetSignal()
                      return s.kind === 'practice' ? (s.practiceView ?? 'problems') : 'problems'
                    })
                    const practiceOrigin = createMemo<'all' | 'corpus' | 'ai_generated'>(() => {
                      const s = sheetSignal()
                      return s.kind === 'practice' ? (s.origin ?? 'all') : 'all'
                    })
                    const practiceProblemId = createMemo(() => {
                      const s = sheetSignal()
                      return s.kind === 'practice' ? (s.problemId ?? null) : null
                    })
                    const evTarget = createMemo(() => {
                      const s = sheetSignal()
                      return s.kind === 'evidence' ? buildViewerTarget(s.ref, sources()) : null
                    })

                    return (
                      <>
                        <Show when={idx() > 0}>
                          <div aria-hidden="true" class="h-full w-px shrink-0 bg-separator-subtle" />
                        </Show>

                        <section
                          data-desk-col-id={sheetId}
                          onPointerEnter={() => setHoveredSheetId(sheetId)}
                          onPointerLeave={() => setHoveredSheetId(prev => (prev === sheetId ? null : prev))}
                          onPointerDown={() => setFrontSheetId(sheetId)}
                          style={{ width: 'var(--desk-column-width)' }}
                          class="@container relative h-full shrink-0 snap-start overflow-hidden bg-surface select-text"
                        >
                          <DeskColumnHead
                            deskActive={props.active}
                            sheet={sheetSignal()}
                            columnIndex={idx()}
                            totalColumns={sheetCount()}
                            totalDesks={props.desks.length}
                            isFront={isFront()}
                            columnHovered={hoveredSheetId() === sheetId}
                            typingInside={typingSheetId() === sheetId}
                            courseName={courseName()}
                            outlineOpen={outlineOpen()}
                            subtitle={evTarget()?.sourceTitle ?? ''}
                            onToggleOutline={() => setOutlineOpen(v => !v)}
                            onBackToField={props.onBackToField}
                            onSwitchTab={(tab, beside) => switchColumnToTab(sheetId, tab, beside)}
                            onSplitSheet={tab => splitNewColumn(tab)}
                            onCloseColumn={() => closeColumn(sheetId)}
                          />

                          <div class="flex h-full w-full flex-col pt-10">
                            <ChunkBoundary loadingLabel="正在加载工作区…" on={[sheetId, sheetCourseId(), sheetKind()]}>
                              <Show when={sheetCourseId()} keyed>
                                <Show when={sheetKind() === 'notes'}>
                                  <NotesWorkspace
                                    active={props.active}
                                    courseId={sheetCourseId()}
                                    nodes={nodes()}
                                    selectedNodeId={sheetNodeId()}
                                    activeNoteId={activeNoteId()}
                                    moduleHash={noteModuleHash()}
                                    avoidBottomLeftCorner={idx() === 0}
                                    onSelectNoteId={(noteId, replace) => {
                                      updateSheet(
                                        sheetId,
                                        s => updateNotesSheetNoteId(s, noteId),
                                        replace === true ? 'replace' : 'push',
                                      )
                                    }}
                                    onSelectModuleHash={moduleId => {
                                      updateSheet(
                                        sheetId,
                                        s => (s.kind === 'notes' ? { ...s, moduleHash: moduleId } : s),
                                        'push',
                                      )
                                    }}
                                    onOpenCitation={openCitation}
                                    onAskAboutModule={draft => splitNewColumn('qa', { askDraft: draft })}
                                    onNotesChanged={() => notifyCourseDataChanged(false)}
                                  />
                                </Show>

                                <Show when={sheetKind() === 'plan'}>
                                  <PlanWorkspace
                                    courseId={sheetCourseId()}
                                    nodes={nodes()}
                                    selectedNodeId={sheetNodeId()}
                                    activePlanId={activePlanId()}
                                    onSelectPlanId={(planId, replace) => {
                                      updateSheet(
                                        sheetId,
                                        s =>
                                          s.kind === 'plan' ? { ...s, ...(planId !== undefined ? { planId } : {}) } : s,
                                        replace === true ? 'none' : 'push',
                                      )
                                    }}
                                    onOpenNodeNotes={nodeId => splitNewColumn('notes', { nodeId })}
                                    onOpenCitation={openCitation}
                                    onOpenProblem={probId => openProblemBeside(probId, false)}
                                    onPlansChanged={() => notifyCourseDataChanged(false)}
                                  />
                                </Show>

                                <Show when={sheetKind() === 'qa'}>
                                  <QaWorkspace
                                    active={props.active}
                                    courseId={sheetCourseId()}
                                    sources={sources()}
                                    activeThreadId={activeThreadId()}
                                    askDraft={qaAskDraft()}
                                    onSelectThreadId={(threadId, replace) => {
                                      updateSheet(
                                        sheetId,
                                        s =>
                                          s.kind === 'qa'
                                            ? { ...s, ...(threadId !== undefined ? { threadId } : {}) }
                                            : s,
                                        replace === true ? 'none' : 'push',
                                      )
                                    }}
                                    onConsumeAskDraft={() => {
                                      updateSheet(sheetId, s => (s.kind === 'qa' ? { ...s, askDraft: '' } : s), 'none')
                                    }}
                                    onOpenCitation={openCitation}
                                  />
                                </Show>

                                <Show when={sheetKind() === 'practice'}>
                                  <PracticeWorkspace
                                    courseId={sheetCourseId()}
                                    selectedNode={selectedNodeObj()}
                                    subView={practiceSubView()}
                                    originFilter={practiceOrigin()}
                                    focusedProblemId={practiceProblemId()}
                                    onChangeRoute={next => {
                                      updateSheet(sheetId, s => updatePracticeSheet(s, next), 'push')
                                    }}
                                    onInspectProblemSource={inspectProblemSource}
                                    onOpenNodeNotes={nodeId => splitNewColumn('notes', { nodeId })}
                                    onDataChanged={notifyCourseDataChanged}
                                  />
                                </Show>
                              </Show>

                              <Show when={evTarget() !== null}>
                                <EvidenceViewerPane
                                  embedded
                                  target={evTarget()}
                                  sources={sources()}
                                  onClose={() => closeColumn(sheetId)}
                                  onNavigatePage={pageNumber => {
                                    const current = sheetSignal()
                                    if (current.kind !== 'evidence' || current.ref.kind !== 'page') {
                                      return
                                    }
                                    openRefBeside({ ...current.ref, pageNumber })
                                  }}
                                />
                              </Show>
                            </ChunkBoundary>
                          </div>
                        </section>
                      </>
                    )
                  }}
                </Show>
              )
            }}
          </For>
        </div>
      </div>

      <OutlinePopover
        deskActive={props.active}
        open={outlineOpen()}
        courseName={courseName()}
        nodes={nodes()}
        sources={sources()}
        mediaSegments={mediaSegments()}
        selectedNodeId={props.route.nodeId ?? null}
        onClose={() => setOutlineOpen(false)}
        onSelectNode={handleSelectNode}
        onInspectNodeSource={node => {
          const ref = resolveNodeSourceRef(node)
          if (ref !== null) {
            openRefBeside(ref)
          }
        }}
        onSelectSource={src => openRefBeside(resolveSourceOpenRef(src))}
        onSelectMediaSegment={seg =>
          openRefBeside({
            kind: 'media',
            sourceId: seg.sourceId,
            startSec: seg.timeStartSec,
            endSec: seg.timeEndSec,
          })
        }
        onReprocessSource={sourceId =>
          void api
            .reprocessSource(sourceId)
            .then(() => notifyCourseDataChanged())
            .catch(error =>
              pushToast({
                tone: 'danger',
                message: errorMessage(error),
                dedupeKey: 'source-action',
              }),
            )
        }
        onDeleteSource={sourceId =>
          void api
            .deleteSource(sourceId)
            .then(() => notifyCourseDataChanged())
            .catch(error =>
              pushToast({
                tone: 'danger',
                message: errorMessage(error),
                dedupeKey: 'source-action',
              }),
            )
        }
        onRequestImportInField={() => props.onRequestImportInField(props.route.courseId)}
      />

      <DeskScrubber
        deskActive={props.active}
        open={switcherOpen()}
        desks={props.desks}
        sheets={sheets()}
        frontSheetId={frontSheetId()}
        notes={notesList()}
        plans={plansList()}
        sources={sources()}
        courses={props.courses}
        courseId={props.route.courseId}
        onToggleOpen={setSwitcherOpen}
        onSelectDesk={props.onSelectDesk}
        onFocusColumn={focusColumn}
        onSwitchCourse={cid => props.onSwitchCourseDesk(cid)}
        onReplaceFrontWithTab={(tab, extra) => {
          const front = sheets().find(s => s.id === frontSheetId() && s.kind !== 'evidence') ?? sheets()[0]
          if (!front) {
            return
          }
          const nextSheet = sheetFromCourseRoute(
            {
              kind: 'course',
              courseId: props.route.courseId,
              tab,
              ...(extra?.noteId !== undefined ? { noteId: extra.noteId } : {}),
              ...(extra?.planId !== undefined ? { planId: extra.planId } : {}),
            },
            front.id,
          )
          setSheets(prev => prev.map(s => (s.id === front.id ? nextSheet : s)))
          setFrontSheetId(front.id)
          props.onSyncRoute(routeFromDeskSheet(nextSheet), primaryEvidenceRef(), false)
        }}
        onOpenBesideTab={splitNewColumn}
        onOpenSourceBeside={src => openRefBeside(resolveSourceOpenRef(src))}
      />
    </div>
  )
}
