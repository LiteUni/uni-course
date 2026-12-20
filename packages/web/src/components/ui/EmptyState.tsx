import type { JSX } from '@solidjs/web'
import type { ParentProps } from 'solid-js'
import { Show } from 'solid-js'

export type EmptyStateProps = ParentProps<{
  title?: JSX.Element | undefined
  description?: JSX.Element | undefined
  actions?: JSX.Element | undefined
  align?: 'center' | 'start' | undefined
  density?: 'compact' | 'regular' | undefined
  surface?: 'transparent' | 'surface' | undefined
  style?: JSX.CSSProperties | string | undefined
  class?: JSX.ClassValue
}>

export function EmptyState(props: EmptyStateProps) {
  const hasSeparateDescription = () => props.description !== undefined || props.children !== undefined

  return (
    <div
      style={props.style}
      class={[
        'flex flex-col rounded-[11px] border border-dashed border-separator text-sm text-muted',
        props.align === 'start' ? 'items-start text-start' : 'items-center text-center',
        props.density === 'compact' ? 'gap-2 px-5 py-6' : 'gap-2.5 px-5 py-8',
        props.surface === 'surface' && 'bg-surface',
        props.class,
      ]}
    >
      <Show when={props.title}>
        <p class={hasSeparateDescription() ? 'text-sm font-medium text-heading' : 'text-sm text-muted'}>
          {props.title}
        </p>
      </Show>
      <Show when={props.description}>
        <p class={props.title !== undefined ? 'text-xs leading-5 text-muted' : 'text-sm text-muted'}>
          {props.description}
        </p>
      </Show>
      <Show when={props.children}>{props.children}</Show>
      <Show when={props.actions}>
        <div class="flex flex-wrap items-center gap-2 pt-0.5">{props.actions}</div>
      </Show>
    </div>
  )
}
