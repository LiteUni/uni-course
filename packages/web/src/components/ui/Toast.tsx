import type { JSX } from '@solidjs/web'
import type { Accessor, Setter } from 'solid-js'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { prefersReducedMotionNow } from '../../ui/spring.ts'
import { IconCheck, IconClose } from '../Icons.tsx'

export type ToastTone = 'success' | 'danger' | 'neutral'

export interface PushToastOptions {
  message: string
  tone?: ToastTone
  durationMs?: number
  dedupeKey?: string
}

interface ToastEntry {
  id: string
  dedupeKey: string | undefined
  message: Accessor<string>
  setMessage: Setter<string>
  tone: Accessor<ToastTone>
  setTone: Setter<ToastTone>
  closing: Accessor<boolean>
  setClosing: Setter<boolean>
  isClosing: boolean
  durationMs: number
  remainingMs: number
  startedAt: number | null
  timerId: ReturnType<typeof setTimeout> | null
  exitTimerId: ReturnType<typeof setTimeout> | null
  hovered: boolean
  focused: boolean
  el: HTMLDivElement | undefined
  closeBtn: HTMLButtonElement | undefined
}

const maxToastCount = 4
const minPausedRemainingMs = 400
const exitTransitionMs = 120
const defaultDurationByTone: Record<ToastTone, number> = {
  success: 2800,
  neutral: 2800,
  danger: 4800,
}

const [toasts, setToasts] = createSignal<ToastEntry[]>([])
const [liveAnnouncement, setLiveAnnouncement] = createSignal('')
let toastList: ToastEntry[] = []
let lastAnnouncementText = ''
let nextToastSeq = 0
let announcementSeq = 0
let regionRef: HTMLDivElement | undefined
let popoverOpen = false
let lastExternalFocus: HTMLElement | null = null

function clearAutoDismissTimer(entry: ToastEntry) {
  if (entry.timerId !== null) {
    clearTimeout(entry.timerId)
    entry.timerId = null
  }
}

function clearEntryTimers(entry: ToastEntry) {
  clearAutoDismissTimer(entry)
  if (entry.exitTimerId !== null) {
    clearTimeout(entry.exitTimerId)
    entry.exitTimerId = null
  }
  entry.startedAt = null
}

function isToastFocused(entry: ToastEntry): boolean {
  if (entry.focused) {
    return true
  }
  return entry.el !== undefined && typeof document !== 'undefined' && entry.el.contains(document.activeElement)
}

function startDismissCountdown(entry: ToastEntry) {
  if (entry.isClosing || entry.durationMs <= 0 || entry.hovered || entry.focused) {
    return
  }
  clearAutoDismissTimer(entry)
  entry.startedAt = Date.now()
  entry.timerId = setTimeout(() => {
    entry.timerId = null
    entry.startedAt = null
    dismissToast(entry.id)
  }, entry.remainingMs)
}

function pauseDismissCountdown(entry: ToastEntry) {
  clearAutoDismissTimer(entry)
  if (entry.startedAt !== null) {
    const elapsed = Math.max(0, Date.now() - entry.startedAt)
    entry.remainingMs = Math.max(minPausedRemainingMs, entry.remainingMs - elapsed)
    entry.startedAt = null
  }
}

function announceToast(message: string) {
  if (typeof document === 'undefined') {
    return
  }
  const doc = document as { ariaNotify?: (text: string) => void }
  if (typeof doc.ariaNotify === 'function') {
    doc.ariaNotify(message)
    return
  }
  // Resetting before a microtask re-triggers polite live regions for identical consecutive messages
  if (lastAnnouncementText === message) {
    const seq = ++announcementSeq
    lastAnnouncementText = ''
    setLiveAnnouncement('')
    queueMicrotask(() => {
      if (announcementSeq === seq) {
        lastAnnouncementText = message
        setLiveAnnouncement(message)
      }
    })
    return
  }
  announcementSeq += 1
  lastAnnouncementText = message
  setLiveAnnouncement(message)
}

