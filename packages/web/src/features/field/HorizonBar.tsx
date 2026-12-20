import type { FieldKindFilter, FieldMode, HorizonCommand } from './fieldState.ts'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { IconClose, IconCommand, IconPlus, IconSearch, IconUpload } from '../../components/Icons.tsx'
import { Keycap } from '../../components/ui/Keycap.tsx'
import { RollingNumber } from '../../components/ui/RollingNumber.tsx'
import { Wordmark } from '../../components/ui/Wordmark.tsx'
import { cn } from '../../lib/cn.ts'
import { createSpring, panelFrequency } from '../../ui/spring.ts'
import { fieldKindLabels } from './fieldState.ts'

interface CourseChipOption {
  id: string
  name: string
}

const kindChoices: ReadonlyArray<{ id: Exclude<FieldKindFilter, 'all'>; label: string; colorClass: string }> = [
  { id: 'notes', label: '讲义', colorClass: 'bg-success-soft text-success-soft-foreground border-success/25' },
  { id: 'plan', label: '路线', colorClass: 'bg-warning-soft text-warning-soft-foreground border-warning/25' },
  { id: 'weaknesses', label: '薄弱点', colorClass: 'bg-danger-soft text-danger-soft-foreground border-danger/25' },
  { id: 'practice', label: '习题', colorClass: 'bg-accent-soft text-accent-soft-foreground border-accent/25' },
  { id: 'sources', label: '资料', colorClass: 'border-separator bg-inset text-heading' },
]

