import type { JSX } from '@solidjs/web'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { lerp, smoothstep } from '../../ui/spring.ts'

export interface PageRailItem {
  id: string
  number?: string | undefined
  label: string
}

const waveReachPx = 56

export function PageRail(props: {
  items: ReadonlyArray<PageRailItem>
  activeId?: string | undefined
  onSelect: (id: string) => void
  class?: JSX.ClassValue
}) {
  let navRef: HTMLElement | undefined
  const [pointerY, setPointerY] = createSignal<number | null>(null)
  const [hoveredIndex, setHoveredIndex] = createSignal<number | null>(null)

  let moveRafId: number | null = null
  let pendingClientY: number | null = null

  function cancelMoveFrame() {
    if (moveRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(moveRafId)
    }
    moveRafId = null
    pendingClientY = null
  }

  onSettled(() => cancelMoveFrame)

  function applyPointerClientY(clientY: number) {
    if (!navRef) {
      return
    }
    const rect = navRef.getBoundingClientRect()
    const localY = clientY - rect.top
    setPointerY(localY)
    const count = props.items.length
    if (count > 0 && rect.height > 0) {
      const step = rect.height / count
      const idx = Math.max(0, Math.min(count - 1, Math.floor(localY / step)))
      setHoveredIndex(idx)
    }
  }

  function handlePointerMove(event: PointerEvent) {
    pendingClientY = event.clientY
    if (typeof requestAnimationFrame !== 'function') {
      applyPointerClientY(pendingClientY)
      return
    }
    if (moveRafId !== null) {
      return
    }
    moveRafId = requestAnimationFrame(() => {
      moveRafId = null
      const y = pendingClientY
      pendingClientY = null
      if (y !== null) {
        applyPointerClientY(y)
      }
    })
  }

  function handlePointerLeave() {
    cancelMoveFrame()
    setPointerY(null)
    setHoveredIndex(null)
  }

  const tickMetrics = createMemo(() => {
    const py = pointerY()
    const count = props.items.length
    const navH = navRef !== undefined && navRef.clientHeight > 0 ? navRef.clientHeight : count * 14
    const step = count > 0 ? navH / count : 14
    return props.items.map((item, idx) => {
      const active = props.activeId === item.id
      const centerY = step * (idx + 0.5)
      const wave = py === null ? 0 : smoothstep(Math.max(0, 1 - Math.abs(py - centerY) / waveReachPx))
      const baseW = active ? 13 : 6
      const widthPx = lerp(baseW, 21, wave)
      return { wave, widthPx, centerY, active }
    })
  })

  const hoveredItem = createMemo(() => {
    const idx = hoveredIndex()
    if (idx === null) {
      return null
    }
    const item = props.items[idx]
    if (!item) {
      return null
    }
    const metric = tickMetrics()[idx]
    return { item, y: metric?.centerY ?? idx * 14 }
  })

  return (
    <nav
      ref={navRef}
      aria-label="章节标尺"
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      class={['relative flex flex-col items-start gap-0.5 select-none', props.class]}
    >
      <For each={props.items}>
        {(item, idx) => {
          const metric = () => tickMetrics()[idx()]!
          return (
            <button
              type="button"
              onClick={() => props.onSelect(item.id)}
              onFocus={() => setHoveredIndex(idx())}
              onBlur={() => setHoveredIndex(prev => (prev === idx() ? null : prev))}
              aria-current={metric().active ? 'location' : undefined}
              aria-label={`跳至 ${item.number !== undefined ? `${item.number} ` : ''}${item.label}`}
              class="relative flex h-3.5 w-8 cursor-pointer items-center outline-none focus-visible:ring-1 focus-visible:ring-accent/60"
            >
              <span
                style={{
                  width: `${metric().widthPx.toFixed(1)}px`,
                }}
                class={[
                  'h-[2px] rounded-full transition-[width,background-color] duration-[var(--duration-fast)]',
                  metric().active || metric().wave > 0.35 ? 'bg-heading' : 'bg-separator',
                ]}
              />
            </button>
          )
        }}
      </For>

      <Show when={hoveredItem()}>
        {hovered => (
          <div
            aria-hidden="true"
            style={{
              transform: `translate3d(0, ${Math.max(0, hovered().y - 14)}px, 0)`,
            }}
            class="pointer-events-none absolute top-0 left-7 z-30 inline-flex items-center gap-1.5 rounded-[10px] border border-separator bg-elevated px-2.5 py-1 text-xs whitespace-nowrap text-heading transition-transform duration-[var(--duration-fast)] ease-[cubic-bezier(0.22,1,0.36,1)]"
          >
            <Show when={hovered().item.number !== undefined && hovered().item.number !== ''}>
              <span class="font-mono text-[11px] text-accent tabular-nums">{hovered().item.number}</span>
            </Show>
            <span class="max-w-48 truncate font-medium">{hovered().item.label}</span>
          </div>
        )}
      </Show>
    </nav>
  )
}