function recordExternalFocus(target: EventTarget | null) {
  if (!(target instanceof HTMLElement) || target === document.body || target === document.documentElement) {
    return
  }
  if (regionRef?.contains(target)) {
    return
  }
  lastExternalFocus = target
}

function restoreFocusAfterDismiss(entry: ToastEntry, list: readonly ToastEntry[]) {
  if (typeof document === 'undefined' || !entry.el?.contains(document.activeElement)) {
    return
  }
  const closedIdx = list.indexOf(entry)
  const nextTarget =
    list.slice(closedIdx + 1).find(t => !t.isClosing) ??
    list
      .slice(0, Math.max(0, closedIdx))
      .reverse()
      .find(t => !t.isClosing)
  if (nextTarget?.closeBtn) {
    nextTarget.closeBtn.focus()
    return
  }
  const returnTarget = lastExternalFocus
  lastExternalFocus = null
  if (returnTarget !== null && returnTarget.isConnected) {
    returnTarget.focus()
  }
}

export function pushToast(options: PushToastOptions): string {
  const tone = options.tone ?? 'neutral'
  const durationMs = options.durationMs ?? defaultDurationByTone[tone]
  const dedupeKey = options.dedupeKey

  if (dedupeKey !== undefined) {
    const existing = toastList.find(t => !t.isClosing && t.dedupeKey === dedupeKey)
    if (existing) {
      clearAutoDismissTimer(existing)
      existing.startedAt = null
      existing.durationMs = durationMs
      existing.remainingMs = durationMs
      existing.setMessage(options.message)
      existing.setTone(tone)
      startDismissCountdown(existing)
      announceToast(options.message)
      return existing.id
    }
  }

  nextToastSeq += 1
  const id = `toast-${nextToastSeq}`
  const [message, setMessage] = createSignal(options.message)
  const [itemTone, setItemTone] = createSignal<ToastTone>(tone)
  const [closing, setClosing] = createSignal(false)

  const entry: ToastEntry = {
    id,
    dedupeKey,
    message,
    setMessage,
    tone: itemTone,
    setTone: setItemTone,
    closing,
    setClosing,
    isClosing: false,
    durationMs,
    remainingMs: durationMs,
    startedAt: null,
    timerId: null,
    exitTimerId: null,
    hovered: false,
    focused: false,
    el: undefined,
    closeBtn: undefined,
  }

  const next = [...toastList]
  while (next.length >= maxToastCount) {
    const victim = next.find(t => t.isClosing && !isToastFocused(t)) ?? next.find(t => !isToastFocused(t)) ?? next[0]
    if (!victim) {
      break
    }
    clearEntryTimers(victim)
    next.splice(next.indexOf(victim), 1)
  }
  next.push(entry)
  toastList = next
  setToasts(next)
  startDismissCountdown(entry)
  announceToast(options.message)
  return id
}

export function dismissToast(id: string): void {
  const entry = toastList.find(t => t.id === id)
  if (!entry || entry.isClosing) {
    return
  }
  clearAutoDismissTimer(entry)
  entry.startedAt = null
  entry.isClosing = true
  entry.setClosing(true)
  restoreFocusAfterDismiss(entry, toastList)
  if (prefersReducedMotionNow()) {
    toastList = toastList.filter(t => t.id !== id)
    setToasts(toastList)
    return
  }
  entry.exitTimerId = setTimeout(() => {
    entry.exitTimerId = null
    toastList = toastList.filter(t => t.id !== id)
    setToasts(toastList)
  }, exitTransitionMs)
}

export function clearToasts(): void {
  for (const entry of toastList) {
    clearEntryTimers(entry)
  }
  announcementSeq += 1
  lastExternalFocus = null
  lastAnnouncementText = ''
  toastList = []
  setToasts([])
  setLiveAnnouncement('')
}

function handlePointerEnter(entry: ToastEntry) {
  entry.hovered = true
  pauseDismissCountdown(entry)
}

