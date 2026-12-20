import type { JSX } from '@solidjs/web'
import { createMemo, For, Show } from 'solid-js'

const digitTrack = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'] as const

export function RollingNumber(props: { value: number; class?: JSX.ClassValue }) {
  const formatted = createMemo(() => Math.max(0, Math.round(props.value)).toLocaleString('en-US'))
  const tokens = createMemo(() => formatted().split(''))

  return (
    <span class={['inline-flex items-center tabular-nums', props.class]}>
      <span class="sr-only">{formatted()}</span>
      <span aria-hidden="true" class="inline-flex items-center leading-none">
        <For each={tokens()} keyed={false}>
          {token => (
            <Show
              when={!Number.isNaN(Number(token()))}
              fallback={<span class="inline-block leading-none">{token()}</span>}
            >
              <span class="relative inline-block h-[1.2em] w-[0.62em] overflow-hidden align-middle">
                <span
                  style={{
                    transform: `translate3d(0, ${(-Number(token()) * 1.2).toFixed(2)}em, 0)`,
                  }}
                  class="flex flex-col items-center leading-none transition-transform duration-[var(--duration-panel)] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
                >
                  <For each={digitTrack}>
                    {d => (
                      <span class="flex h-[1.2em] w-full shrink-0 items-center justify-center leading-none">{d}</span>
                    )}
                  </For>
                </span>
              </span>
            </Show>
          )}
        </For>
      </span>
    </span>
  )
}
