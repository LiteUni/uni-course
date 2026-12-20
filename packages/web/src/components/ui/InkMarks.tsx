import type { JSX } from '@solidjs/web'
import { createMemo } from 'solid-js'

// Multi-sine deterministic waver matching Incipit's seeded hand-drawn ink paths
function wobble(seed: number, t: number): number {
  return (
    0.55 * Math.sin(t * 1.7 + seed * 2.3) + 0.3 * Math.sin(t * 3.9 + seed * 5.1) + 0.15 * Math.sin(t * 7.3 + seed * 1.3)
  )
}

function buildInkRingPath(seed: number, w: number, h: number, strokeWidth: number): string {
  const steps = 96
  const turn = 1.08
  const cx = w / 2
  const cy = h / 2
  const rx = Math.max(4, w / 2 - strokeWidth * 1.2)
  const ry = Math.max(4, h / 2 - strokeWidth * 1.2)
  const ratio = Math.max(w, h) / Math.max(1, Math.min(w, h))
  const n = Math.max(w, h) < 34 ? 2 : 4 + 2 * Math.min(1, Math.max(0, (ratio - 1) / 2))
  const start = -2.4 + 0.15 * wobble(seed, 0)
  const exp = 2 / n
  const commands: string[] = []

  for (let i = 0; i <= steps; i++) {
    const u = i / steps
    const a = start + u * turn * Math.PI * 2
    const c = Math.cos(a)
    const s = Math.sin(a)
    const ex = Math.sign(c) * Math.abs(c) ** exp
    const ey = Math.sign(s) * Math.abs(s) ** exp
    const grow = 1 + 0.012 * wobble(seed, u * 6) + 0.03 * u
    const px = cx + (rx * grow + strokeWidth * 0.45 * wobble(seed + 7, u * 5)) * ex
    const py = cy + (ry * grow + strokeWidth * 0.55 * wobble(seed + 3, u * 4)) * ey
    commands.push(`${i === 0 ? 'M' : 'L'}${px.toFixed(2)},${py.toFixed(2)}`)
  }
  return commands.join(' ')
}

export function InkRing(props: {
  seed?: number | undefined
  drawn?: boolean | undefined
  strokeWidth?: number | undefined
  width?: number | undefined
  height?: number | undefined
  class?: JSX.ClassValue
}) {
  const w = () => props.width ?? 36
  const h = () => props.height ?? 36
  const strokeWidth = () => props.strokeWidth ?? 1.8
  const pathData = createMemo(() => buildInkRingPath(props.seed ?? 3.7, w(), h(), strokeWidth()))

  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${w()} ${h()}`}
      class={['pointer-events-none shrink-0 overflow-visible', props.class]}
    >
      <path
        d={pathData()}
        fill="none"
        stroke="currentColor"
        stroke-width={strokeWidth()}
        stroke-linecap="round"
        stroke-linejoin="round"
        pathLength="1"
        class={['ink-stroke', props.drawn === false ? 'opacity-0' : 'opacity-100']}
        style={{
          'stroke-dasharray': '1',
          'stroke-dashoffset': props.drawn === false ? '1' : '0',
        }}
      />
    </svg>
  )
}

export function InkCheck(props: { checked: boolean; class?: JSX.ClassValue }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" class={['size-3.5 shrink-0', props.class]}>
      <path
        d="M 2 8.8 Q 4.8 10.9 6.4 13.8 Q 9.3 6.4 14.7 1.9"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        pathLength="1"
        class="ink-stroke"
        style={{
          'stroke-dasharray': '1',
          'stroke-dashoffset': props.checked ? '0' : '1',
          opacity: props.checked ? 1 : 0,
        }}
      />
    </svg>
  )
}

export function InkStar(props: { class?: JSX.ClassValue }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor" class={['size-3.5 shrink-0', props.class]}>
      <path d="M8 1 Q9.5 6.5 15 8 Q9.5 9.5 8 15 Q6.5 9.5 1 8 Q6.5 6.5 8 1 Z" />
    </svg>
  )
}