function handlePointerLeave(entry: ToastEntry) {
  entry.hovered = false
  if (!entry.focused) {
    startDismissCountdown(entry)
  }
}

function handleFocusIn(entry: ToastEntry, event: FocusEvent) {
  if (lastExternalFocus === null) {
    recordExternalFocus(event.relatedTarget)
  }
  entry.focused = true
  pauseDismissCountdown(entry)
}

function handleFocusOut(entry: ToastEntry, event: FocusEvent) {
  if (entry.el?.contains(event.relatedTarget as Node | null) === true) {
    return
  }
  entry.focused = false
  if (!entry.hovered) {
    startDismissCountdown(entry)
  }
}

function syncPopoverState(hasToasts: boolean) {
  if (!regionRef || popoverOpen === hasToasts) {
    return
  }
  popoverOpen = hasToasts
  try {
    if (hasToasts) {
      regionRef.showPopover?.()
    } else {
      regionRef.hidePopover?.()
    }
  } catch {}
  // Fallback for JSDOM or browsers where :popover-open does not activate
  if (hasToasts) {
    let isOpen = false
    try {
      isOpen = regionRef.matches(':popover-open')
    } catch {}
    if (!isOpen) {
      regionRef.style.display = 'flex'
    }
  } else {
    regionRef.style.display = ''
  }
}

export function ToastViewport(): JSX.Element {
  const hasToasts = createMemo(() => toasts().length > 0)

  onSettled(() => {
    regionRef?.setAttribute('popover', 'manual')
    recordExternalFocus(document.activeElement)
    const onDocumentFocusIn = (event: FocusEvent) => recordExternalFocus(event.target)
    document.addEventListener('focusin', onDocumentFocusIn, true)
    return () => {
      document.removeEventListener('focusin', onDocumentFocusIn, true)
      if (popoverOpen) {
        try {
          regionRef?.hidePopover?.()
        } catch {}
        popoverOpen = false
      }
    }
  })

  createEffect(
    () => hasToasts(),
    visible => syncPopoverState(visible),
  )

  return (
    <>
      <div
        ref={regionRef}
        role="region"
        aria-label="系统通知"
        class="toast-viewport flex w-[min(22rem,calc(100vw-1.75rem))] flex-col items-end gap-2"
      >
        <For each={toasts()}>
          {item => (
            <div
              ref={el => {
                item.el = el
              }}
              data-closing={item.closing() ? '' : undefined}
              onPointerEnter={() => handlePointerEnter(item)}
              onPointerLeave={() => handlePointerLeave(item)}
              onFocusIn={e => handleFocusIn(item, e)}
              onFocusOut={e => handleFocusOut(item, e)}
              class={[
                'toast-item flex w-full items-start gap-2.5 rounded-[11px] border bg-elevated/95 px-3 py-2.5 text-xs leading-5 text-heading shadow-md backdrop-blur-md dark:shadow-none',
                item.tone() === 'danger' ? 'border-danger/40' : 'border-separator',
              ]}
            >
              <Show
                when={item.tone() === 'success'}
                fallback={
                  <span
                    aria-hidden="true"
                    class={[
                      'mt-1.5 size-1.5 shrink-0 rounded-full',
                      item.tone() === 'danger' ? 'bg-danger' : 'bg-accent',
                    ]}
                  />
                }
              >
                <IconCheck class="mt-0.5 size-3.5 shrink-0 text-success" />
              </Show>
              <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.message()}</span>
              <button
                ref={el => {
                  item.closeBtn = el
                }}
                type="button"
                aria-label="关闭通知"
                onClick={() => dismissToast(item.id)}
                class="hit-40 relative inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-muted transition-colors duration-[var(--duration-fast)] outline-none select-none hover:bg-hover hover:text-heading active:bg-pressed focus-visible:ring-2 focus-visible:ring-accent/55"
              >
                <IconClose class="size-3.5" />
              </button>
            </div>
          )}
        </For>
      </div>
      <div class="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement()}
      </div>
    </>
  )
}
