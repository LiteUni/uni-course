import type { JSX } from '@solidjs/web'
import { createUniqueId, Show } from 'solid-js'
import { IconUpload } from '../Icons.tsx'

export interface FileDropTriggerProps {
  id?: string | undefined
  fileName?: string | undefined
  placeholder: string
  accept?: string | undefined
  disabled?: boolean | undefined
  size?: 'sm' | 'md' | undefined
  icon?: JSX.Element | undefined
  'aria-label'?: string | undefined
  class?: JSX.ClassValue
  onFileChange: (file: File | undefined) => void
}

export function FileDropTrigger(props: FileDropTriggerProps) {
  const generatedId = createUniqueId()
  const inputId = () => props.id ?? generatedId
  const isCompact = () => props.size === 'sm'
  const hasFile = () => props.fileName !== undefined && props.fileName.length > 0
  const iconNode = () => (props.icon !== undefined ? props.icon : <IconUpload class="size-3.5 shrink-0" />)

  return (
    <label
      for={inputId()}
      class={[
        'relative cursor-pointer items-center gap-2 border border-dashed border-separator text-xs transition-colors duration-[var(--duration-fast)] select-none focus-within:ring-2 focus-within:ring-accent/55',
        isCompact()
          ? 'hit-40 inline-flex h-7 max-w-full rounded-[7px] bg-surface px-2.5 font-medium'
          : 'flex min-h-9 w-full min-w-0 justify-between rounded-lg bg-inset/50 px-3 py-1.5',
        props.disabled === true ? 'cursor-not-allowed opacity-45' : 'hover:border-accent hover:text-heading',
        hasFile() ? 'text-heading' : 'text-muted',
        props.class,
      ]}
    >
      <Show when={isCompact()}>{iconNode()}</Show>
      <span class={['min-w-0 truncate', isCompact() ? 'flex-initial' : 'flex-1']}>
        {hasFile() ? props.fileName : props.placeholder}
      </span>
      <Show when={!isCompact()}>{iconNode()}</Show>
      <input
        id={inputId()}
        type="file"
        accept={props.accept}
        disabled={props.disabled}
        aria-label={props['aria-label']}
        class="sr-only"
        onChange={e => props.onFileChange(e.currentTarget.files?.[0])}
      />
    </label>
  )
}
