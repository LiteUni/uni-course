import type { AriaTriState } from '../../lib/aria.ts'
import type { JSX } from '@solidjs/web'
import { toAriaTriState } from '../../lib/aria.ts'
import { InkCheck } from './InkMarks.tsx'

export interface CheckboxProps {
  id?: string | undefined
  checked: AriaTriState
  disabled?: boolean | undefined
  'aria-label'?: string | undefined
  'aria-labelledby'?: string | undefined
  title?: string | undefined
  class?: JSX.ClassValue
  onChange?: ((checked: boolean) => void) | undefined
  onClick?: JSX.EventHandler<HTMLButtonElement, MouseEvent> | undefined
}

export function Checkbox(props: CheckboxProps) {
  const isChecked = () => props.checked === true || props.checked === 'true'

  function handleClick(event: Parameters<JSX.EventHandler<HTMLButtonElement, MouseEvent>>[0]) {
    props.onClick?.(event)
    props.onChange?.(!isChecked())
  }

  return (
    <button
      id={props.id}
      type="button"
      role="checkbox"
      disabled={props.disabled}
      aria-checked={toAriaTriState(props.checked) ?? 'false'}
      aria-label={props['aria-label']}
      aria-labelledby={props['aria-labelledby']}
      title={props.title}
      onClick={handleClick}
      class={[
        'hit-40 relative flex size-[18px] shrink-0 cursor-pointer items-center justify-center rounded-[5px] border transition-colors duration-[var(--duration-fast)] outline-none focus-visible:ring-2 focus-visible:ring-accent/55 disabled:cursor-not-allowed disabled:opacity-45',
        isChecked()
          ? 'border-accent bg-accent-soft text-accent-soft-foreground'
          : 'border-separator bg-inset text-transparent hover:border-heading/45',
        props.class,
      ]}
    >
      <InkCheck checked={isChecked()} />
    </button>
  )
}
