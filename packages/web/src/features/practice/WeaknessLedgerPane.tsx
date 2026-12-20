import type { CourseTreeNode, WeaknessItem } from '../../api/client.ts'
import { For, Show } from 'solid-js'
import { RichMarkdown } from '../../components/RichMarkdown.tsx'
import { Badge } from '../../components/ui/Badge.tsx'
import { Button } from '../../components/ui/Button.tsx'
import { EmptyState } from '../../components/ui/EmptyState.tsx'

export function WeaknessLedgerPane(props: {
  weaknesses: ReadonlyArray<WeaknessItem>
  selectedNode: CourseTreeNode | undefined
  generatingDrill: boolean
  onGenerateDrill: (opts: { weaknessId?: string; nodeId?: string }) => void
  onOpenNodeNotes: (nodeId: string) => void
  onToggleWeaknessResolved: (weakness: WeaknessItem) => void
}) {
  return (
    <>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs text-muted">根据错题批改沉淀的薄弱点，可按项生成专项突破题。</span>
        <Show when={props.selectedNode}>
          <Button
            size="sm"
            variant="primary"
            disabled={props.generatingDrill}
            onClick={() => props.onGenerateDrill({ nodeId: props.selectedNode!.id })}
          >
            {props.generatingDrill ? '出题中…' : '按当前章节出题'}
          </Button>
        </Show>
      </div>

      <Show
        when={props.weaknesses.length > 0}
        fallback={<EmptyState description="暂无记录的薄弱点，提交题库作答后将自动归纳于此。" />}
      >
        <div class="divide-y divide-separator-subtle rounded-[11px] border border-separator-subtle bg-surface">
          <For each={props.weaknesses} keyed={w => w.id}>
            {w => (
              <div class="flex flex-col gap-2.5 p-4">
                <div class="flex flex-wrap items-center gap-2">
                  <strong class="text-sm font-semibold text-heading">{w().title}</strong>
                  <Show when={w().nodeTitle}>
                    <Badge tone="neutral">{w().nodeTitle}</Badge>
                  </Show>
                  <Badge tone={w().resolvedAt !== null ? 'success' : 'warning'}>
                    {w().resolvedAt !== null ? '已掌握' : `错 ${w().attemptCount} 次`}
                  </Badge>
                </div>
                <RichMarkdown class="text-xs leading-5 text-muted" content={w().errorPattern} />
                <div class="flex justify-end gap-2">
                  <Show when={w().nodeId !== null}>
                    <Button size="sm" variant="ghost" onClick={() => props.onOpenNodeNotes(w().nodeId!)}>
                      看本节讲义
                    </Button>
                  </Show>
                  <Button size="sm" variant="ghost" onClick={() => props.onToggleWeaknessResolved(w())}>
                    {w().resolvedAt !== null ? '重新激活' : '标为已掌握'}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={props.generatingDrill}
                    onClick={() => props.onGenerateDrill({ weaknessId: w().id })}
                  >
                    {props.generatingDrill ? '出题中…' : '专项出题'}
                  </Button>
                </div>
              </div>
            )}
          </For>
        </div>
      </Show>
    </>
  )
}
