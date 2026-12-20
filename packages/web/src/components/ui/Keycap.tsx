import type { JSX } from '@solidjs/web'

export function Keycap(props: { keys: string; class?: JSX.ClassValue }) {
  return (
    <kbd
      class={[
        'inline-flex h-[19px] shrink-0 items-center justify-center rounded-[5px] border border-separator-subtle bg-inset px-1.5 font-sans text-[10.5px] leading-none font-medium text-muted tabular-nums select-none',
        props.class,
      ]}
    >
      {props.keys}
    </kbd>
  )
}
