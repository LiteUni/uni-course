import type { JSX } from '@solidjs/web'
import type { ParentProps } from 'solid-js'
import { createEffect, createMemo, createSignal, createUniqueId, For, omit, onSettled, Show } from 'solid-js'
import { IconCheck, IconChevronDown } from '../Icons.tsx'

const baseControl =
  'w-full rounded-lg border border-separator-subtle bg-inset text-heading placeholder:text-muted/75 transition-colors duration-[var(--duration-fast)] outline-none focus:border-accent focus:bg-surface disabled:cursor-not-allowed disabled:opacity-45'

export function Field(props: ParentProps<{ for?: string | undefined; label: string; class?: JSX.ClassValue }>) {
  return (
    <div class={['flex flex-col gap-1.5', props.class]}>
      <Show when={props.for} fallback={<span class="text-xs font-medium text-muted">{props.label}</span>}>
        {forId => (
          <label for={forId()} class="text-xs font-medium text-muted">
            {props.label}
          </label>
        )}
      </Show>
      {props.children}
    </div>
  )
}

export function Input(props: JSX.InputHTMLAttributes<HTMLInputElement> & { class?: JSX.ClassValue }) {
  const rest = omit(props, 'class')
  return <input {...rest} class={[baseControl, 'h-8 px-2.5 text-[13px]', props.class]} />
}

export interface SelectOption {
  value: string
  label: string
  description?: string
}

