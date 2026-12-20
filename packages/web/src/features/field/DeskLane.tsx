import type { StageRect } from '../../ui/stage.ts'
import type { DeskSummaryItem } from '../desk/deskTypes.ts'
import type { StagedTrayItem } from './fieldState.ts'
import { createMemo, For, Show } from 'solid-js'
import { IconClose, IconDesk, IconSplit } from '../../components/Icons.tsx'
import { Button } from '../../components/ui/Button.tsx'
import { RollingNumber } from '../../components/ui/RollingNumber.tsx'
import { cn } from '../../lib/cn.ts'
import { DeskNumberStrip } from '../desk/DeskNumberStrip.tsx'

export function DeskLane(props: {
  laneRest: StageRect
  viewportHeight: number
  desks: ReadonlyArray<DeskSummaryItem>
  showCourseBadge: boolean
  trayItems: ReadonlyArray<StagedTrayItem>
  onPreviewDesk: (deskId: string) => void
  onEnterDesk: (deskId?: string) => void
  onCloseDesk: (deskId: string) => void
  onOpenTrayOnDesk: () => void
  onRemoveTrayItem: (itemId: string) => void
  onClearTray: () => void
}) {
  const activeIndex = createMemo(() => props.desks.findIndex(d => d.active))

  return (
    <aside aria-label="书桌停靠区" class="pointer-events-none absolute top-0 right-0 z-30 h-full w-[52px]">
      <Show when={props.desks.length > 0}>
        <div
          style={{
            bottom: `${Math.max(12, Math.round(props.viewportHeight - props.laneRest.y + 10))}px`,
          }}
          class="desk-lane-dock pointer-events-auto absolute right-2.5 hidden flex-col items-end md:flex"
        >
          <div class="desk-lane-menu absolute right-0 bottom-full w-[228px] pb-1.5">
            <div class="flex flex-col gap-1.5 rounded-[12px] border border-separator bg-surface p-2 shadow-sm dark:shadow-none">
              <div class="flex items-center justify-between px-1 text-[11px] font-medium text-muted">
                <span>已开书桌</span>
                <RollingNumber value={props.desks.length} class="text-[11px] text-muted" />
              </div>
              <div class="relative flex flex-col gap-1">
                <Show when={activeIndex() >= 0}>
                  <span
                    aria-hidden="true"
                    style={{
                      transform: `translate3d(0, ${activeIndex() * 32}px, 0)`,
                    }}
                    class="pointer-events-none absolute inset-x-0 top-0 h-7 rounded-[7px] bg-chosen transition-transform duration-[var(--duration-panel)] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
                  />
                </Show>
                <For each={props.desks} keyed={desk => desk.id}>
                  {desk => (
                    <div
                      onPointerEnter={() => props.onPreviewDesk(desk().id)}
                      class={cn(
                        'group/desk-row relative z-10 flex h-7 items-center justify-between gap-1 rounded-[7px] px-1.5 text-xs transition-colors duration-[var(--duration-fast)]',
                        desk().active ? 'text-heading' : 'text-foreground hover:bg-hover',
                      )}
                    >
                      <button
                        type="button"
                        onFocus={() => props.onPreviewDesk(desk().id)}
                        onClick={() => props.onEnterDesk(desk().id)}
                        class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-start outline-none"
                      >
                        <span class="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-[4px] bg-inset px-1 text-[10px] font-semibold text-heading tabular-nums">
                          {desk().index}
                        </span>
                        <span class="min-w-0 flex-1 truncate font-medium">{desk().courseName || '课程'}</span>
                        <span class="shrink-0 text-[11px] text-muted">
                          {desk().tabLabel} · {desk().sheetCount}栏
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`关闭书桌 ${desk().index}：${desk().courseName}`}
                        onClick={() => props.onCloseDesk(desk().id)}
                        class="cursor-pointer rounded p-0.5 text-muted opacity-70 transition-opacity duration-[var(--duration-fast)] group-focus-within/desk-row:opacity-100 group-hover/desk-row:opacity-100 hover:text-heading focus-visible:opacity-100"
                      >
                        <IconClose class="size-3" />
                      </button>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </div>

          <div class="ribbon-item inline-flex items-center gap-0.5 rounded-[9px] border border-separator-subtle bg-background/90 px-1.5 py-1 backdrop-blur-md">
            <IconDesk class="mr-0.5 size-3.5 shrink-0 text-muted" />
            <span class="mr-0.5 text-[11px] font-medium whitespace-nowrap text-muted">书桌</span>
            <DeskNumberStrip
              desks={props.desks}
              buttonAriaPrefix="进入书桌"
              onPreviewDesk={props.onPreviewDesk}
              onSelectDesk={id => props.onEnterDesk(id)}
            />
          </div>
        </div>
      </Show>

      <Show when={props.trayItems.length > 0}>
        <div
          style={{
            top: `${Math.round(props.laneRest.y + props.laneRest.h + 18)}px`,
          }}
          class="group/tray pointer-events-auto absolute right-0 hidden md:block"
        >
          <div class="w-[228px] translate-x-[186px] rounded-l-[12px] border border-r-0 border-separator bg-surface p-2 transition-transform duration-[var(--duration-panel)] ease-[cubic-bezier(0.22,1,0.36,1)] group-focus-within/tray:translate-x-0 group-hover/tray:translate-x-0 motion-reduce:transition-none">
            <div class="mb-1.5 flex items-center justify-between gap-2 px-1">
              <div class="flex items-center gap-1.5 text-xs font-medium text-heading">
                <IconSplit class="size-3.5 text-accent" />
                <span>暂存待上桌</span>
                <RollingNumber value={props.trayItems.length} class="text-[11px] text-muted" />
              </div>
              <button
                type="button"
                onClick={() => props.onClearTray()}
                class="cursor-pointer text-[11px] text-muted hover:text-heading"
              >
                清空
              </button>
            </div>

            <div class="flex flex-col gap-1">
              <For each={props.trayItems}>
                {item => (
                  <div class="flex items-center justify-between gap-1 rounded-[7px] px-1.5 py-1 text-xs text-foreground hover:bg-hover">
                    <div class="flex min-w-0 flex-1 items-center gap-1.5">
                      <span class="min-w-0 flex-1 truncate">{item.title}</span>
                      <Show when={props.showCourseBadge && item.courseName !== ''}>
                        <span class="max-w-[72px] shrink-0 truncate rounded bg-inset px-1 py-0.5 text-[10px] text-muted">
                          {item.courseName}
                        </span>
                      </Show>
                    </div>
                    <button
                      type="button"
                      aria-label={`移出暂存 ${item.title}`}
                      onClick={() => props.onRemoveTrayItem(item.id)}
                      class="cursor-pointer rounded p-0.5 text-muted hover:text-heading"
                    >
                      <IconClose class="size-3" />
                    </button>
                  </div>
                )}
              </For>
            </div>

            <Button
              size="sm"
              variant="primary"
              class="mt-2 w-full justify-center"
              onClick={() => props.onOpenTrayOnDesk()}
            >
              <span>并排打开 {props.trayItems.length} 栏</span>
            </Button>
          </div>
        </div>
      </Show>
    </aside>
  )
}
