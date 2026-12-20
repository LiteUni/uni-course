import type { CourseSummary, SourceRecord } from './api/client.ts'
import type { DeskSession } from './features/desk/deskSessionState.ts'
import type { DeskSheet } from './features/desk/deskTypes.ts'
import type { FieldComposer, FieldMode, StagedTrayItem } from './features/field/fieldState.ts'
import type { AppRoute, ReferenceQuery } from './router/routes.ts'
import type { AccentFamily, ThemePreference } from './ui/theme.ts'
import { createEffect, createMemo, createSignal, For, lazy, onSettled, Show, untrack } from 'solid-js'
import { api } from './api/client.ts'
import { ChunkBoundary } from './components/ui/ChunkBoundary.tsx'
import { pushToast, ToastViewport } from './components/ui/Toast.tsx'
import { CourseDataContext, createCourseDataCoordinator } from './features/desk/courseDataCoordinator.ts'
import {
  buildDeskSummaries,
  buildTrayDeskLaunch,
  courseRoutesEqual,
  createDeskId,
  findMatchingDesk,
  isEditableEventTarget,
  refsMatch,
} from './features/desk/deskSessionState.ts'
import { resolveSourceOpenRef } from './features/desk/deskSheets.ts'
import { deskTabLabels } from './features/desk/deskTypes.ts'
import { FieldStage } from './features/field/FieldStage.tsx'
import { toAriaBoolean } from './lib/aria.ts'
import { errorMessage, isAbortError } from './lib/errors.ts'
import { createAppRouter } from './router/router.ts'
import { GatewaySettingsProvider } from './settings/gatewaySettings.tsx'
import { createSpring, sceneFrequency } from './ui/spring.ts'
import { buildStageScene, computeLaneRest } from './ui/stage.ts'
import { applyAccentFamily, applyThemePreference, readStoredAccent, readStoredTheme } from './ui/theme.ts'

const DeskStage = lazy(async () => import('./features/desk/DeskStage.tsx'), { export: 'DeskStage' })