export function Select(props: {
  id?: string | undefined
  options: readonly SelectOption[]
  value: string
  disabled?: boolean | undefined
  placeholder?: string | undefined
  'aria-label'?: string | undefined
  size?: 'sm' | 'md' | undefined
  variant?: 'default' | 'ghost' | undefined
  searchable?: boolean | undefined
  searchPlaceholder?: string | undefined
  allowCustomValue?: boolean | undefined
  menuMinWidth?: number | undefined
  class?: JSX.ClassValue
  wrapperClass?: JSX.ClassValue
  onChange: (value: string) => void
}) {
  let triggerRef: HTMLButtonElement | undefined
  let menuRef: HTMLDivElement | undefined
  let searchInputRef: HTMLInputElement | undefined
  const menuId = createUniqueId()
  const [open, setOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')

  const isSmall = () => props.size === 'sm'
  const isGhost = () => props.variant === 'ghost'

  const selectedLabel = () => {
    const match = props.options.find(opt => opt.value === props.value)
    if (match) {
      return match.label
    }
    if (props.value.length > 0) {
      return props.value
    }
    return props.placeholder ?? props.options[0]?.label ?? ''
  }

  const visibleOptions = createMemo<readonly SelectOption[]>(() => {
    const base =
      props.value.length > 0 && !props.options.some(opt => opt.value === props.value)
        ? [{ value: props.value, label: props.value }, ...props.options]
        : props.options
    const trimmed = query().trim()
    if (props.searchable !== true || trimmed.length === 0) {
      return base
    }
    const needle = trimmed.toLowerCase()
    const filtered = base.filter(
      opt =>
        opt.label.toLowerCase().includes(needle) ||
        opt.value.toLowerCase().includes(needle) ||
        (opt.description?.toLowerCase().includes(needle) ?? false),
    )
    if (props.allowCustomValue === true && !base.some(opt => opt.value === trimmed)) {
      return [...filtered, { value: trimmed, label: trimmed, description: '自定义' }]
    }
    return filtered
  })

  function positionMenu() {
    if (!triggerRef || !menuRef) {
      return
    }
    const rect = triggerRef.getBoundingClientRect()
    const viewportW = window.innerWidth
    const viewportH = window.innerHeight
    const minWidth = props.menuMinWidth ?? (props.searchable === true ? 280 : 168)
    const width = Math.min(Math.max(rect.width, minWidth), viewportW - 16)
    const left = Math.max(8, Math.min(rect.left, viewportW - width - 8))
    const spaceBelow = viewportH - rect.bottom - 8
    const spaceAbove = rect.top - 8
    const openUp = spaceBelow < 200 && spaceAbove > spaceBelow
    const maxHeight = Math.min(264, Math.max(120, openUp ? spaceAbove : spaceBelow))

    menuRef.style.position = 'fixed'
    menuRef.style.left = `${left}px`
    menuRef.style.width = `${width}px`
    menuRef.style.maxHeight = `${maxHeight}px`
    menuRef.style.transformOrigin = openUp ? 'bottom' : 'top'
    if (openUp) {
      menuRef.style.top = 'auto'
      menuRef.style.bottom = `${viewportH - rect.top + 4}px`
    } else {
      menuRef.style.top = `${rect.bottom + 4}px`
      menuRef.style.bottom = 'auto'
    }
  }

  function optionButtons(): HTMLButtonElement[] {
    return menuRef ? [...menuRef.querySelectorAll<HTMLButtonElement>('[role="option"]')] : []
  }

  function hideMenu() {
    if (menuRef && open()) {
      menuRef.hidePopover?.()
    }
  }

  function toggleMenu() {
    if (props.disabled === true || !menuRef) {
      return
    }
    if (open()) {
      hideMenu()
      return
    }
    positionMenu()
    menuRef.showPopover?.()
    const searchInput = props.searchable === true ? searchInputRef : undefined
    queueMicrotask(() => {
      if (searchInput) {
        searchInput.focus()
        return
      }
      const items = optionButtons()
      const target = items.find(el => el.getAttribute('aria-selected') === 'true') ?? items[0]
      target?.focus()
    })
  }

  function pickOption(value: string) {
    props.onChange(value)
    hideMenu()
    triggerRef?.focus()
  }

  function handleTriggerKeyDown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open()) {
        toggleMenu()
      }
    }
  }

  function handleSearchKeyDown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      optionButtons()[0]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      const items = optionButtons()
      items[items.length - 1]?.focus()
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const first = visibleOptions()[0]
      if (first) {
        pickOption(first.value)
        return
      }
      const trimmed = query().trim()
      if (props.allowCustomValue === true && trimmed.length > 0) {
        pickOption(trimmed)
      }
    }
  }

  function handleMenuKeyDown(event: KeyboardEvent) {
    if (event.target === searchInputRef) {
      return
    }
    const items = optionButtons()
    if (items.length === 0) {
      return
    }
    const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(activeIdx + 1) % items.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (props.searchable === true && activeIdx === 0) {
        searchInputRef?.focus()
        return
      }
      items[(activeIdx - 1 + items.length) % items.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus()
    }
  }

  onSettled(() => {
    if (!menuRef) {
      return
    }
    menuRef.setAttribute('popover', 'auto')
    const onToggle = (event: Event) => {
      const nextOpen = (event as { newState?: string }).newState === 'open'
      setOpen(nextOpen)
      if (!nextOpen) {
        setQuery('')
      }
    }
    menuRef.addEventListener('toggle', onToggle)
    return () => menuRef?.removeEventListener('toggle', onToggle)
  })

  createEffect(
    () => open(),
    isOpen => {
      if (!isOpen) {
        return
      }
      const onViewportChange = (event: Event) => {
        if (event.type === 'scroll' && event.target instanceof Node && menuRef?.contains(event.target)) {
          return
        }
        hideMenu()
      }
      window.addEventListener('scroll', onViewportChange, true)
      window.addEventListener('resize', onViewportChange)
      return () => {
        window.removeEventListener('scroll', onViewportChange, true)
        window.removeEventListener('resize', onViewportChange)
      }
    },
  )

  return (
    <div class={['relative inline-flex max-w-full min-w-0 items-center', props.wrapperClass]}>
      <button
        ref={triggerRef}
        id={props.id}
        type="button"
        disabled={props.disabled}
        aria-label={props['aria-label']}
        title={selectedLabel() || undefined}
        aria-haspopup="listbox"
        aria-expanded={open() ? 'true' : 'false'}
        aria-controls={menuId}
        onClick={() => toggleMenu()}
        onKeyDown={e => handleTriggerKeyDown(e)}
        class={[
          'inline-flex w-full min-w-0 cursor-pointer items-center justify-between gap-1.5 transition-colors duration-[var(--duration-fast)] outline-none select-none focus-visible:ring-2 focus-visible:ring-accent/45 disabled:cursor-not-allowed disabled:opacity-45',
          isSmall() ? 'h-7 rounded-[7px] text-xs' : 'h-8 rounded-lg text-[13px]',
          isGhost()
            ? [
                'border border-transparent bg-transparent text-heading hover:bg-hover aria-expanded:bg-chosen',
                isSmall() ? 'pr-1.5 pl-2' : 'pr-2 pl-2.5',
              ]
            : 'border border-separator-subtle bg-inset px-2.5 text-heading hover:bg-inset-hover focus-visible:border-accent',
          props.class,
        ]}
      >
        <span class="min-w-0 flex-1 truncate text-left leading-5">{selectedLabel()}</span>
        <IconChevronDown
          class={[
            'shrink-0 text-muted transition-transform duration-[var(--duration-fast)]',
            isSmall() ? 'size-3.5' : 'size-4',
            open() && 'rotate-180',
          ]}
        />
      </button>

      <div
        ref={menuRef}
        id={menuId}
        onKeyDown={e => handleMenuKeyDown(e)}
        class="select-menu overflow-hidden rounded-[11px] border border-separator bg-elevated text-foreground shadow-lg dark:shadow-none"
      >
        <div class="flex max-h-[inherit] flex-col">
          <Show when={props.searchable === true}>
            <div class="shrink-0 border-b border-separator-subtle p-1.5">
              <input
                ref={searchInputRef}
                type="text"
                spellcheck={false}
                autocomplete="off"
                value={query()}
                placeholder={props.searchPlaceholder ?? '搜索或输入…'}
                onInput={e => setQuery(e.currentTarget.value)}
                onKeyDown={e => handleSearchKeyDown(e)}
                class="h-7 w-full rounded-[7px] border border-separator-subtle bg-inset px-2.5 text-xs text-heading placeholder:text-muted/75 outline-none focus:border-accent focus:bg-surface"
              />
            </div>
          </Show>

          <div role="listbox" aria-label={props['aria-label']} class="thin-scroll min-h-0 flex-1 overflow-y-auto p-1">
            <Show
              when={visibleOptions().length > 0}
              fallback={<div class="px-2.5 py-2 text-center text-xs text-muted">无匹配项</div>}
            >
              <For each={visibleOptions()}>
                {opt => {
                  const selected = () => opt.value === props.value
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected() ? 'true' : 'false'}
                      onClick={() => pickOption(opt.value)}
                      class={[
                        'flex w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-xs leading-5 transition-colors duration-[var(--duration-fast)] outline-none focus-visible:bg-hover',
                        selected() ? 'bg-chosen font-medium text-heading' : 'text-foreground hover:bg-hover',
                      ]}
                    >
                      <span class="min-w-0 flex-1 truncate">{opt.label}</span>
                      <Show when={opt.description !== undefined && opt.description !== opt.label}>
                        <span class="max-w-[42%] shrink-0 truncate text-[11px] font-normal text-muted">
                          {opt.description}
                        </span>
                      </Show>
                      <Show when={selected()}>
                        <IconCheck class="size-3.5 shrink-0 text-accent" />
                      </Show>
                    </button>
                  )
                }}
              </For>
            </Show>
          </div>
        </div>
      </div>
    </div>
  )
}
