import type { JSX } from '@solidjs/web'
import { Show } from 'solid-js'

export function ProgressRing(props: {
  progress: number
  size?: number | undefined
  strokeWidth?: number | undefined
  label: string
  class?: JSX.ClassValue
}) {
  const clamped = () => Math.max(0, Math.min(1, props.progress))
  const size = () => props.size ?? 16
  const strokeWidth = () => props.strokeWidth ?? 2
  const radius = () => (size() - strokeWidth()) / 2
  const center = () => size() / 2
  const circumference = () => 2 * Math.PI * radius()
  const dashOffset = () => circumference() * (1 - clamped())
  const complete = () => clamped() >= 1
  const inner = () => Math.max(1, radius() - strokeWidth())

  return (
    <svg
      role="img"
      aria-label={props.label}
      width={size()}
      height={size()}
      viewBox={`0 0 ${size()} ${size()}`}
      class={['shrink-0', props.class]}
    >
      <circle
        cx={center()}
        cy={center()}
        r={radius()}
        fill="none"
        stroke="var(--color-separator)"
        stroke-width={strokeWidth()}
      />
      <Show when={clamped() > 0}>
        <circle
          cx={center()}
          cy={center()}
          r={radius()}
          fill="none"
          stroke={complete() ? 'var(--color-success)' : 'var(--color-accent)'}
          stroke-width={strokeWidth()}
          stroke-linecap="round"
          stroke-dasharray={`${circumference()}`}
          stroke-dashoffset={`${dashOffset()}`}
          transform={`rotate(-90 ${center()} ${center()})`}
        />
      </Show>
      <Show when={complete()}>
        <path
          d={`M ${center() - inner() * 0.55} ${center() + inner() * 0.02} L ${center() - inner() * 0.12} ${center() + inner() * 0.45} L ${center() + inner() * 0.6} ${center() - inner() * 0.4}`}
          fill="none"
          stroke="var(--color-success)"
          stroke-width={strokeWidth() * 0.9}
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </Show>
    </svg>
  )
}
