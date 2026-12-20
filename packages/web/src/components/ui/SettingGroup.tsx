import type { AccentFamily } from '../../ui/theme.ts'
import type { ParentProps } from 'solid-js'
import { For, Show } from 'solid-js'
import { accentOptions } from '../../ui/theme.ts'
import { InkRing } from './InkMarks.tsx'

export function SettingSection(props: ParentProps<{ title: string }>) {
  return (
    <section class="flex shrink-0 flex-col gap-1.5">
      <h2 class="px-0.5 text-xs font-semibold text-heading">{props.title}</h2>
      <div class="divide-y divide-separator-subtle overflow-hidden rounded-[11px] border border-separator-subtle bg-surface">
        {props.children}
      </div>
    </section>
  )
}

export function SettingRow(
  props: ParentProps<{
    label: string
    for?: string | undefined
    vertical?: boolean | undefined
  }>,
) {
  return (
    <div
      class={[
        'min-w-0 px-3.5 py-2.5',
        props.vertical === true ? 'flex flex-col gap-1.5' : 'flex items-center justify-between gap-4',
      ]}
    >
      <div class="min-w-0">
        <Show when={props.for} fallback={<span class="block text-[13px] font-medium text-heading">{props.label}</span>}>
          {forId => (
            <label for={forId()} class="block text-[13px] font-medium text-heading">
              {props.label}
            </label>
          )}
        </Show>
      </div>
      <div class={props.vertical === true ? 'min-w-0' : 'shrink-0'}>{props.children}</div>
    </div>
  )
}

export function AccentSwatches(props: { value: AccentFamily; onChange: (next: AccentFamily) => void }) {
  return (
    <div role="radiogroup" aria-label="强调色" class="flex items-center gap-2.5">
      <For each={accentOptions}>
        {(opt, idx) => {
          const selected = () => props.value === opt.id
          return (
            <button
              type="button"
              role="radio"
              aria-checked={selected() ? 'true' : 'false'}
              aria-label={opt.label}
              title={opt.label}
              onClick={() => props.onChange(opt.id)}
              class="hit-40 relative flex size-7 cursor-pointer items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span
                style={{
                  '--swatch-light': opt.swatchLight,
                  '--swatch-dark': opt.swatchDark,
                  'background-color': 'light-dark(var(--swatch-light), var(--swatch-dark))',
                }}
                class={[
                  'size-5 rounded-full transition-transform duration-[var(--duration-fast)]',
                  selected() ? 'scale-105' : 'opacity-85 hover:scale-105 hover:opacity-100',
                ]}
              />
              <Show when={selected()}>
                <InkRing
                  seed={1.9 + idx() * 2.1}
                  width={28}
                  height={28}
                  strokeWidth={1.6}
                  class="absolute inset-0 text-heading"
                />
              </Show>
            </button>
          )
        }}
      </For>
    </div>
  )
}
