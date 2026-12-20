import type { JSX } from '@solidjs/web'

export function Wordmark(props: { class?: JSX.ClassValue }) {
  return (
    <span class={['inline-flex items-baseline font-bold tracking-[-0.025em] text-heading select-none', props.class]}>
      <span>UniCourse</span>
      <span class="text-accent" aria-hidden="true">
        .
      </span>
    </span>
  )
}
