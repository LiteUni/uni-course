import type { CourseSummary, SourceRecord } from '../../api/client.ts'
import type { AppRoute } from '../../router/routes.ts'
import type { StageRect, StageShiftDepth, StageShiftFrame, StageShiftItem } from '../../ui/stage.ts'
import type { AccentFamily, ThemePreference } from '../../ui/theme.ts'
import type { DeskSummaryItem } from '../desk/deskTypes.ts'
import type { CourseDrillData } from './FieldBlocks.tsx'
import type { FieldComposer, FieldKindFilter, FieldMode, KeptBookmark, StagedTrayItem } from './fieldState.ts'
import type { JSX } from '@solidjs/web'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { api } from '../../api/client.ts'
import { Button } from '../../components/ui/Button.tsx'
import { EmptyState } from '../../components/ui/EmptyState.tsx'
import { pushToast } from '../../components/ui/Toast.tsx'
import { errorMessage, isAbortError } from '../../lib/errors.ts'
import { createProgressTween, motionSceneMs } from '../../ui/spring.ts'
import {
  computeStageColumns,
  evaluatePreparedStageShift,
  laneWidthPx,
  mobileBreakpointPx,
  placeHorizonBlocks,
  prepareStageShift,
} from '../../ui/stage.ts'
import { buildWorkbenchActionsBlock } from './CourseOverviewCards.tsx'
import { DeskLane } from './DeskLane.tsx'
import { buildStudyFieldBlocks, filterFieldBlocks } from './FieldBlocks.tsx'
import { FieldLane } from './FieldLane.tsx'
import { createFieldSettingCards } from './FieldSettings.tsx'
import { buildHorizonCommands, readStoredBookmarks, writeStoredBookmarks } from './fieldState.ts'
import { HorizonBar } from './HorizonBar.tsx'

interface RenderedCardDef {
  id: string
  render: () => JSX.Element
}

function MeasuredCardSlot(props: {
  id: string
  frame: () => StageShiftFrame | undefined
  originX: number
  originY: number
  onMeasureHeight: (id: string, height: number) => void
  render: () => JSX.Element
}) {
  let contentRef: HTMLDivElement | undefined

  onSettled(() => {
    if (contentRef === undefined) {
      return
    }
    const report = (measuredHeight?: number) => {
      if (contentRef === undefined) {
        return
      }
      const nextH = Math.ceil(measuredHeight ?? contentRef.getBoundingClientRect().height)
      if (nextH > 0) {
        props.onMeasureHeight(props.id, nextH)
      }
    }
    report()
    if (typeof ResizeObserver === 'undefined') {
      return
    }
    const observer = new ResizeObserver(entries => {
      const entry = entries[0]
      const blockSize = entry?.borderBoxSize?.[0]?.blockSize
      report(blockSize !== undefined && blockSize > 0 ? blockSize : undefined)
    })
    observer.observe(contentRef)
    return () => observer.disconnect()
  })

  const frame = () =>
    props.frame() ?? { id: props.id, rect: { x: 0, y: 72, w: 320, h: 176 }, shown: 0, scale: 1, entering: false }
  const left = () => props.originX + frame().rect.x
  const top = () => props.originY + frame().rect.y

  return (
    <div
      style={{
        width: `${frame().rect.w}px`,
        transform: `translate3d(${left().toFixed(1)}px, ${top().toFixed(1)}px, 0) scale(${frame().scale.toFixed(4)})`,
        opacity: frame().shown.toFixed(3),
        'pointer-events': frame().entering ? 'auto' : 'none',
      }}
      class="absolute top-0 left-0 origin-center will-change-transform"
    >
      <div ref={contentRef} class="w-full select-text">
        {props.render()}
      </div>
    </div>
  )
}