export function App() {
  const router = createAppRouter()
  const [courses, setCourses] = createSignal<CourseSummary[]>([])
  const [coursesLoaded, setCoursesLoaded] = createSignal(false)

  const [viewport, setViewport] = createSignal({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  })
  const [fieldMode, setFieldMode] = createSignal<FieldMode>('study')
  const [composer, setComposer] = createSignal<FieldComposer | null>(null)
  const [theme, setTheme] = createSignal<ThemePreference>(readStoredTheme())
  const [accent, setAccent] = createSignal<AccentFamily>(readStoredAccent())
  const [trayItems, setTrayItems] = createSignal<StagedTrayItem[]>([])
  const [switcherRequested, setSwitcherRequested] = createSignal(false)
  const [desks, setDesks] = createSignal<DeskSession[]>([])
  const [activeDeskId, setActiveDeskId] = createSignal<string | null>(null)

  const courseDataCoordinator = createCourseDataCoordinator({
    onCoursesChanged: () => void refreshCourses(),
  })

  const deskById = createMemo(() => {
    const map = new Map<string, DeskSession>()
    for (const d of desks()) {
      map.set(d.id, d)
    }
    return map
  })

  const courseById = createMemo(() => {
    const map = new Map<string, CourseSummary>()
    for (const c of courses()) {
      map.set(c.id, c)
    }
    return map
  })

  const courseRoute = createMemo(() => {
    const r = router.route()
    return r.kind === 'course' ? r : null
  })

  const onDesk = () => courseRoute() !== null

  const activeDesk = createMemo<DeskSession | null>(() => {
    const list = desks()
    if (list.length === 0) {
      return null
    }
    const id = activeDeskId()
    return (id !== null ? deskById().get(id) : undefined) ?? list[list.length - 1]!
  })

  const deskIds = createMemo(() => desks().map(d => d.id), {
    equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
  })

  const activeDeskIndex = createMemo(() => {
    const id = activeDesk()?.id
    return id !== undefined ? deskIds().indexOf(id) : -1
  })

  let prevSummaries: ReturnType<typeof buildDeskSummaries> = []
  const deskSummaries = createMemo(() => {
    prevSummaries = buildDeskSummaries(desks(), activeDesk()?.id ?? null, courseById(), prevSummaries)
    return prevSummaries
  })

  const laneRest = createMemo(() => computeLaneRest(viewport().width, viewport().height))
  const sceneAt = createSpring(() => (onDesk() ? 1 : 0), { frequency: sceneFrequency, unit: true })
  const scene = createMemo(() => buildStageScene(viewport().width, viewport().height, sceneAt.value(), laneRest()))

  createEffect(theme, currentTheme => {
    applyThemePreference(currentTheme)
  })

  createEffect(accent, currentAccent => {
    applyAccentFamily(currentAccent)
  })

  function updateDesk(deskId: string, updater: (prev: DeskSession) => DeskSession) {
    setDesks(prev => {
      const idx = prev.findIndex(d => d.id === deskId)
      if (idx < 0) {
        return prev
      }
      const existing = prev[idx]!
      const next = updater(existing)
      if (next === existing) {
        return prev
      }
      const copy = [...prev]
      copy[idx] = next
      return copy
    })
  }

  let wasOnDesk = false
  createEffect(
    () => {
      const cr = courseRoute()
      return cr === null ? null : { cr, currentRef: router.reference() }
    },
    entry => {
      if (entry === null) {
        wasOnDesk = false
        return
      }
      const { cr, currentRef } = entry
      const current = untrack(activeDesk)
      if (wasOnDesk && current !== null && current.courseId === cr.courseId) {
        if (!courseRoutesEqual(current.route, cr) || !refsMatch(current.ref, currentRef)) {
          updateDesk(current.id, prev => ({ ...prev, route: cr, ref: currentRef }))
        }
        return
      }
      const matched = findMatchingDesk(untrack(desks), current, cr, currentRef)
      if (matched) {
        setActiveDeskId(matched.id)
      } else {
        const created: DeskSession = {
          id: createDeskId(),
          courseId: cr.courseId,
          route: cr,
          ref: currentRef,
          sheetCount: currentRef !== null ? 2 : 1,
          initialSheets: null,
        }
        setDesks(prev => [...prev, created])
        setActiveDeskId(created.id)
      }
      wasOnDesk = true
    },
  )

  createEffect(
    () => {
      const cr = courseRoute()
      if (!cr) {
        return null
      }
      const course = courseById().get(cr.courseId)
      return { tab: cr.tab, courseName: course?.name }
    },
    info => {
      if (info === null) {
        document.title = 'UniCourse — 课程预习与复习工作台'
        return
      }
      document.title =
        info.courseName !== undefined ? `${info.courseName} · ${deskTabLabels[info.tab]} — UniCourse` : 'UniCourse'
    },
  )

  let lastEscapeMs = 0
  let disposed = false
  let coursesRefreshController: AbortController | null = null
  let coursesRefreshDirty = false
  let coursesRefreshPromise: Promise<void> | null = null

  onSettled(() => {
    void refreshCourses()

    let resizeRafId: number | null = null
    const onResize = () => {
      if (resizeRafId !== null) {
        return
      }
      if (typeof requestAnimationFrame !== 'function') {
        setViewport({ width: window.innerWidth, height: window.innerHeight })
        return
      }
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null
        setViewport({ width: window.innerWidth, height: window.innerHeight })
      })
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'color-scheme') {
        setTheme(readStoredTheme())
      } else if (event.key === 'unicourse-accent') {
        setAccent(readStoredAccent())
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === ',') {
        event.preventDefault()
        if (onDesk()) {
          router.navigate({ kind: 'home' })
          setFieldMode('settings')
        } else {
          setFieldMode(m => (m === 'settings' ? 'study' : 'settings'))
        }
        return
      }

      if ((event.metaKey || event.ctrlKey) && event.key === '0') {
        event.preventDefault()
        if (onDesk()) {
          router.navigate({ kind: 'home' })
        } else {
          enterDesk()
        }
        return
      }

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault()
        if (onDesk()) {
          setSwitcherRequested(true)
        } else {
          const preview = activeDesk()
          if (preview) {
            setSwitcherRequested(true)
            router.navigate(preview.route, preview.ref ? { ref: preview.ref } : undefined)
          }
        }
        return
      }

      if (event.key === 'Escape' && onDesk()) {
        if (isEditableEventTarget(event.target)) {
          event.target.blur()
          lastEscapeMs = Date.now()
          return
        }
        const now = Date.now()
        if (now - lastEscapeMs <= 400) {
          lastEscapeMs = 0
          router.navigate({ kind: 'home' })
        } else {
          lastEscapeMs = now
        }
      }
    }

    window.addEventListener('resize', onResize)
    window.addEventListener('storage', onStorage)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      disposed = true
      coursesRefreshController?.abort()
      coursesRefreshController = null
      courseDataCoordinator.dispose()
      if (resizeRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(resizeRafId)
      }
      window.removeEventListener('resize', onResize)
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('keydown', onKeyDown)
    }
  })

  async function refreshCourses(): Promise<void> {
    if (disposed) {
      return
    }
    if (coursesRefreshController !== null && coursesRefreshPromise !== null) {
      coursesRefreshDirty = true
      return coursesRefreshPromise
    }

    const run = async () => {
      for (;;) {
        coursesRefreshDirty = false
        const controller = new AbortController()
        coursesRefreshController = controller
        try {
          const res = await api.listCourses({ signal: controller.signal })
          if (!disposed && !controller.signal.aborted) {
            setCourses(res.courses)
          }
        } catch (error) {
          if (disposed || controller.signal.aborted || isAbortError(error)) {
            return
          }
          pushToast({
            tone: 'danger',
            message: errorMessage(error),
            dedupeKey: 'courses-load',
          })
        } finally {
          if (coursesRefreshController === controller) {
            coursesRefreshController = null
          }
          if (!disposed) {
            setCoursesLoaded(true)
          }
        }
        if (disposed || !coursesRefreshDirty) {
          break
        }
      }
    }

    coursesRefreshPromise = run().finally(() => {
      coursesRefreshPromise = null
    })
    return coursesRefreshPromise
  }

  function openRouteOnDesk(
    targetRoute: AppRoute,
    targetRef: ReferenceQuery | null = null,
    initialSheets: DeskSheet[] | null = null,
  ) {
    if (targetRoute.kind !== 'course') {
      router.navigate(targetRoute)
      return
    }
    if (initialSheets === null) {
      const matched = findMatchingDesk(desks(), activeDesk(), targetRoute, targetRef)
      if (matched) {
        setActiveDeskId(matched.id)
        router.navigate(matched.route, { ref: matched.ref })
        return
      }
    }
    const created: DeskSession = {
      id: createDeskId(),
      courseId: targetRoute.courseId,
      route: targetRoute,
      ref: targetRef,
      sheetCount: initialSheets ? initialSheets.length : targetRef !== null ? 2 : 1,
      initialSheets,
    }
    setDesks(prev => [...prev, created])
    setActiveDeskId(created.id)
    router.navigate(targetRoute, { ref: targetRef })
  }

  async function handleCreateCourse(name: string, term: string) {
    const res = await api.createCourse({ name, term, description: '' })
    await refreshCourses()
    openRouteOnDesk({ kind: 'course', courseId: res.course.id, tab: 'notes' })
  }

  function enterDesk(deskId?: string) {
    const target = deskId !== undefined ? deskById().get(deskId) : activeDesk()
    if (!target) {
      return
    }
    setActiveDeskId(target.id)
    router.navigate(target.route, target.ref ? { ref: target.ref } : undefined)
  }

  function previewDesk(deskId: string) {
    if (deskById().has(deskId)) {
      setActiveDeskId(deskId)
    }
  }

  function closeDesk(deskId: string) {
    const closingCurrentOnDesk = onDesk() && activeDesk()?.id === deskId
    const remaining = desks().filter(d => d.id !== deskId)
    setDesks(remaining)
    if (activeDeskId() === deskId) {
      setActiveDeskId(remaining.at(-1)?.id ?? null)
    }
    if (closingCurrentOnDesk) {
      router.navigate({ kind: 'home' })
    }
  }

  function syncDeskRoute(deskId: string, nextRoute: AppRoute, nextRef?: ReferenceQuery | null, replace?: boolean) {
    if (nextRoute.kind !== 'course') {
      router.navigate(nextRoute)
      return
    }
    const desk = deskById().get(deskId)
    if (!desk) {
      return
    }
    if (nextRoute.courseId !== desk.courseId) {
      openRouteOnDesk(nextRoute, nextRef ?? null)
      return
    }
    const resolvedRef = nextRef ?? null
    if (!courseRoutesEqual(desk.route, nextRoute) || !refsMatch(desk.ref, resolvedRef)) {
      updateDesk(deskId, prev => ({ ...prev, route: nextRoute, ref: resolvedRef }))
    }
    if (onDesk() && activeDesk()?.id === deskId) {
      router.navigate(nextRoute, { ref: resolvedRef, replace: replace ?? false })
    }
  }

  function handleOpenSourceOnDesk(courseId: string, source: SourceRecord) {
    openRouteOnDesk({ kind: 'course', courseId, tab: 'notes' }, resolveSourceOpenRef(source))
  }

  async function handleFieldImported(courseId: string) {
    courseDataCoordinator.invalidateCourse(courseId)
    await refreshCourses()
  }

  function stageTrayItem(item: StagedTrayItem) {
    setTrayItems(prev => (prev.some(p => p.id === item.id) ? prev : [...prev, item]))
  }

  function openTrayOnDesk() {
    const plan = buildTrayDeskLaunch(trayItems())
    if (!plan) {
      return
    }
    setTrayItems(plan.remainingItems)
    openRouteOnDesk(plan.baseRoute, null, plan.sheets)
  }

  return (
    <GatewaySettingsProvider>
      <CourseDataContext value={courseDataCoordinator}>
        <div class="relative h-dvh w-dvw overflow-hidden bg-background text-foreground select-none">
          {/* Layer 1: The Field */}
          <div
            aria-hidden={toAriaBoolean(onDesk())}
            style={{
              transform: `translate3d(${scene().field.offsetX.toFixed(1)}px, 0, 0)`,
              opacity: scene().field.shown.toFixed(3),
              'pointer-events': onDesk() ? 'none' : 'auto',
            }}
            class="absolute inset-0 will-change-transform"
          >
            <FieldStage
              active={!onDesk()}
              courses={courses()}
              loading={!coursesLoaded()}
              mode={fieldMode()}
              composer={composer()}
              theme={theme()}
              accent={accent()}
              laneRest={laneRest()}
              desks={deskSummaries()}
              trayItems={trayItems()}
              onModeChange={setFieldMode}
              onComposerChange={setComposer}
              onThemeChange={setTheme}
              onAccentChange={setAccent}
              onCreateCourse={handleCreateCourse}
              onImported={handleFieldImported}
              onNavigateDesk={route => openRouteOnDesk(route)}
              onOpenSourceOnDesk={handleOpenSourceOnDesk}
              onPreviewDesk={previewDesk}
              onEnterDesk={enterDesk}
              onCloseDesk={closeDesk}
              onStageItem={stageTrayItem}
              onOpenTrayOnDesk={openTrayOnDesk}
              onRemoveTrayItem={id => setTrayItems(prev => prev.filter(it => it.id !== id))}
              onClearTray={() => setTrayItems([])}
            />
          </div>

          {/* Veil dimming the Field as the Desk arrives */}
          <Show when={scene().upright > 0.005}>
            <div
              aria-hidden="true"
              style={{ opacity: (scene().upright * 0.25).toFixed(3) }}
              class="pointer-events-none fixed inset-0 z-35 bg-background"
            />
          </Show>

          {/* Layer 2: Mounted Desk sessions rest in right lane on Field and fly to full window on Desk */}
          <Show when={desks().length > 0}>
            <div
              aria-hidden={toAriaBoolean(!onDesk())}
              style={{
                transform: `translate3d(${scene().desk.offsetX.toFixed(1)}px, ${scene().desk.offsetY.toFixed(1)}px, 0) scale(${scene().desk.scale.toFixed(4)})`,
                'border-radius': `${scene().desk.cornerPx.toFixed(1)}px`,
                'border-width': scene().upright < 0.995 ? '1px' : '0px',
              }}
              class="fixed inset-0 z-40 origin-center overflow-hidden border-separator bg-surface will-change-transform"
            >
              <For each={deskIds()}>
                {(deskId, idx) => {
                  const desk = createMemo(() => deskById().get(deskId))
                  const sessionRoute = createMemo(() => desk()?.route, {
                    equals: (a, b) => a === b || (a !== undefined && b !== undefined && courseRoutesEqual(a, b)),
                  })
                  const sessionRef = createMemo(() => desk()?.ref ?? null, { equals: refsMatch })
                  const sessionInitialSheets = createMemo(() => desk()?.initialSheets ?? null)
                  const isCurrent = createMemo(() => activeDesk()?.id === deskId)
                  const isInteractive = () => onDesk() && isCurrent()
                  const shiftX = () => (idx() < activeDeskIndex() ? '-20px' : '20px')
                  return (
                    <Show when={sessionRoute()}>
                      {route => (
                        <div
                          data-current={isCurrent() ? '' : undefined}
                          aria-hidden={toAriaBoolean(!isInteractive())}
                          inert={!isInteractive()}
                          style={{ '--desk-shift-x': shiftX() }}
                          class={[
                            'desk-session-layer absolute inset-0 h-full w-full',
                            isInteractive() ? 'pointer-events-auto z-10' : 'pointer-events-none z-0',
                          ]}
                        >
                          <ChunkBoundary loadingLabel="正在准备书桌…" errorPrefix="书桌加载失败" on={deskId}>
                            <DeskStage
                              active={isInteractive()}
                              route={route()}
                              refQuery={sessionRef()}
                              courses={courses()}
                              desks={deskSummaries()}
                              stagedSheets={sessionInitialSheets()}
                              switcherRequested={isInteractive() && switcherRequested()}
                              onConsumeSwitcherRequest={() => setSwitcherRequested(false)}
                              onConsumeStagedSheets={() =>
                                updateDesk(deskId, prev =>
                                  prev.initialSheets === null ? prev : { ...prev, initialSheets: null },
                                )
                              }
                              onSyncRoute={(nextRoute, ref, replace) => syncDeskRoute(deskId, nextRoute, ref, replace)}
                              onSelectDesk={targetId => enterDesk(targetId)}
                              onSwitchCourseDesk={cid =>
                                openRouteOnDesk({ kind: 'course', courseId: cid, tab: 'notes' })
                              }
                              onBackToField={() => router.navigate({ kind: 'home' })}
                              onExitCourse={() => closeDesk(deskId)}
                              onRequestImportInField={cid => {
                                router.navigate({ kind: 'home' })
                                setFieldMode('study')
                                setComposer({ kind: 'import', courseId: cid })
                              }}
                              onCoursesChanged={() => void refreshCourses()}
                              onSheetCountChange={count =>
                                updateDesk(deskId, prev =>
                                  prev.sheetCount === count ? prev : { ...prev, sheetCount: count },
                                )
                              }
                            />
                          </ChunkBoundary>
                        </div>
                      )}
                    </Show>
                  )
                }}
              </For>

              <Show when={!onDesk()}>
                <button
                  type="button"
                  aria-label="展开书桌"
                  title="点击展开书桌 (⌘0)"
                  onClick={() => enterDesk()}
                  class="absolute inset-0 z-50 cursor-pointer bg-transparent transition-colors duration-[var(--duration-fast)] hover:bg-accent/5 focus-visible:ring-4 focus-visible:ring-accent/60 focus-visible:ring-inset"
                />
              </Show>
            </div>
          </Show>
          <ToastViewport />
        </div>
      </CourseDataContext>
    </GatewaySettingsProvider>
  )
}
