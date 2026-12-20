import type { JSX } from '@solidjs/web'
import type { ParentProps } from 'solid-js'
import { Show } from 'solid-js'
import { IconClose } from '../Icons.tsx'

export type FilterPillProps = ParentProps<{
  active?: boolean | undefined
  tone?: 'neutral' | 'accent' | undefined
  removable?: boolean | undefined
  removeLabel?: string | undefined
  disabled?: boolean | undefined
  title?: string | undefined
  'aria-label'?: string | undefined
  class?: JSX.ClassValue
  onClick?: JSX.EventHandler<HTMLButtonElement, MouseEvent> | undefined
}>

export function FilterPill(props: FilterPillProps) {
  const isActive = () => props.active === true
  const hasRemoveAffordance = () => props.removable === true || props.removeLabel !== undefined

  return (
    <button
      type="button"
      disabled={props.disabled}
      title={props.title}
      aria-label={props['aria-label']}
      aria-pressed={!hasRemoveAffordance() ? (isActive() ? 'true' : 'false') : undefined}
      onClick={e => props.onClick?.(e)}
      class={[
        'hit-40 relative inline-flex h-7 max-w-full cursor-pointer items-center gap-1 rounded-[6px] border px-2.5 text-xs transition-colors duration-[var(--duration-fast)] outline-none select-none focus-visible:ring-2 focus-visible:ring-accent/55 disabled:cursor-not-allowed disabled:opacity-45',
        isActive()
          ? props.tone === 'accent'
            ? 'border-accent/35 bg-accent-soft font-medium text-accent-soft-foreground hover:opacity-90'
            : 'border-accent/40 bg-chosen font-medium text-heading'
          : 'border-separator-subtle bg-surface text-muted hover:bg-hover hover:text-heading',
        props.class,
      ]}
    >
      <span class="min-w-0 truncate">{props.children}</span>
      <Show when={hasRemoveAffordance()}>
        <IconClose class="size-3 shrink-0 opacity-75" />
        <Show when={props.removeLabel}>
          <span class="sr-only">{props.removeLabel}</span>
        </Show>
      </Show>
    </button>
  )
}
