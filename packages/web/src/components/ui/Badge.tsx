import type { JSX } from '@solidjs/web'
import type { ParentProps } from 'solid-js'

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

const tones: Record<BadgeTone, string> = {
  neutral: 'bg-tag text-muted',
  accent: 'bg-accent-soft text-accent-soft-foreground',
  success: 'bg-success-soft text-success-soft-foreground',
  warning: 'bg-warning-soft text-warning-soft-foreground',
  danger: 'bg-danger-soft text-danger-soft-foreground',
}

export function Badge(
  props: ParentProps<{ tone?: BadgeTone | undefined; title?: string | undefined; class?: JSX.ClassValue }>,
) {
  return (
    <span
      title={props.title}
      class={[
        'inline-flex max-w-full items-center gap-1 truncate rounded-[5px] px-1.5 py-0.5 text-[11px] leading-4 font-medium tabular-nums',
        tones[props.tone ?? 'neutral'],
        props.class,
      ]}
    >
      {props.children}
    </span>
  )
}

export function NoticeBanner(props: ParentProps<{ tone: 'danger' | 'success'; class?: JSX.ClassValue }>) {
  return (
    <div
      class={[
        'rounded-lg border px-3 py-2 text-xs',
        props.tone === 'success'
          ? 'border-success/30 bg-success-soft text-success-soft-foreground'
          : 'border-danger/30 bg-danger-soft text-danger-soft-foreground',
        props.class,
      ]}
    >
      {props.children}
    </div>
  )
}
