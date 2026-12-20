import type { CourseTab } from '../../router/routes.ts'
import type { DeskSheet } from './deskTypes.ts'
import { createEffect, createSignal, For, Show } from 'solid-js'
import { IconArrowLeft, IconBook, IconClose, IconSplit } from '../../components/Icons.tsx'
import { toAriaBoolean } from '../../lib/aria.ts'
import { cn } from '../../lib/cn.ts'
import { deskTabLabels, sheetKindTitle } from './deskTypes.ts'

const tabChoices: ReadonlyArray<{ id: CourseTab; label: string }> = [
  { id: 'notes', label: deskTabLabels.notes },
  { id: 'plan', label: deskTabLabels.plan },
  { id: 'qa', label: deskTabLabels.qa },
  { id: 'practice', label: deskTabLabels.practice },
]

export function DeskColumnHead(props: {
  deskActive: boolean
  sheet: DeskSheet
  columnIndex: number
  totalColumns: number
  totalDesks?: number
  isFront: boolean
  columnHovered: boolean
  typingInside: boolean
  courseName: string
  outlineOpen: boolean
  subtitle?: string
  onToggleOutline: () => void
  onBackToField: () => void
  onSwitchTab: (tab: CourseTab, openBeside: boolean) => void
  onSplitSheet: (kind: CourseTab) => void
  onCloseColumn: () => void
}) {
  let splitRef: HTMLDivElement | undefined
  const [splitMenuOpen, setSplitMenuOpen] = createSignal(false)
  const [headHovered, setHeadHovered] = createSignal(false)

  createEffect(
    () => props.deskActive && splitMenuOpen(),
    isOpen => {
      if (!isOpen) {
        return
      }
      const onPointerDown = (event: MouseEvent) => {
        if (splitRef && !splitRef.contains(event.target as Node)) {
          setSplitMenuOpen(false)
        }
      }
      window.addEventListener('mousedown', onPointerDown)
      return () => window.removeEventListener('mousedown', onPointerDown)
    },
  )

  // Incipit auto-dimming titleline: 0.42 at rest, 1.0 when active/hovered, quiet while typing
  const opacityClass = () => {
    if (props.outlineOpen || splitMenuOpen() || headHovered() || props.columnHovered) {
      return 'opacity-100'
    }
    if (props.typingInside) {
      return 'opacity-15 hover:opacity-100'
    }
    if (props.isFront) {
      return 'opacity-90 md:opacity-60 md:hover:opacity-100'
    }
    return 'opacity-75 md:opacity-40 md:hover:opacity-100'
  }

  return (
    <header
      onPointerEnter={() => setHeadHovered(true)}
      onPointerLeave={() => setHeadHovered(false)}
      class={cn(
        'pointer-events-none absolute inset-x-0 top-0 z-25 flex h-10 items-center justify-between gap-2 px-2.5 transition-opacity duration-[var(--duration-moderate)]',
        opacityClass(),
      )}
    >
      {/* Start pill: Back to Field + Chapter Outline + Tab Switcher */}
      <div class="pointer-events-auto flex min-w-0 items-center gap-0.5 rounded-[10px] border border-separator-subtle bg-background/88 p-0.5 backdrop-blur-md">
        <Show when={props.columnIndex === 0 || props.isFront}>
          <button
            type="button"
            aria-label="返回场地"
            title="返回场地（保留在书桌，⌘0 / 双击 Esc）"
            onClick={() => props.onBackToField()}
            class="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-1.5 whitespace-nowrap text-xs font-medium text-muted transition-colors duration-[var(--duration-fast)] hover:bg-hover hover:text-heading sm:px-2"
          >
            <IconArrowLeft class="size-3.5" />
            <span class="hidden sm:inline">场地</span>
          </button>

          <span aria-hidden="true" class="mx-0.5 h-3.5 w-px shrink-0 bg-separator-subtle" />

          <button
            type="button"
            aria-expanded={toAriaBoolean(props.outlineOpen)}
            onClick={() => props.onToggleOutline()}
            class={cn(
              'inline-flex h-7 max-w-[88px] shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-1.5 whitespace-nowrap text-xs font-medium transition-colors duration-[var(--duration-fast)] sm:max-w-[140px] sm:gap-1.5 sm:px-2',
              props.outlineOpen ? 'bg-chosen text-heading' : 'text-heading hover:bg-hover',
            )}
          >
            <IconBook class="size-3.5 shrink-0 text-accent" />
            <span class="truncate">{props.courseName || '目录'}</span>
          </button>
        </Show>

        <Show
          when={props.sheet.kind !== 'evidence'}
          fallback={
            <span class="truncate px-2 text-xs font-medium text-heading">
              {props.subtitle !== undefined && props.subtitle !== ''
                ? props.subtitle
                : sheetKindTitle(props.sheet.kind)}
            </span>
          }
        >
          <Show when={props.columnIndex === 0}>
            <span aria-hidden="true" class="mx-0.5 h-3.5 w-px shrink-0 bg-separator-subtle" />
          </Show>
          <div class="flex shrink-0 items-center gap-0.5">
            <For each={tabChoices}>
              {tab => {
                const active = () => props.sheet.kind === tab.id
                return (
                  <button
                    type="button"
                    onClick={e => props.onSwitchTab(tab.id, e.metaKey || e.ctrlKey || e.shiftKey)}
                    title="点击切换；⌘+点击并排打开"
                    class={cn(
                      'h-7 shrink-0 cursor-pointer rounded-[7px] px-1.5 whitespace-nowrap text-xs font-medium transition-colors duration-[var(--duration-fast)] sm:px-2',
                      active() ? 'bg-inverse text-on-inverse' : 'text-muted hover:bg-hover hover:text-heading',
                    )}
                  >
                    {tab.label}
                  </button>
                )
              }}
            </For>
          </div>
        </Show>
      </div>

      {/* End pill: Split side-by-side & Close column */}
      <div class="pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-[10px] border border-separator-subtle bg-background/88 p-0.5 backdrop-blur-md">
        <div ref={splitRef} class="relative">
          <button
            type="button"
            aria-label="并排打开分栏"
            title="并排打开对照分栏"
            aria-expanded={toAriaBoolean(splitMenuOpen())}
            onClick={() => setSplitMenuOpen(v => !v)}
            class={cn(
              'inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-1.5 whitespace-nowrap text-xs font-medium transition-colors duration-[var(--duration-fast)] sm:px-2',
              splitMenuOpen() ? 'bg-chosen text-heading' : 'text-muted hover:bg-hover hover:text-heading',
            )}
          >
            <IconSplit class="size-3.5" />
            <span class="hidden lg:inline">分栏</span>
          </button>

          <Show when={splitMenuOpen()}>
            <div class="ribbon-item absolute top-9 right-0 z-40 flex w-36 flex-col gap-0.5 rounded-[10px] border border-separator bg-elevated p-1 shadow-sm dark:shadow-none">
              <div class="px-2 py-1 text-[11px] font-medium text-muted">并排新增</div>
              <For each={tabChoices}>
                {tab => (
                  <button
                    type="button"
                    onClick={() => {
                      setSplitMenuOpen(false)
                      props.onSplitSheet(tab.id)
                    }}
                    class="flex w-full cursor-pointer items-center justify-between rounded-[7px] px-2 py-1.5 text-start text-xs text-heading hover:bg-hover"
                  >
                    <span>{tab.label}</span>
                    <span class="text-[11px] text-muted">+</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>

        <button
          type="button"
          aria-label={props.totalColumns > 1 ? '关闭此分栏' : '退出当前课程'}
          title={
            props.totalColumns > 1
              ? '关闭此分栏'
              : (props.totalDesks ?? 1) > 1
                ? '退出当前课程并关闭此书桌（其余书桌保留）'
                : '退出课程并移出书桌'
          }
          onClick={() => props.onCloseColumn()}
          class="inline-flex size-7 cursor-pointer items-center justify-center rounded-[7px] text-muted transition-colors duration-[var(--duration-fast)] hover:bg-hover hover:text-heading"
        >
          <IconClose class="size-3.5" />
        </button>
      </div>
    </header>
  )
}
