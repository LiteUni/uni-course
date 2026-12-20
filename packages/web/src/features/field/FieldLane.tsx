import type { FieldBookmarkColor, KeptBookmark } from './fieldState.ts'
import { For, Show } from 'solid-js'
import { IconBookmark, IconClose, IconDesk, IconHome, IconPlus, IconSettings } from '../../components/Icons.tsx'
import { IconButton } from '../../components/ui/Button.tsx'
import { RollingNumber } from '../../components/ui/RollingNumber.tsx'
import { cn } from '../../lib/cn.ts'

const bookmarkDotTone: Record<FieldBookmarkColor, string> = {
  halo: 'bg-[var(--accent-light)] dark:bg-[var(--accent-dark)]',
  life: 'bg-success',
  regolith: 'bg-warning',
  afterglow: 'bg-danger',
}

export function FieldLane(props: {
  bookmarks: ReadonlyArray<KeptBookmark>
  activeBookmarkId: string | null
  canSaveBookmark: boolean
  inSettings: boolean
  hasActiveFilter: boolean
  deskCount: number
  onEnterDesk: () => void
  onGoHome: () => void
  onApplyBookmark: (bookmark: KeptBookmark) => void
  onSaveCurrentBookmark: () => void
  onDeleteBookmark: (bookmarkId: string) => void
  onToggleSettings: () => void
}) {
  return (
    <>
      <aside
        aria-label="场地边栏"
        class="pointer-events-auto absolute top-0 left-0 z-30 hidden h-full w-[52px] md:block"
      >
        <div class="flex h-10 items-center pl-2.5">
          <IconButton
            label="回到场地中心"
            active={!props.inSettings && !props.hasActiveFilter}
            onClick={() => props.onGoHome()}
          >
            <IconHome />
          </IconButton>
        </div>

        <div class="group/kept pointer-events-auto absolute top-1/2 left-0 -translate-y-1/2">
          <div class="mb-1.5 flex items-center gap-1 pl-2.5 text-[11px] font-medium text-muted select-none">
            <IconBookmark class="size-3.5 shrink-0 text-muted" />
            <span class="max-w-0 overflow-hidden whitespace-nowrap opacity-0 transition-all duration-[var(--duration-panel)] group-hover/kept:max-w-12 group-hover/kept:opacity-100">
              收藏
            </span>
            <RollingNumber value={props.bookmarks.length} class="text-[11px] text-muted" />
          </div>

          <div
            class={cn(
              'w-[196px] -translate-x-[154px] rounded-r-[12px] border border-l-0 border-separator bg-surface py-2 pr-2 pl-2.5 transition-transform duration-[var(--duration-panel)] ease-[cubic-bezier(0.22,1,0.36,1)] group-focus-within/kept:translate-x-0 group-hover/kept:translate-x-0 motion-reduce:transition-none',
            )}
          >
            <div class="flex flex-col gap-0.5">
              <For each={props.bookmarks}>
                {bookmark => {
                  const active = () => props.activeBookmarkId === bookmark.id
                  return (
                    <div
                      class={cn(
                        'group/bk-row flex items-center gap-1 rounded-[7px] px-1.5 py-1 transition-colors duration-[var(--duration-fast)]',
                        active() ? 'bg-chosen text-heading' : 'text-foreground hover:bg-hover hover:text-heading',
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => props.onApplyBookmark(bookmark)}
                        class="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-start text-xs font-medium outline-none"
                      >
                        <span class={cn('size-2 shrink-0 rounded-full', bookmarkDotTone[bookmark.color])} />
                        <span class="min-w-0 flex-1 truncate">{bookmark.label}</span>
                      </button>

                      <Show when={bookmark.id.startsWith('custom-')}>
                        <button
                          type="button"
                          aria-label={`移除书签 ${bookmark.label}`}
                          onClick={() => props.onDeleteBookmark(bookmark.id)}
                          class="cursor-pointer rounded p-0.5 text-muted opacity-0 transition-opacity duration-[var(--duration-fast)] group-focus-within/bk-row:opacity-100 group-hover/bk-row:opacity-100 hover:text-heading"
                        >
                          <IconClose class="size-3" />
                        </button>
                      </Show>
                    </div>
                  )
                }}
              </For>

              <Show when={props.canSaveBookmark}>
                <button
                  type="button"
                  onClick={() => props.onSaveCurrentBookmark()}
                  class="mt-1 flex w-full cursor-pointer items-center gap-2 rounded-[7px] border border-dashed border-separator px-2 py-1 text-xs font-medium text-muted transition-colors duration-[var(--duration-fast)] hover:border-accent hover:text-heading"
                >
                  <IconPlus class="size-3" />
                  <span>收藏当前筛选</span>
                </button>
              </Show>
            </div>
          </div>
        </div>

        <div class="absolute bottom-3 left-2.5">
          <IconButton label="设置 (⌘,)" size="md" active={props.inSettings} onClick={() => props.onToggleSettings()}>
            <IconSettings />
          </IconButton>
        </div>
      </aside>

      <div class="pointer-events-none absolute inset-x-0 top-0 z-30 flex items-center justify-between px-2.5 pt-2.5 md:hidden">
        <IconButton
          label="回到场地中心"
          variant="secondary"
          class="pointer-events-auto bg-background/85 backdrop-blur-md"
          active={!props.inSettings && !props.hasActiveFilter}
          onClick={() => props.onGoHome()}
        >
          <IconHome />
        </IconButton>

        <div class="flex items-center gap-1.5">
          <Show when={props.deskCount > 0}>
            <IconButton
              label="展开书桌"
              variant="secondary"
              class="pointer-events-auto bg-background/85 backdrop-blur-md"
              onClick={() => props.onEnterDesk()}
            >
              <IconDesk />
            </IconButton>
          </Show>
          <IconButton
            label="设置"
            variant="secondary"
            class="pointer-events-auto bg-background/85 backdrop-blur-md"
            active={props.inSettings}
            onClick={() => props.onToggleSettings()}
          >
            <IconSettings />
          </IconButton>
        </div>
      </div>
    </>
  )
}