export function FieldStage(props: {
  active: boolean
  courses: CourseSummary[]
  loading: boolean
  mode: FieldMode
  composer: FieldComposer | null
  theme: ThemePreference
  accent: AccentFamily
  laneRest: StageRect
  desks: ReadonlyArray<DeskSummaryItem>
  trayItems: ReadonlyArray<StagedTrayItem>
  onModeChange: (next: FieldMode) => void
  onComposerChange: (next: FieldComposer | null) => void
  onThemeChange: (next: ThemePreference) => void
  onAccentChange: (next: AccentFamily) => void
  onCreateCourse: (name: string, term: string) => Promise<void>
  onImported: (courseId: string) => Promise<void>
  onNavigateDesk: (route: AppRoute) => void
  onOpenSourceOnDesk: (courseId: string, source: SourceRecord) => void
  onPreviewDesk: (deskId: string) => void
  onEnterDesk: (deskId?: string) => void
  onCloseDesk: (deskId: string) => void
  onStageItem: (item: StagedTrayItem) => void
  onOpenTrayOnDesk: () => void
  onRemoveTrayItem: (itemId: string) => void
  onClearTray: () => void
}) {
  let scrollContainerRef: HTMLDivElement | undefined
  const [viewport, setViewport] = createSignal({ width: 1200, height: 760 })
  const [scrollTop, setScrollTop] = createSignal(0)
  const [query, setQuery] = createSignal('')
  const [courseFilterId, setCourseFilterId] = createSignal<string | null>(null)
  const [kindFilter, setKindFilter] = createSignal<FieldKindFilter>('all')
  const [bookmarks, setBookmarks] = createSignal<KeptBookmark[]>(readStoredBookmarks())
  const [drillData, setDrillData] = createSignal<CourseDrillData | null>(null)
  const [heightsById, setHeightsById] = createSignal<Record<string, number>>({})
  const [shiftDepth, setShiftDepth] = createSignal<StageShiftDepth>('across')
  const [shiftEnterRect, setShiftEnterRect] = createSignal<StageRect | undefined>(undefined)
  const [shiftExitRect, setShiftExitRect] = createSignal<StageRect | undefined>(undefined)

  let transitionFromItems: StageShiftItem[] = []
  let committedItems: StageShiftItem[] = []
  let lastTransitionKey = ''
  let rendererCache = new Map<string, () => JSX.Element>()
  let lastSnapshot: { mode: FieldMode; courseId: string | null } | null = null
  let currentLayoutRects = new Map<string, StageRect>()
  let layoutRectsSource: StageShiftItem[] | undefined

  const pendingHeights = new Map<string, number>()
  let heightFlushQueued = false
  let scrollRafId: number | null = null
  let pendingScrollTop: number | null = null
  let disposed = false

  onSettled(() => {
    let observer: ResizeObserver | undefined
    if (scrollContainerRef !== undefined) {
      const updateSize = () => {
        if (scrollContainerRef === undefined) {
          return
        }
        const width = scrollContainerRef.clientWidth || window.innerWidth
        const height = scrollContainerRef.clientHeight || window.innerHeight
        setViewport(prev => (prev.width === width && prev.height === height ? prev : { width, height }))
      }
      updateSize()
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(updateSize)
        observer.observe(scrollContainerRef)
      }
    }
    return () => {
      disposed = true
      pendingHeights.clear()
      pendingScrollTop = null
      if (scrollRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafId)
        scrollRafId = null
      }
      observer?.disconnect()
    }
  })

  createEffect(courseFilterId, cid => {
    if (cid === null) {
      setDrillData(null)
      return
    }
    const controller = new AbortController()
    void Promise.all([
      api.listNotes(cid, { signal: controller.signal }),
      api.listPlans(cid, { signal: controller.signal }),
      api.getCourseTree(cid, { signal: controller.signal }),
      api.listSources(cid, { signal: controller.signal }),
      api.listWeaknesses(cid, { signal: controller.signal }),
    ])
      .then(([notesRes, plansRes, treeRes, sourcesRes, weakRes]) => {
        if (controller.signal.aborted) {
          return
        }
        setDrillData({
          courseId: cid,
          notes: notesRes.notes,
          plans: plansRes.plans,
          nodes: treeRes.nodes,
          sources: sourcesRes.sources,
          weaknesses: weakRes.weaknesses,
        })
      })
      .catch((error: unknown) => {
        const wasAborted = controller.signal.aborted || isAbortError(error)
        controller.abort()
        if (wasAborted) {
          return
        }
        pushToast({
          tone: 'danger',
          message: errorMessage(error),
          dedupeKey: 'field-drill',
        })
      })
    return () => {
      controller.abort()
    }
  })

  const settingCardsController = createFieldSettingCards({
    active: () => props.mode === 'settings',
    theme: () => props.theme,
    onThemeChange: next => props.onThemeChange(next),
    accent: () => props.accent,
    onAccentChange: next => props.onAccentChange(next),
  })

  const normalizedQuery = createMemo(() => query().trim().toLowerCase())

  const activeSettingCards = createMemo(() => filterFieldBlocks(settingCardsController.cards(), normalizedQuery()))

  const deskSearchKey = createMemo(() =>
    props.desks.length > 0 ? props.desks.map(d => d.courseName).join(' ') || '书桌' : '',
  )

  const horizonCourseOptions = createMemo(() => props.courses.map(c => ({ id: c.id, name: c.name })))

  const studyContentBlocks = createMemo(() =>
    buildStudyFieldBlocks({
      courses: props.courses,
      courseFilterId: courseFilterId(),
      kindFilter: kindFilter(),
      composer: props.composer,
      drillData: drillData(),
      onCloseComposer: () => props.onComposerChange(null),
      onCreateCourse: props.onCreateCourse,
      onImported: props.onImported,
      onDrillCourse: cid => drillIntoCourse(cid),
      onNavigateDesk: props.onNavigateDesk,
      onOpenSourceOnDesk: props.onOpenSourceOnDesk,
      onStageItem: props.onStageItem,
      onOpenImport: cid => {
        props.onModeChange('study')
        props.onComposerChange({ kind: 'import', courseId: cid })
      },
    }),
  )

  const workbenchActionsBlock = createMemo(() => {
    const cid = courseFilterId()
    const inDrill = cid !== null && drillData()?.courseId === cid && props.courses.some(c => c.id === cid)
    if (inDrill || kindFilter() !== 'all' || props.composer !== null) {
      return null
    }
    return buildWorkbenchActionsBlock({
      firstCourse: props.courses[0],
      deskSearchKey: deskSearchKey(),
      getDesks: () => props.desks,
      onOpenNewCourse: () => {
        props.onModeChange('study')
        props.onComposerChange({ kind: 'new-course' })
      },
      onOpenImport: targetCid => {
        props.onModeChange('study')
        props.onComposerChange({ kind: 'import', courseId: targetCid })
      },
      onOpenSettings: () => props.onModeChange('settings'),
      onEnterDesk: props.onEnterDesk,
    })
  })

  const allStudyBlocks = createMemo(() => {
    const base = studyContentBlocks()
    const workbench = workbenchActionsBlock()
    return workbench !== null ? [...base, workbench] : base
  })

  const activeStudyBlocks = createMemo(() => filterFieldBlocks(allStudyBlocks(), normalizedQuery()))

  const currentCardDefs = createMemo<RenderedCardDef[]>(() =>
    props.mode === 'settings'
      ? activeSettingCards().map(c => ({ id: c.id, render: c.render }))
      : activeStudyBlocks().map(b => ({ id: b.id, render: b.render })),
  )

  const isDesktop = () => viewport().width >= mobileBreakpointPx
  const lanePadding = () => (isDesktop() ? laneWidthPx : 12)
  const innerWidth = () => Math.max(240, viewport().width - lanePadding() * 2)

  const stageCols = createMemo(() => computeStageColumns(innerWidth(), 290, 360, 14))

  // Coalesce ResizeObserver callbacks from multiple mounted cards into one layout calculation pass
  function handleMeasureHeight(id: string, nextH: number) {
    pendingHeights.set(id, nextH)
    if (heightFlushQueued) {
      return
    }
    heightFlushQueued = true
    queueMicrotask(() => {
      heightFlushQueued = false
      if (disposed || pendingHeights.size === 0) {
        pendingHeights.clear()
        return
      }
      const updates = new Map(pendingHeights)
      pendingHeights.clear()
      setHeightsById(prev => {
        let next: Record<string, number> | undefined
        for (const [cardId, h] of updates) {
          if (prev[cardId] !== h) {
            next ??= { ...prev }
            next[cardId] = h
          }
        }
        return next ?? prev
      })
    })
  }

  const horizonPlacement = createMemo(() => {
    const defs = currentCardDefs()
    const measured = heightsById()
    const heights = defs.map(d => measured[d.id] ?? 176)
    const vp = viewport()
    const { cols, colWidth } = stageCols()
    return placeHorizonBlocks(heights, {
      cols,
      colWidth,
      gap: 14,
      above: isDesktop() ? 68 : 78,
      below: isDesktop() ? 72 : 98,
      roomBelow: isDesktop() ? Math.max(160, Math.min(210, vp.height * 0.26)) : Math.max(200, vp.height * 0.28),
      roomAbove: Math.max(180, vp.height * 0.3),
    })
  })

  const horizonCenterX = () => viewport().width / 2

  const horizonMidY = createMemo(() => {
    const vp = viewport()
    const placement = horizonPlacement()
    const minTopSpace = (isDesktop() ? 44 : 68) + placement.aboveReach
    return Math.max(vp.height / 2 - placement.poiseY, minTopSpace)
  })

  const totalCanvasHeight = createMemo(() =>
    Math.max(viewport().height, horizonMidY() + horizonPlacement().belowReach + 76),
  )

  const toStageItems = createMemo<StageShiftItem[]>(() => {
    const defs = currentCardDefs()
    const placement = horizonPlacement()
    const orderLookup = new Map<number, number>()
    placement.screenOrder.forEach((cardIdx, readIdx) => {
      orderLookup.set(cardIdx, readIdx)
    })
    return defs.map((def, idx) => ({
      id: def.id,
      rect: placement.rects[idx] ?? { x: -stageCols().colWidth / 2, y: 72, w: stageCols().colWidth, h: 176 },
      orderIndex: orderLookup.get(idx) ?? idx,
    }))
  })

  const transitionKey = createMemo(
    () => `${props.mode}|${courseFilterId() ?? ''}|${kindFilter()}|${props.composer?.kind ?? ''}|${normalizedQuery()}`,
  )

  createEffect(
    () => ({
      key: transitionKey(),
      nextMode: props.mode,
      nextCourse: courseFilterId(),
      to: toStageItems(),
    }),
    ({ key, nextMode, nextCourse, to }) => {
      if (lastSnapshot === null) {
        lastSnapshot = { mode: nextMode, courseId: nextCourse }
        lastTransitionKey = key
        transitionFromItems = to
        committedItems = to
        return
      }

      if (key !== lastTransitionKey) {
        if (nextMode !== lastSnapshot.mode) {
          setShiftDepth('swap')
          setShiftEnterRect(undefined)
          setShiftExitRect(undefined)
        } else if (lastSnapshot.courseId === null && nextCourse !== null) {
          setShiftDepth('down')
          setShiftEnterRect(currentLayoutRects.get(`course-${nextCourse}`))
          setShiftExitRect(undefined)
        } else if (lastSnapshot.courseId !== null && nextCourse === null) {
          setShiftDepth('up')
          setShiftEnterRect(undefined)
          setShiftExitRect(currentLayoutRects.get(`course-${lastSnapshot.courseId}`))
        } else {
          setShiftDepth('across')
          setShiftEnterRect(undefined)
          setShiftExitRect(undefined)
        }
        transitionFromItems = committedItems
        lastTransitionKey = key
        lastSnapshot = { mode: nextMode, courseId: nextCourse }
      }

      committedItems = to
    },
  )

  const shiftTween = createProgressTween(transitionKey, () => motionSceneMs)

  const preparedStageShift = createMemo(() => {
    const enter = shiftEnterRect()
    const exit = shiftExitRect()
    return prepareStageShift(transitionFromItems, toStageItems(), {
      depth: shiftDepth(),
      ...(enter !== undefined ? { enterRect: enter } : {}),
      ...(exit !== undefined ? { exitRect: exit } : {}),
    })
  })

  const animatedFrames = createMemo(() => {
    const to = toStageItems()
    if (to !== layoutRectsSource) {
      const nextMap = new Map<string, StageRect>()
      for (const item of to) {
        nextMap.set(item.id, item.rect)
      }
      currentLayoutRects = nextMap
      layoutRectsSource = to
    }

    const t = shiftTween.progress()
    if (t >= 1) {
      return to.map(item => ({
        id: item.id,
        rect: item.rect,
        shown: 1,
        scale: 1,
        entering: true,
      }))
    }

    const prepared = preparedStageShift()
    const vp = viewport()
    const midY = horizonMidY()
    const visTop = scrollTop() - midY
    const visBot = visTop + vp.height
    return evaluatePreparedStageShift(prepared, { visTop, visBot, t })
  })

  const frameById = createMemo(() => new Map(animatedFrames().map(f => [f.id, f])))

  const renderedIds = createMemo(() => animatedFrames().map(f => f.id), {
    equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
  })

  const rendererMap = createMemo(() => {
    const activeTween = shiftTween.active()
    const defs = currentCardDefs()
    const next = new Map<string, () => JSX.Element>()
    for (const def of defs) {
      next.set(def.id, def.render)
    }
    if (activeTween) {
      for (const id of renderedIds()) {
        if (next.has(id)) {
          continue
        }
        const cached = rendererCache.get(id)
        if (cached !== undefined) {
          next.set(id, cached)
        }
      }
    }
    rendererCache = next
    return next
  })

  const totalStats = createMemo(() => ({
    courses: props.courses.length,
    notes: props.courses.reduce((acc, c) => acc + (c.noteCount ?? 0), 0),
    problems: props.courses.reduce((acc, c) => acc + c.problemCount, 0),
  }))

  const hasActiveFilter = () =>
    props.mode === 'settings' ||
    courseFilterId() !== null ||
    kindFilter() !== 'all' ||
    query().length > 0 ||
    props.composer !== null

  function drillIntoCourse(cid: string) {
    props.onModeChange('study')
    props.onComposerChange(null)
    setCourseFilterId(cid)
  }

  function resetToHome() {
    props.onModeChange('study')
    props.onComposerChange(null)
    setCourseFilterId(null)
    setKindFilter('all')
    setQuery('')
    snapToHorizon()
  }

  function snapToHorizon() {
    if (!scrollContainerRef) {
      return
    }
    const targetScroll = Math.max(0, horizonMidY() - viewport().height / 2)
    scrollContainerRef.scrollTo?.({ top: targetScroll, behavior: 'smooth' })
  }

  // Keep Horizon vertically centered when radial above-horizon content exceeds half viewport on initial render
  let didInitialCenter = false
  createEffect(
    () => (didInitialCenter || props.courses.length === 0 ? null : horizonMidY() - viewport().height / 2),
    aboveNeeded => {
      if (aboveNeeded === null || !scrollContainerRef) {
        return
      }
      if (aboveNeeded > 8) {
        scrollContainerRef.scrollTop = aboveNeeded
      }
      didInitialCenter = true
    },
  )

  const horizonPinned = () => scrollTop() > Math.max(40, horizonMidY() - 106)

  const activeBookmarkId = createMemo(() => {
    const match = bookmarks().find(
      b => b.courseFilterId === courseFilterId() && b.kindFilter === kindFilter() && b.queryText === query(),
    )
    return match?.id ?? null
  })

  const canSaveBookmark = () =>
    props.mode === 'study' &&
    activeBookmarkId() === null &&
    (courseFilterId() !== null || kindFilter() !== 'all' || query().trim() !== '')

  function saveCurrentBookmark() {
    const courseName = courseFilterId() !== null ? (props.courses.find(c => c.id === courseFilterId())?.name ?? '') : ''
    const parts = [courseName, kindFilter() !== 'all' ? kindFilter() : '', query().trim()].filter(Boolean)
    const next: KeptBookmark = {
      id: `custom-${Date.now().toString(36)}`,
      label: parts.join(' · ') || '自定义筛选',
      color: courseFilterId() !== null ? 'halo' : 'life',
      courseFilterId: courseFilterId(),
      kindFilter: kindFilter(),
      queryText: query(),
    }
    const updated = [next, ...bookmarks()]
    setBookmarks(updated)
    writeStoredBookmarks(updated)
  }

  function deleteBookmark(id: string) {
    const updated = bookmarks().filter(b => b.id !== id)
    setBookmarks(updated)
    writeStoredBookmarks(updated)
  }

  function applyBookmark(bookmark: KeptBookmark) {
    props.onModeChange('study')
    props.onComposerChange(null)
    setCourseFilterId(bookmark.courseFilterId)
    setKindFilter(bookmark.kindFilter)
    setQuery(bookmark.queryText)
  }

  const horizonCommands = createMemo(() =>
    buildHorizonCommands({
      activeCourseId: courseFilterId() ?? props.courses[0]?.id ?? null,
      theme: props.theme,
      accent: props.accent,
      onNewCourse: () => {
        props.onModeChange('study')
        props.onComposerChange({ kind: 'new-course' })
      },
      onOpenImport: cid => {
        props.onModeChange('study')
        props.onComposerChange({ kind: 'import', courseId: cid })
      },
      onToggleSettings: () => props.onModeChange(props.mode === 'settings' ? 'study' : 'settings'),
      onSetTheme: props.onThemeChange,
      onCycleAccent: () => {
        const order: AccentFamily[] = ['halo', 'life', 'regolith', 'afterglow', 'unripe']
        const next = order[(order.indexOf(props.accent) + 1) % order.length]!
        props.onAccentChange(next)
      },
      onClearFilters: resetToHome,
    }),
  )

  function handleContainerScroll(nextTop: number) {
    pendingScrollTop = nextTop
    if (typeof requestAnimationFrame !== 'function') {
      pendingScrollTop = null
      setScrollTop(nextTop)
      return
    }
    if (scrollRafId !== null) {
      return
    }
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = null
      const top = pendingScrollTop
      pendingScrollTop = null
      if (!disposed && top !== null) {
        setScrollTop(top)
      }
    })
  }

  return (
    <div class="relative h-full w-full overflow-hidden bg-background text-foreground">
      <FieldLane
        bookmarks={bookmarks()}
        activeBookmarkId={activeBookmarkId()}
        canSaveBookmark={canSaveBookmark()}
        inSettings={props.mode === 'settings'}
        hasActiveFilter={hasActiveFilter()}
        deskCount={props.desks.length}
        onEnterDesk={() => props.onEnterDesk()}
        onGoHome={resetToHome}
        onApplyBookmark={applyBookmark}
        onSaveCurrentBookmark={saveCurrentBookmark}
        onDeleteBookmark={deleteBookmark}
        onToggleSettings={() => props.onModeChange(props.mode === 'settings' ? 'study' : 'settings')}
      />

      <div
        ref={scrollContainerRef}
        onScroll={e => handleContainerScroll(e.currentTarget.scrollTop)}
        class="thin-scroll h-full w-full overflow-x-hidden overflow-y-auto"
      >
        <div class="relative w-full" style={{ height: `${totalCanvasHeight()}px` }}>
          {/* Sticky Horizon track holding the Pill centered in the horizon band while pinning cleanly on scroll */}
          <div
            class="pointer-events-none absolute inset-x-0 md:px-[52px]"
            style={{
              top: '44px',
              height: `${Math.max(150, totalCanvasHeight() - 68)}px`,
            }}
          >
            <div
              class="sticky top-11 z-20 flex w-full justify-center"
              style={{
                'margin-top': `${Math.max(0, horizonMidY() - 56 - 44)}px`,
              }}
            >
              <HorizonBar
                active={props.active}
                pinned={horizonPinned()}
                fieldInnerWidth={innerWidth()}
                mode={props.mode}
                query={query()}
                courseFilterId={courseFilterId()}
                kindFilter={kindFilter()}
                courses={horizonCourseOptions()}
                statCourseCount={totalStats().courses}
                statNoteCount={totalStats().notes}
                statProblemCount={totalStats().problems}
                statSettingCount={settingCardsController.totalSettingRows}
                commands={horizonCommands()}
                hasActiveFilter={hasActiveFilter()}
                onQueryChange={setQuery}
                onSetCourseFilter={cid => {
                  props.onModeChange('study')
                  setCourseFilterId(cid)
                }}
                onSetKindFilter={kind => {
                  props.onModeChange('study')
                  setKindFilter(kind)
                }}
                onExitSettings={() => props.onModeChange('study')}
                onClearAll={resetToHome}
                onGoHome={resetToHome}
                onSnapToHorizon={snapToHorizon}
                onOpenNewCourse={() => {
                  props.onModeChange('study')
                  props.onComposerChange({ kind: 'new-course' })
                }}
                onOpenImport={cid => {
                  props.onModeChange('study')
                  props.onComposerChange({ kind: 'import', courseId: cid })
                }}
              />
            </div>
          </div>

          {/* Radial 2D blocks arranged above and below the Horizon midline */}
          <div class="pointer-events-none absolute inset-0">
            <Show
              when={!props.loading || props.courses.length > 0 || props.mode === 'settings'}
              fallback={
                <div
                  style={{ top: `${horizonMidY() + 76}px` }}
                  class="absolute inset-x-0 text-center text-sm text-muted"
                >
                  正在加载学习场地…
                </div>
              }
            >
              <Show
                when={animatedFrames().length > 0}
                fallback={
                  <EmptyState
                    surface="surface"
                    density="compact"
                    style={{ top: `${horizonMidY() + 80}px` }}
                    class="pointer-events-auto absolute inset-x-0 mx-auto max-w-sm rounded-[12px]"
                    description={
                      props.courses.length === 0
                        ? '还没有课程，从创建第一门课程开始'
                        : `没有匹配「${query().trim()}」的内容`
                    }
                    actions={
                      <>
                        <Show when={hasActiveFilter()}>
                          <Button size="sm" variant="ghost" onClick={resetToHome}>
                            清空筛选
                          </Button>
                        </Show>
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => props.onComposerChange({ kind: 'new-course' })}
                        >
                          新建课程
                        </Button>
                      </>
                    }
                  />
                }
              >
                <For each={renderedIds()}>
                  {id => {
                    const renderFn = createMemo(() => rendererMap().get(id))
                    return (
                      <Show when={renderFn()}>
                        {fn => (
                          <MeasuredCardSlot
                            id={id}
                            frame={() => frameById().get(id)}
                            originX={horizonCenterX()}
                            originY={horizonMidY()}
                            onMeasureHeight={handleMeasureHeight}
                            render={fn()}
                          />
                        )}
                      </Show>
                    )
                  }}
                </For>
              </Show>
            </Show>
          </div>
        </div>
      </div>

      <DeskLane
        laneRest={props.laneRest}
        viewportHeight={viewport().height}
        desks={props.desks}
        showCourseBadge={props.courses.length > 1}
        trayItems={props.trayItems}
        onPreviewDesk={props.onPreviewDesk}
        onEnterDesk={props.onEnterDesk}
        onCloseDesk={props.onCloseDesk}
        onOpenTrayOnDesk={props.onOpenTrayOnDesk}
        onRemoveTrayItem={props.onRemoveTrayItem}
        onClearTray={props.onClearTray}
      />
    </div>
  )
}
