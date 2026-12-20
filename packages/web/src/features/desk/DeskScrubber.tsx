import type { CourseSummary, SourceRecord, StudyNoteSummary, StudyPlan } from '../../api/client.ts'
import type { CourseTab } from '../../router/routes.ts'
import type { DeskSheet, DeskSummaryItem } from './deskTypes.ts'
import { createMemo, For, Show } from 'solid-js'
import { IconDesk } from '../../components/Icons.tsx'
import { Keycap } from '../../components/ui/Keycap.tsx'
import { DeskNumberStrip } from './DeskNumberStrip.tsx'
import { DeskSwitcherPopover } from './DeskSwitcherPopover.tsx'
import { sheetKindTitle } from './deskTypes.ts'

export function DeskScrubber(props: {
  deskActive: boolean
  open: boolean
  desks?: ReadonlyArray<DeskSummaryItem> | undefined
  sheets: ReadonlyArray<DeskSheet>
  frontSheetId: string
  notes: ReadonlyArray<StudyNoteSummary>
  plans: ReadonlyArray<StudyPlan>
  sources: ReadonlyArray<SourceRecord>
  courses: ReadonlyArray<CourseSummary>
  courseId: string
  onToggleOpen: (next: boolean) => void
  onSelectDesk?: ((deskId: string) => void) | undefined
  onFocusColumn: (sheetId: string) => void
  onSwitchCourse: (courseId: string) => void
  onReplaceFrontWithTab: (tab: CourseTab, extra?: { noteId?: string; planId?: string }) => void
  onOpenBesideTab: (tab: CourseTab, extra?: { noteId?: string; planId?: string }) => void
  onOpenSourceBeside: (source: SourceRecord) => void
}) {
  return (
    <>
      <Show when={props.open}>
        <div
          aria-hidden="true"
          onClick={() => props.onToggleOpen(false)}
          class="fixed inset-0 z-30 bg-background/45 backdrop-blur-[1px]"
        />
      </Show>

      <div class="pointer-events-none fixed bottom-4 left-3 z-40 flex flex-col items-start gap-2 pb-[env(safe-area-inset-bottom)]">
        <DeskSwitcherPopover
          deskActive={props.deskActive}
          open={props.open}
          desks={props.desks}
          sheets={props.sheets}
          frontSheetId={props.frontSheetId}
          notes={props.notes}
          plans={props.plans}
          sources={props.sources}
          courses={props.courses}
          courseId={props.courseId}
          onClose={() => props.onToggleOpen(false)}
          onSelectDesk={props.onSelectDesk}
          onFocusColumn={props.onFocusColumn}
          onSwitchCourse={props.onSwitchCourse}
          onReplaceFrontWithTab={props.onReplaceFrontWithTab}
          onOpenBesideTab={props.onOpenBesideTab}
          onOpenSourceBeside={props.onOpenSourceBeside}
        />

        <div class="pointer-events-auto hidden items-center gap-1.5 rounded-[10px] border border-separator bg-background/90 px-2 py-1 backdrop-blur-md md:inline-flex">
          <Show when={(props.desks?.length ?? 0) > 1}>
            <div class="flex items-center gap-0.5" aria-label="已开书桌">
              <span class="px-1 text-[11px] font-medium text-muted">书桌</span>
              <DeskNumberStrip
                desks={props.desks ?? []}
                buttonAriaPrefix="切换至书桌"
                markCurrent
                onSelectDesk={id => props.onSelectDesk?.(id)}
              />
            </div>
            <span aria-hidden="true" class="h-3.5 w-px bg-separator-subtle" />
          </Show>

          <div class="flex items-center gap-1" aria-label="已打开的书桌栏位">
            <For each={props.sheets} keyed={sheet => sheet.id}>
              {(sheet, idx) => {
                const isFront = createMemo(() => sheet().id === props.frontSheetId)
                return (
                  <button
                    type="button"
                    title={`${idx() + 1}. ${sheetKindTitle(sheet().kind)}`}
                    aria-label={`聚焦第 ${idx() + 1} 栏 ${sheetKindTitle(sheet().kind)}`}
                    onClick={() => props.onFocusColumn(sheet().id)}
                    class={[
                      'h-3 cursor-pointer rounded-[3px] transition-[width,background-color] duration-[var(--duration-fast)]',
                      isFront() ? 'w-5 bg-inverse' : 'w-3 bg-separator hover:bg-muted',
                    ]}
                  />
                )
              }}
            </For>
          </div>

          <span aria-hidden="true" class="h-3.5 w-px bg-separator-subtle" />

          <button
            type="button"
            onClick={() => props.onToggleOpen(!props.open)}
            class="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-xs font-medium text-muted transition-colors duration-[var(--duration-fast)] hover:text-heading"
          >
            <IconDesk class="size-3.5" />
            <Keycap keys="⌘P" />
          </button>
        </div>
      </div>
    </>
  )
}