export function HorizonBar(props: {
  active: boolean
  pinned: boolean
  fieldInnerWidth: number
  mode: FieldMode
  query: string
  courseFilterId: string | null
  kindFilter: FieldKindFilter
  courses: ReadonlyArray<CourseChipOption>
  statCourseCount: number
  statNoteCount: number
  statProblemCount: number
  statSettingCount: number
  commands: ReadonlyArray<HorizonCommand>
  hasActiveFilter: boolean
  onInputRef?: (el: HTMLInputElement) => void
  onQueryChange: (next: string) => void
  onSetCourseFilter: (courseId: string | null) => void
  onSetKindFilter: (kind: FieldKindFilter) => void
  onExitSettings: () => void
  onClearAll: () => void
  onGoHome: () => void
  onSnapToHorizon: () => void
  onOpenNewCourse: () => void
  onOpenImport: (courseId: string) => void
}) {
  let inputRef: HTMLInputElement | undefined
  let suppressSlashChar = false
  let slashTimerId: ReturnType<typeof setTimeout> | undefined
  let blurTimerId: ReturnType<typeof setTimeout> | undefined
  const [focused, setFocused] = createSignal(false)
  const [hovered, setHovered] = createSignal(false)

  onSettled(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!props.active) {
        return
      }
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) {
        return
      }
      const target = event.target as HTMLElement | null
      if (
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      event.preventDefault()
      suppressSlashChar = true
      clearTimeout(slashTimerId)
      slashTimerId = setTimeout(() => {
        suppressSlashChar = false
      }, 80)
      queueMicrotask(() => inputRef?.focus())
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === '/') {
        suppressSlashChar = false
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      clearTimeout(slashTimerId)
      clearTimeout(blurTimerId)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  })

  const isCommandInput = () => props.query.trim().startsWith('>')
  const expanded = () => focused() || props.query.length > 0

  const pillMaxWidth = () => {
    const inner = props.fieldInnerWidth > 0 ? props.fieldInnerWidth : 960
    if (inner < 640) {
      return Math.max(220, inner - 24)
    }
    return Math.max(240, Math.min(440, inner - 280))
  }

  const pillTargetWidth = createMemo(() => {
    const maxW = pillMaxWidth()
    const idleW = Math.min(280, maxW)
    const openW = Math.min(440, maxW)
    return expanded() ? openW : idleW
  })

  const animatedPillWidth = createSpring(pillTargetWidth, { frequency: panelFrequency })

  const activeCourseName = createMemo(() =>
    props.courseFilterId !== null ? (props.courses.find(c => c.id === props.courseFilterId)?.name ?? null) : null,
  )

  const matchingCommands = createMemo(() => {
    const raw = props.query.trim()
    if (!raw.startsWith('>')) {
      return []
    }
    const term = raw.slice(1).trim().toLowerCase()
    if (!term) {
      return props.commands
    }
    return props.commands.filter(cmd => cmd.label.toLowerCase().includes(term) || cmd.hint.toLowerCase().includes(term))
  })

  const showOfferedRibbons = () => props.mode === 'study' && !isCommandInput() && (focused() || hovered())

  function handleInputKeyDown(event: KeyboardEvent) {
    if (event.key === 'Backspace' && props.query === '') {
      if (props.kindFilter !== 'all') {
        event.preventDefault()
        props.onSetKindFilter('all')
        return
      }
      if (props.courseFilterId !== null) {
        event.preventDefault()
        props.onSetCourseFilter(null)
        return
      }
      if (props.mode === 'settings') {
        event.preventDefault()
        props.onExitSettings()
      }
      return
    }

    if (event.key === 'Enter' && isCommandInput()) {
      const first = matchingCommands()[0]
      if (first) {
        event.preventDefault()
        first.run()
        props.onQueryChange('')
      }
      return
    }

    if (event.key === 'Escape') {
      if (props.query.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        props.onQueryChange('')
        return
      }
      if (focused()) {
        event.preventDefault()
        event.stopPropagation()
        inputRef?.blur()
        return
      }
      if (props.mode === 'settings') {
        event.preventDefault()
        event.stopPropagation()
        props.onExitSettings()
      }
    }
  }

  return (
    <div
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      class="pointer-events-auto flex w-full flex-col items-center justify-center px-3"
    >
      {/* Active ribbons stand right above the Horizon Pill */}
      <div class="mb-2 flex min-h-7 flex-wrap items-center justify-center gap-1.5">
        <Show when={props.mode === 'settings'}>
          <span class="ribbon-item inline-flex h-7 items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft pr-1.5 pl-2.5 text-xs font-medium text-accent-soft-foreground">
            <span>设置</span>
            <button
              type="button"
              aria-label="退出设置"
              onClick={() => props.onExitSettings()}
              class="cursor-pointer rounded-full p-0.5 hover:bg-hover"
            >
              <IconClose class="size-3" />
            </button>
          </span>
        </Show>

        <Show when={props.mode === 'study' ? activeCourseName() : undefined}>
          {courseName => (
            <span class="ribbon-item inline-flex h-7 items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft pr-1.5 pl-2.5 text-xs font-medium text-accent-soft-foreground">
              <span>课程：{courseName()}</span>
              <button
                type="button"
                aria-label="移除课程筛选"
                onClick={() => props.onSetCourseFilter(null)}
                class="cursor-pointer rounded-full p-0.5 hover:bg-hover"
              >
                <IconClose class="size-3" />
              </button>
            </span>
          )}
        </Show>

        <Show when={props.mode === 'study' && props.kindFilter !== 'all'}>
          <span
            class={cn(
              'ribbon-item inline-flex h-7 items-center gap-1.5 rounded-full border pr-1.5 pl-2.5 text-xs font-medium',
              kindChoices.find(k => k.id === props.kindFilter)?.colorClass ?? 'border-separator bg-inset text-heading',
            )}
          >
            <span>类型：{fieldKindLabels[props.kindFilter]}</span>
            <button
              type="button"
              aria-label="移除内容类型筛选"
              onClick={() => props.onSetKindFilter('all')}
              class="cursor-pointer rounded-full p-0.5 hover:bg-hover"
            >
              <IconClose class="size-3" />
            </button>
          </span>
        </Show>
      </div>

      {/* Main Horizon row: Wordmark — centered spring Pill — Rolling stats */}
      <div class="flex w-full flex-col items-center gap-2 sm:grid sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:items-center sm:gap-0">
        <div class="flex items-center justify-center sm:justify-end sm:pr-3.5">
          <button
            type="button"
            onClick={() => (props.pinned ? props.onSnapToHorizon() : props.onGoHome())}
            title={props.pinned ? '回到地平线中心' : '回到场地中心'}
            class="cursor-pointer rounded-lg px-1 py-0.5 transition-colors duration-[var(--duration-fast)] hover:bg-hover"
          >
            <Wordmark class="text-[20px] leading-none" />
          </button>
        </div>

        <div
          style={{
            width: `${animatedPillWidth.value().toFixed(1)}px`,
          }}
          class={cn(
            'relative flex h-10 max-w-full items-center gap-2 rounded-full border bg-surface px-3.5 transition-colors duration-[var(--duration-fast)]',
            focused() ? 'border-accent' : 'border-separator hover:border-heading/35',
            props.pinned ? 'bg-surface/94 backdrop-blur-md' : '',
          )}
        >
          <Show when={isCommandInput()} fallback={<IconSearch class="size-4 shrink-0 text-muted" />}>
            <IconCommand class="size-4 shrink-0 text-accent" />
          </Show>

          <input
            ref={el => {
              inputRef = el
              props.onInputRef?.(el)
            }}
            type="search"
            value={props.query}
            onFocus={() => {
              clearTimeout(blurTimerId)
              setFocused(true)
            }}
            onBlur={() => {
              clearTimeout(blurTimerId)
              blurTimerId = setTimeout(() => {
                if (document.activeElement !== inputRef) {
                  setFocused(false)
                }
              }, 140)
            }}
            onKeyDown={handleInputKeyDown}
            onBeforeInput={e => {
              if (suppressSlashChar && e.data === '/') {
                e.preventDefault()
                suppressSlashChar = false
              }
            }}
            onInput={e => {
              if (suppressSlashChar && e.currentTarget.value === '/') {
                e.currentTarget.value = ''
                suppressSlashChar = false
                return
              }
              suppressSlashChar = false
              props.onQueryChange(e.currentTarget.value)
            }}
            placeholder={
              props.mode === 'settings'
                ? focused()
                  ? '筛选设置项：主题、模型、快捷键…'
                  : '筛选设置项…'
                : focused()
                  ? '搜索课程、讲义、考点，或键入 > 执行命令…'
                  : '搜索课程、讲义，或 > 命令'
            }
            aria-label={props.mode === 'settings' ? '筛选设置项' : '筛选课程、讲义与学习命令'}
            class="min-w-0 flex-1 bg-transparent text-[13.5px] text-heading placeholder:text-muted/75 outline-none [&::-webkit-search-cancel-button]:hidden"
          />

          <Show when={props.query.length > 0} fallback={<Keycap keys="/" class="hidden sm:inline-flex" />}>
            <button
              type="button"
              aria-label="清空输入"
              onMouseDown={e => e.preventDefault()}
              onClick={() => {
                props.onQueryChange('')
                inputRef?.focus()
              }}
              class="flex size-6 cursor-pointer items-center justify-center rounded-full text-muted transition-colors duration-[var(--duration-fast)] hover:bg-hover hover:text-heading"
            >
              <IconClose class="size-3.5" />
            </button>
          </Show>
        </div>

        <div class="flex items-center justify-center gap-2 text-xs text-muted sm:justify-start sm:pl-3.5">
          <Show
            when={props.mode === 'study'}
            fallback={
              <span class="inline-flex items-center gap-1 whitespace-nowrap">
                <RollingNumber value={props.statSettingCount} class="font-medium text-heading" />
                <span>项设置</span>
              </span>
            }
          >
            <div class="flex flex-wrap items-center gap-1.5 whitespace-nowrap">
              <span class="inline-flex items-baseline gap-0.5">
                <RollingNumber value={props.statCourseCount} class="font-medium text-heading" />
                <span>门课</span>
              </span>
              <span aria-hidden="true">·</span>
              <span class="inline-flex items-baseline gap-0.5">
                <RollingNumber value={props.statNoteCount} class="font-medium text-heading" />
                <span>讲义</span>
              </span>
              <span aria-hidden="true" class="hidden lg:inline">
                ·
              </span>
              <span class="hidden items-baseline gap-0.5 lg:inline-flex">
                <RollingNumber value={props.statProblemCount} class="font-medium text-heading" />
                <span>习题</span>
              </span>
            </div>
          </Show>

          <Show when={props.hasActiveFilter}>
            <button
              type="button"
              onClick={() => props.onClearAll()}
              class="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted transition-colors duration-[var(--duration-fast)] hover:bg-hover hover:text-heading"
            >
              清空
            </button>
          </Show>
        </div>
      </div>

      {/* Bloomed filter & command ribbons beneath the Pill */}
      <div class="mt-2 flex min-h-7 flex-wrap items-center justify-center gap-1.5">
        <Show when={isCommandInput() && props.mode === 'study'}>
          <For each={matchingCommands()} keyed={cmd => cmd.id}>
            {cmd => (
              <button
                type="button"
                onMouseDown={e => e.preventDefault()}
                onClick={() => {
                  cmd().run()
                  props.onQueryChange('')
                }}
                class="ribbon-item inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-accent/35 bg-elevated px-2.5 text-xs font-medium text-heading transition-colors duration-[var(--duration-fast)] hover:border-accent hover:bg-accent-soft hover:text-accent-soft-foreground"
              >
                <span class="font-mono text-[11px] text-accent">&gt;</span>
                <span>{cmd().label}</span>
                <Show when={cmd().hint}>
                  <span class="text-[11px] text-muted">{cmd().hint}</span>
                </Show>
              </button>
            )}
          </For>
        </Show>

        <Show when={showOfferedRibbons()}>
          <For each={kindChoices}>
            {choice => {
              const selected = () => props.kindFilter === choice.id
              return (
                <button
                  type="button"
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => props.onSetKindFilter(selected() ? 'all' : choice.id)}
                  class={cn(
                    'ribbon-item inline-flex h-7 cursor-pointer items-center rounded-full border px-2.5 text-xs font-medium',
                    selected()
                      ? choice.colorClass
                      : 'border-separator-subtle bg-surface text-muted hover:border-separator hover:bg-hover hover:text-heading',
                  )}
                >
                  {choice.label}
                </button>
              )
            }}
          </For>

          <Show when={props.courseFilterId === null}>
            <For each={props.courses.slice(0, 6)} keyed={course => course.id}>
              {course => (
                <button
                  type="button"
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => props.onSetCourseFilter(course().id)}
                  class="ribbon-item inline-flex h-7 cursor-pointer items-center rounded-full border border-separator-subtle bg-surface px-2.5 text-xs font-medium text-muted hover:border-separator hover:bg-hover hover:text-heading"
                >
                  课程：{course().name}
                </button>
              )}
            </For>
          </Show>

          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={() => props.onOpenNewCourse()}
            class="ribbon-item inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-dashed border-separator bg-surface px-2.5 text-xs font-medium text-heading hover:border-accent hover:text-accent"
          >
            <IconPlus class="size-3" />
            <span>新建课程</span>
          </button>

          <Show when={props.courseFilterId ?? props.courses[0]?.id}>
            {cid => (
              <button
                type="button"
                onMouseDown={e => e.preventDefault()}
                onClick={() => props.onOpenImport(cid())}
                class="ribbon-item inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-dashed border-separator bg-surface px-2.5 text-xs font-medium text-heading hover:border-accent hover:text-accent"
              >
                <IconUpload class="size-3" />
                <span>导入资料</span>
              </button>
            )}
          </Show>
        </Show>
      </div>
    </div>
  )
}
