import type { JSX } from '@solidjs/web'
import type { ParentProps } from 'solid-js'
import { createSignal, onSettled, Show } from 'solid-js'
import { IconChevronDown } from '../Icons.tsx'
import { IconButton } from './Button.tsx'

function collectToolbarButtons(bar: HTMLElement): HTMLButtonElement[] {
  return [...bar.querySelectorAll<HTMLButtonElement>('button')].filter(
    btn => btn.closest('[popover]') === null && !btn.disabled,
  )
}

function installRovingFocusFallback(bar: HTMLDivElement): () => void {
  if (typeof HTMLElement === 'undefined' || 'focusGroup' in HTMLElement.prototype) {
    return () => {}
  }

  let activeButton: HTMLButtonElement | null = null

  const syncTabIndices = (preferred?: HTMLButtonElement, buttons = collectToolbarButtons(bar)) => {
    if (buttons.length === 0) {
      activeButton = null
      return
    }
    const nextActive =
      (preferred !== undefined && buttons.includes(preferred) ? preferred : null) ??
      (activeButton !== null && buttons.includes(activeButton) ? activeButton : null) ??
      buttons[0]!
    activeButton = nextActive
    for (const btn of buttons) {
      btn.tabIndex = btn === nextActive ? 0 : -1
    }
  }

  syncTabIndices()

  const onFocusIn = (event: FocusEvent) => {
    const target = event.target instanceof HTMLElement ? event.target.closest('button') : null
    if (!(target instanceof HTMLButtonElement)) {
      return
    }
    const buttons = collectToolbarButtons(bar)
    if (buttons.includes(target)) {
      syncTabIndices(target, buttons)
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) {
      return
    }
    const target = event.target instanceof HTMLElement ? event.target.closest('button') : null
    if (!(target instanceof HTMLButtonElement)) {
      return
    }
    const buttons = collectToolbarButtons(bar)
    const currentIndex = buttons.indexOf(target)
    if (currentIndex < 0) {
      return
    }

    const rtl = getComputedStyle(bar).direction === 'rtl'
    const forward = rtl ? -1 : 1
    let nextIndex: number | undefined
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + forward + buttons.length) % buttons.length
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - forward + buttons.length) % buttons.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = buttons.length - 1
    }
    if (nextIndex === undefined) {
      return
    }

    event.preventDefault()
    const nextButton = buttons[nextIndex]
    if (nextButton) {
      syncTabIndices(nextButton, buttons)
      nextButton.focus()
    }
  }

  const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => syncTabIndices()) : undefined
  observer?.observe(bar, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] })

  bar.addEventListener('focusin', onFocusIn)
  bar.addEventListener('keydown', onKeyDown)

  return () => {
    observer?.disconnect()
    bar.removeEventListener('focusin', onFocusIn)
    bar.removeEventListener('keydown', onKeyDown)
  }
}

function ExpandedToolbar(
  props: ParentProps<{
    ariaLabel: string
    animateOnMount: boolean
    collapsible: boolean
    onCollapseRef: (el: HTMLButtonElement) => void
    onCollapse: (fromKeyboard: boolean) => void
  }>,
) {
  let toolbarRef: HTMLDivElement | undefined

  onSettled(() => {
    if (!toolbarRef) {
      return
    }
    return installRovingFocusFallback(toolbarRef)
  })

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={props.ariaLabel}
      {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
      data-animate={props.animateOnMount ? '' : undefined}
      class="action-dock-surface pointer-events-auto flex max-w-full items-center gap-0.5 rounded-[11px] border border-separator bg-background/92 p-1 whitespace-nowrap shadow-sm backdrop-blur-md dark:shadow-none"
    >
      <div class="flex min-w-0 flex-nowrap items-center gap-0.5 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {props.children}
      </div>

      <Show when={props.collapsible}>
        <ActionDockDivider />
        <IconButton
          ref={props.onCollapseRef}
          label={`收起${props.ariaLabel}`}
          onClick={e => props.onCollapse(e.detail === 0)}
        >
          <IconChevronDown class="size-3.5" />
        </IconButton>
      </Show>
    </div>
  )
}

export function ActionDock(
  props: ParentProps<{
    ariaLabel: string
    collapsed?: boolean | undefined
    collapsedLabel?: string | undefined
    avoidStartCorner?: boolean | undefined
    hasActiveState?: boolean | undefined
    onCollapsedChange?: ((collapsed: boolean) => void) | undefined
    class?: JSX.ClassValue
  }>,
) {
  const [hasToggledCollapse, setHasToggledCollapse] = createSignal(false)
  let collapseBtnRef: HTMLButtonElement | undefined
  let expandBtnRef: HTMLButtonElement | undefined

  const isCollapsed = () => props.collapsed === true && props.onCollapsedChange !== undefined

  function toggleCollapsed(next: boolean, fromKeyboard: boolean) {
    setHasToggledCollapse(true)
    props.onCollapsedChange?.(next)
    if (fromKeyboard) {
      onSettled(() => (next ? expandBtnRef : collapseBtnRef)?.focus())
    }
  }

  return (
    <div
      class={[
        'pointer-events-none absolute inset-x-0 bottom-3.5 z-20 flex pb-[env(safe-area-inset-bottom)]',
        isCollapsed()
          ? 'justify-end px-3'
          : ['justify-center px-3', props.avoidStartCorner === true && 'md:pr-3 md:pl-32 @[1120px]:px-3'],
        props.class,
      ]}
    >
      <Show
        when={isCollapsed()}
        fallback={
          <ExpandedToolbar
            ariaLabel={props.ariaLabel}
            animateOnMount={hasToggledCollapse()}
            collapsible={props.onCollapsedChange !== undefined}
            onCollapseRef={el => {
              collapseBtnRef = el
            }}
            onCollapse={fromKeyboard => toggleCollapsed(true, fromKeyboard)}
          >
            {props.children}
          </ExpandedToolbar>
        }
      >
        <button
          ref={expandBtnRef}
          type="button"
          aria-label={`展开${props.ariaLabel}`}
          aria-expanded="false"
          title={`展开${props.ariaLabel}`}
          data-animate={hasToggledCollapse() ? '' : undefined}
          onClick={e => toggleCollapsed(false, e.detail === 0)}
          class="action-dock-surface hit-40 pointer-events-auto relative inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[10px] border border-separator bg-background/88 px-2.5 text-xs font-medium text-muted opacity-80 backdrop-blur-md outline-none select-none hover:bg-background hover:text-heading hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent/55"
        >
          <Show when={props.hasActiveState}>
            <span aria-hidden="true" class="size-1.5 shrink-0 rounded-full bg-accent" />
          </Show>
          <span>{props.collapsedLabel ?? '工具栏'}</span>
          <IconChevronDown class="size-3.5 shrink-0 rotate-180" />
        </button>
      </Show>
    </div>
  )
}

export function ActionDockDivider() {
  return (
    <span role="separator" aria-orientation="vertical" class="mx-0.5 h-3.5 w-0 shrink-0 border-l border-separator" />
  )
}
