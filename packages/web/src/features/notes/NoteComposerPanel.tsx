import type { CourseTreeNode } from '../../api/client.ts'
import { createMemo, For, Show } from 'solid-js'
import { Button } from '../../components/ui/Button.tsx'
import { Input } from '../../components/ui/Field.tsx'
import { FilterPill } from '../../components/ui/FilterPill.tsx'
import { SegmentedTabs } from '../../components/ui/SegmentedTabs.tsx'

const noteModeOptions = [
  { id: 'preview', label: '预习' },
  { id: 'review', label: '复习' },
] as const

export function NoteComposerPanel(props: {
  mode: 'preview' | 'review'
  focusNote: string
  scopeNodeIds: ReadonlyArray<string>
  chapterNodes: ReadonlyArray<CourseTreeNode>
  generating: boolean
  onModeChange: (next: 'preview' | 'review') => void
  onFocusNoteChange: (next: string) => void
  onToggleScopeNode: (nodeId: string) => void
  onResetScope: () => void
  onSubmit: (event: SubmitEvent) => void
}) {
  const selectedScopeNodeIds = createMemo(() => new Set(props.scopeNodeIds))

  return (
    <form
      class="space-y-3 rounded-[11px] border border-separator bg-background/65 p-4"
      onSubmit={e => props.onSubmit(e)}
    >
      <div class="flex flex-wrap items-center gap-2">
        <SegmentedTabs
          role="group"
          ariaLabel="讲义类型"
          items={noteModeOptions}
          value={props.mode}
          onChange={next => props.onModeChange(next)}
        />

        <Input
          class="min-w-[200px] flex-1"
          placeholder={
            props.mode === 'preview'
              ? '补充聚焦，如：推导吉布斯判据与前置假设'
              : '补充聚焦，如：汇总课堂例题、易错条件与自测'
          }
          value={props.focusNote}
          onInput={e => props.onFocusNoteChange(e.currentTarget.value)}
        />

        <Button type="submit" variant="primary" disabled={props.generating}>
          {props.generating ? '编纂讲义中…' : '生成康奈尔讲义'}
        </Button>
      </div>

      <Show when={props.chapterNodes.length > 0}>
        <div class="space-y-1.5">
          <div class="flex items-center justify-between text-xs text-muted">
            <span>
              {props.scopeNodeIds.length > 0
                ? `限定章节（已选 ${props.scopeNodeIds.length} 节）`
                : '覆盖范围（默认全课核心章节）'}
            </span>
            <Show when={props.scopeNodeIds.length > 0}>
              <button
                type="button"
                onClick={() => props.onResetScope()}
                class="cursor-pointer text-xs text-muted hover:text-heading"
              >
                恢复全课
              </button>
            </Show>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <For each={props.chapterNodes} keyed={node => node.id}>
              {node => {
                const picked = () => selectedScopeNodeIds().has(node().id)
                return (
                  <FilterPill active={picked()} onClick={() => props.onToggleScopeNode(node().id)}>
                    {node().title}
                  </FilterPill>
                )
              }}
            </For>
          </div>
        </div>
      </Show>
    </form>
  )
}
