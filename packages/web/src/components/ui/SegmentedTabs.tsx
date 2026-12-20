import type { JSX } from '@solidjs/web'
import { createEffect, createSignal, For, onCleanup, onSettled } from 'solid-js'
import { toAriaBoolean } from '../../lib/aria.ts'

export interface TabOption<T extends string> {
  id: T
  label: string
}

export function SegmentedTabs<T extends string>(props: {
  items: ReadonlyArray<TabOption<T>>
  value: T
  onChange: (id: T) => void
  ariaLabel: string
  role?: 'tablist' | 'group' | undefined
  class?: JSX.ClassValue
}) {
  let trackRef: HTMLDivElement | undefined
  const buttonRefs = new Map<string, HTMLButtonElement>()
  const [thumb, setThumb] = createSignal<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  })
  const [animated, setAnimated] = createSignal(false)

  const isTablist = () => (props.role ?? 'tablist') === 'tablist'

  function measureThumb() {
    const activeEl = buttonRefs.get(props.value)
    if (!activeEl || activeEl.offsetWidth <= 0) {
      return
    }
    setThumb({ left: activeEl.offsetLeft, width: activeEl.offsetWidth, ready: true })
  }

  onSettled(() => {
    measureThumb()
    const rafId = requestAnimationFrame(() => setAnimated(true))
    let ro: ResizeObserver | undefined
    if (trackRef && typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => measureThumb())
      ro.observe(trackRef)
    }
    return () => {
      cancelAnimationFrame(rafId)
      ro?.disconnect()
    }
  })

  createEffect(
    () => [props.value, props.items] as const,
    ([currentValue]) => {
      queueMicrotask(() => {
        measureThumb()
        const activeEl = buttonRefs.get(currentValue)
        if (trackRef && activeEl && trackRef.scrollWidth > trackRef.clientWidth) {
          activeEl.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
        }
      })
    },
  )

  return (
    <div
      ref={trackRef}
      role={props.role ?? 'tablist'}
      aria-label={props.ariaLabel}
      class={[
        'relative inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg bg-inset p-0.5',
        props.class,
      ]}
    >
      <span
        aria-hidden="true"
        class={[
          'pointer-events-none absolute top-0.5 bottom-0.5 left-0 rounded-[6px] bg-inverse motion-reduce:transition-none',
          animated() && thumb().ready
            ? 'transition-[transform,width] duration-[var(--duration-moderate)] ease-[cubic-bezier(0.23,1,0.32,1)]'
            : '',
          !thumb().ready && 'opacity-0',
        ]}
        style={thumb().ready ? { width: `${thumb().width}px`, transform: `translateX(${thumb().left}px)` } : undefined}
      />
      <For each={props.items}>
        {item => {
          const active = () => props.value === item.id
          onCleanup(() => buttonRefs.delete(item.id))
          return (
            <button
              ref={el => {
                buttonRefs.set(item.id, el)
              }}
              type="button"
              role={isTablist() ? 'tab' : undefined}
              id={isTablist() ? `tab-${item.id}` : undefined}
              aria-selected={isTablist() ? toAriaBoolean(active()) : undefined}
              aria-pressed={!isTablist() ? toAriaBoolean(active()) : undefined}
              onClick={() => props.onChange(item.id)}
              class={[
                'hit-40 relative z-1 inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] px-2.5 text-xs whitespace-nowrap transition-colors duration-[var(--duration-fast)] outline-none select-none focus-visible:ring-2 focus-visible:ring-accent/55',
                active()
                  ? ['font-medium text-on-inverse', !thumb().ready && 'bg-inverse']
                  : 'text-muted hover:text-heading',
              ]}
            >
              <span class="grid">
                <span class="col-start-1 row-start-1">{item.label}</span>
                <span class="invisible col-start-1 row-start-1 font-medium" aria-hidden="true">
                  {item.label}
                </span>
              </span>
            </button>
          )
        }}
      </For>
    </div>
  )
}
