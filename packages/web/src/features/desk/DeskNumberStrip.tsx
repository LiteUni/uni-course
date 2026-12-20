import type { DeskSummaryItem } from './deskTypes.ts'
import { createMemo, For, Show } from 'solid-js'
import { cn } from '../../lib/cn.ts'

export function DeskNumberStrip(props: {
  desks: ReadonlyArray<DeskSummaryItem>
  buttonAriaPrefix: string
  markCurrent?: boolean
  onSelectDesk: (deskId: string) => void
  onPreviewDesk?: (deskId: string) => void
}) {
  const activeIndex = createMemo(() => props.desks.findIndex(d => d.active))

  return (
    <div class="relative inline-flex items-center gap-0.5">
      <Show when={activeIndex() >= 0}>
        <span
          aria-hidden="true"
          style={{
            transform: `translate3d(${activeIndex() * 22}px, 0, 0)`,
          }}
          class="pointer-events-none absolute top-0 left-0 size-5 rounded-[5px] bg-inverse transition-transform duration-[var(--duration-panel)] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
        />
      </Show>
      <For each={props.desks} keyed={desk => desk.id}>
        {desk => (
          <button
            type="button"
            aria-label={`${props.buttonAriaPrefix} ${desk().index}：${desk().courseName} · ${desk().tabLabel}`}
            aria-current={props.markCurrent && desk().active ? 'page' : undefined}
            title={`书桌 ${desk().index} · ${desk().courseName} (${desk().tabLabel})`}
            onPointerEnter={() => props.onPreviewDesk?.(desk().id)}
            onFocus={() => props.onPreviewDesk?.(desk().id)}
            onClick={() => props.onSelectDesk(desk().id)}
            class={cn(
              'ribbon-item relative z-10 inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[11px] font-medium tabular-nums',
              desk().active ? 'text-on-inverse' : 'text-muted hover:bg-hover hover:text-heading',
            )}
          >
            {desk().index}
          </button>
        )}
      </For>
    </div>
  )
}
