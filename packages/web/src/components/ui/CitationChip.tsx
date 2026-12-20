import type { JSX } from '@solidjs/web'
import type { ParentProps } from 'solid-js'

export type CitationChipProps = ParentProps<{
  label?: string | undefined
  kind?: 'page' | 'media' | 'problem' | undefined
  disabled?: boolean | undefined
  title?: string | undefined
  'aria-label'?: string | undefined
  class?: JSX.ClassValue
  onClick?: JSX.EventHandler<HTMLButtonElement, MouseEvent> | undefined
}>

export function CitationChip(props: CitationChipProps) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      title={props.title}
      aria-label={props['aria-label']}
      data-cite-kind={props.kind}
      onClick={e => props.onClick?.(e)}
      class={['cite-chip', props.class]}
    >
      {props.children ?? props.label}
    </button>
  )
}
