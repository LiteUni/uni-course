import type { AriaBooleanish, AriaTriState } from '../../lib/aria.ts'
import type { JSX } from '@solidjs/web'
import type { ParentProps } from 'solid-js'
import { toAriaBoolean, toAriaTriState } from '../../lib/aria.ts'

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'chosen' | 'accent-soft' | 'danger'
export type ButtonSize = 'sm' | 'md'

const variants: Record<ButtonVariant, string> = {
  primary: 'bg-inverse text-on-inverse hover:opacity-90 active:opacity-80 disabled:opacity-40',
  secondary:
    'border border-separator bg-inset text-heading hover:bg-inset-hover active:bg-inset-pressed disabled:opacity-40',
  outline:
    'border border-separator-subtle bg-transparent text-foreground hover:bg-hover hover:text-heading active:bg-pressed disabled:opacity-40',
  ghost: 'bg-transparent text-muted hover:bg-hover hover:text-heading active:bg-pressed disabled:opacity-40',
  chosen: 'bg-chosen text-heading hover:opacity-90 active:opacity-80 disabled:opacity-40',
  'accent-soft': 'bg-accent-soft text-accent-soft-foreground hover:opacity-90 active:opacity-80 disabled:opacity-40',
  danger: 'border border-danger/30 bg-danger-soft text-danger-soft-foreground hover:opacity-90 disabled:opacity-40',
}

const sizes: Record<ButtonSize, string> = {
  sm: 'hit-40 h-7 gap-1.5 rounded-[7px] px-2.5 text-xs',
  md: 'hit-40 h-8 gap-1.5 rounded-lg px-3 text-[13px]',
}

export function Button(
  props: ParentProps<{
    ref?: HTMLButtonElement | ((el: HTMLButtonElement) => void) | undefined
    variant?: ButtonVariant | undefined
    size?: ButtonSize | undefined
    type?: 'button' | 'submit' | 'reset' | undefined
    disabled?: boolean | undefined
    'aria-pressed'?: AriaTriState | undefined
    'aria-expanded'?: AriaBooleanish | undefined
    'aria-label'?: string | undefined
    title?: string | undefined
    class?: JSX.ClassValue
    onClick?: JSX.EventHandler<HTMLButtonElement, MouseEvent> | undefined
  }>,
) {
  return (
    <button
      ref={props.ref}
      type={props.type ?? 'button'}
      disabled={props.disabled}
      aria-pressed={toAriaTriState(props['aria-pressed'])}
      aria-expanded={toAriaBoolean(props['aria-expanded'])}
      aria-label={props['aria-label']}
      title={props.title}
      onClick={e => props.onClick?.(e)}
      class={[
        'relative inline-flex shrink-0 cursor-pointer items-center justify-center font-medium whitespace-nowrap transition-colors duration-[var(--duration-fast)] outline-none select-none focus-visible:ring-2 focus-visible:ring-accent/55 disabled:cursor-not-allowed',
        sizes[props.size ?? 'md'],
        variants[props.variant ?? 'secondary'],
        props.class,
      ]}
    >
      {props.children}
    </button>
  )
}

export function IconButton(
  props: ParentProps<{
    ref?: HTMLButtonElement | ((el: HTMLButtonElement) => void) | undefined
    label: string
    variant?: 'ghost' | 'secondary' | undefined
    size?: ButtonSize | undefined
    active?: boolean | undefined
    disabled?: boolean | undefined
    'aria-expanded'?: AriaBooleanish | undefined
    class?: JSX.ClassValue
    onClick?: JSX.EventHandler<HTMLButtonElement, MouseEvent> | undefined
  }>,
) {
  return (
    <button
      ref={props.ref}
      type="button"
      aria-label={props.label}
      title={props.label}
      disabled={props.disabled}
      aria-pressed={toAriaBoolean(props.active)}
      aria-expanded={toAriaBoolean(props['aria-expanded'])}
      onClick={e => props.onClick?.(e)}
      class={[
        'hit-40 relative inline-flex shrink-0 cursor-pointer items-center justify-center transition-colors duration-[var(--duration-fast)] outline-none select-none focus-visible:ring-2 focus-visible:ring-accent/55 disabled:cursor-not-allowed disabled:opacity-40',
        props.size === 'md' ? 'size-8 rounded-lg' : 'size-7 rounded-[7px]',
        props.active === true
          ? 'bg-chosen text-heading'
          : props.variant === 'secondary'
            ? 'border border-separator bg-inset text-heading hover:bg-inset-hover'
            : 'text-muted hover:bg-hover hover:text-heading active:bg-pressed',
        props.class,
      ]}
    >
      {props.children}
    </button>
  )
}
