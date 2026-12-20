import type { CourseTreeNode, ProblemItem, WeaknessItem } from '../../api/client.ts'
import { createMemo, For, Show } from 'solid-js'
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconLocate,
  IconPaperclip,
} from '../../components/Icons.tsx'
import { RichMarkdown } from '../../components/RichMarkdown.tsx'
import { Badge } from '../../components/ui/Badge.tsx'
import { Button, IconButton } from '../../components/ui/Button.tsx'
import { CitationChip } from '../../components/ui/CitationChip.tsx'
import { EmptyState } from '../../components/ui/EmptyState.tsx'
import { Select } from '../../components/ui/Field.tsx'
import { FileDropTrigger } from '../../components/ui/FileDropTrigger.tsx'
import { encodePathSegment, isSafePathSegment } from '../../lib/url.ts'

export interface AttemptFeedback {
  verdict: 'correct' | 'partial' | 'wrong'
  feedbackMarkdown: string
  detectedWeaknesses: WeaknessItem[]
}

export function ProblemPracticePane(props: {
  problems: ReadonlyArray<ProblemItem>
  selectedNode: CourseTreeNode | undefined
  activeProblemIndex: number
  activeProblem: ProblemItem | undefined
  answerText: string
  answerImageUrl: string | undefined
  answerImageName: string
  grading: boolean
  generatingDrill: boolean
  showSolution: boolean
  attemptFeedback: AttemptFeedback | null
  onSelectProblem: (problemId: string) => void
  onStepProblem: (delta: number) => void
  onInspectProblemSource: (problem: ProblemItem) => void
  onAnswerTextChange: (next: string) => void
  onImageUpload: (file: File | undefined) => void
  onClearImage: () => void
  onToggleSolution: () => void
  onSubmitAttempt: (event: SubmitEvent) => void
  onGenerateDrill: (opts: { weaknessId?: string; nodeId?: string }) => void
}) {
  const problemOptions = createMemo(() =>
    props.problems.map(p => ({
      value: p.id,
      label: `习题 ${p.problemCode}${p.origin === 'ai_generated' ? ' · AI' : ''}`,
    })),
  )

  return (
    <Show
      when={props.problems.length > 0}
      fallback={
        <EmptyState
          align="start"
          description="当前筛选下暂无题目，可导入作业/试卷或针对当前章节生成练习题。"
          actions={
            <Show when={props.selectedNode}>
              <Button
                variant="primary"
                disabled={props.generatingDrill}
                onClick={() => props.onGenerateDrill({ nodeId: props.selectedNode!.id })}
              >
                {props.generatingDrill ? '出题验算中…' : `就「${props.selectedNode!.title}」AI 出题`}
              </Button>
            </Show>
          }
        />
      }
    >
      <Show when={props.activeProblem}>
        {prob => (
          <div class="space-y-4">
            <div class="overflow-hidden rounded-[11px] border border-separator-subtle bg-surface">
              <div class="flex flex-col gap-2 border-b border-separator-subtle bg-background/45 px-3 py-2 sm:px-4 @[560px]:h-10 @[560px]:flex-row @[560px]:items-center @[560px]:justify-between @[560px]:py-0">
                <div class="flex min-w-0 items-center gap-1.5">
                  <IconButton
                    label="上一题"
                    disabled={props.activeProblemIndex <= 0}
                    onClick={() => props.onStepProblem(-1)}
                  >
                    <IconChevronLeft />
                  </IconButton>

                  <Select
                    size="sm"
                    variant="ghost"
                    wrapperClass="min-w-0 flex-1 @[560px]:w-44 @[560px]:flex-none"
                    aria-label="选择习题"
                    options={problemOptions()}
                    value={prob().id}
                    onChange={id => props.onSelectProblem(id)}
                    class="font-medium"
                  />

                  <span class="px-1 font-mono text-xs whitespace-nowrap text-muted tabular-nums">
                    {props.activeProblemIndex + 1} / {props.problems.length}
                  </span>

                  <IconButton
                    label="下一题"
                    disabled={props.activeProblemIndex >= props.problems.length - 1}
                    onClick={() => props.onStepProblem(1)}
                  >
                    <IconChevronRight />
                  </IconButton>
                </div>

                <div class="flex items-center justify-between gap-2 @[560px]:justify-end">
                  <Badge tone={prob().origin === 'ai_generated' ? 'accent' : 'neutral'}>
                    {prob().origin === 'ai_generated'
                      ? prob().verificationCode !== ''
                        ? 'AI 突破 · 已验算'
                        : 'AI 突破题'
                      : prob().sourceTitle}
                  </Badge>

                  <Show when={prob().sourceId}>
                    <Button size="sm" variant="outline" onClick={() => props.onInspectProblemSource(prob())}>
                      <IconLocate />
                      <span>查看原卷</span>
                    </Button>
                  </Show>
                </div>
              </div>

              <div class="space-y-4 p-4 sm:p-5">
                <RichMarkdown content={prob().stemMarkdown} />

                <Show when={prob().hasCropImage && isSafePathSegment(prob().id)}>
                  <details class="text-xs text-muted">
                    <summary class="quiet-summary w-fit">查看原题配图 / 截图</summary>
                    <div class="mt-2 inline-block overflow-hidden rounded-lg bg-white p-2 outline outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10">
                      <img
                        class="block max-h-72 w-auto max-w-full object-contain"
                        src={`/api/problems/${encodePathSegment(prob().id)}/crop`}
                        alt={`习题 ${prob().problemCode} 原图`}
                      />
                    </div>
                  </details>
                </Show>

                <Show when={prob().origin === 'ai_generated' && prob().visualDescription}>
                  <RichMarkdown
                    class="text-xs leading-5 text-muted"
                    content={`**条件说明：**${prob().visualDescription.trimStart()}`}
                  />
                </Show>
              </div>
            </div>

            <form
              class="flex flex-col rounded-xl border border-separator bg-inset/65 transition-colors duration-[var(--duration-fast)] focus-within:border-accent focus-within:bg-surface"
              onSubmit={e => props.onSubmitAttempt(e)}
            >
              <textarea
                class="max-h-48 min-h-20 w-full resize-none border-0 bg-transparent px-4 pt-3.5 pb-2 text-sm leading-6 text-heading outline-none placeholder:text-muted/75"
                placeholder="输入解题过程与最终结果"
                value={props.answerText}
                onInput={e => props.onAnswerTextChange(e.currentTarget.value)}
              />
              <div class="flex flex-wrap items-center justify-between gap-2 border-t border-separator-subtle px-3 py-2">
                <div class="flex min-w-0 flex-wrap items-center gap-2">
                  <FileDropTrigger
                    size="sm"
                    placeholder="手写草稿"
                    accept="image/png,image/jpeg,image/webp"
                    onFileChange={file => props.onImageUpload(file)}
                  />

                  <Show when={props.answerImageUrl !== undefined}>
                    <span class="inline-flex h-7 items-center gap-1 rounded-[7px] border border-separator-subtle bg-inset pr-1 pl-2 text-xs text-heading">
                      <IconPaperclip class="size-3.5 text-muted" />
                      <span class="max-w-[140px] truncate">{props.answerImageName || '已附图片'}</span>
                      <IconButton label="移除附图" onClick={() => props.onClearImage()}>
                        <IconClose />
                      </IconButton>
                    </span>
                  </Show>
                </div>

                <div class="flex items-center gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => props.onToggleSolution()}>
                    {props.showSolution ? '收起解析' : '查看解析'}
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    disabled={props.grading || (!props.answerText.trim() && props.answerImageUrl === undefined)}
                  >
                    {props.grading ? '批改中…' : '提交批改'}
                  </Button>
                </div>
              </div>
            </form>

            <Show when={props.attemptFeedback}>
              {fb => (
                <div
                  class={[
                    'space-y-2 rounded-[11px] border border-separator-subtle border-l-[3px] bg-background/60 p-4',
                    fb().verdict === 'correct'
                      ? 'border-l-success'
                      : fb().verdict === 'partial'
                        ? 'border-l-warning'
                        : 'border-l-danger',
                  ]}
                >
                  <div class="flex flex-wrap items-center gap-2">
                    <Badge
                      tone={fb().verdict === 'correct' ? 'success' : fb().verdict === 'partial' ? 'warning' : 'danger'}
                    >
                      <Show when={fb().verdict === 'correct'}>
                        <IconCheck class="size-3" />
                      </Show>
                      <span>
                        {fb().verdict === 'correct'
                          ? '回答正确'
                          : fb().verdict === 'partial'
                            ? '△ 部分正确'
                            : '× 存在错误'}
                      </span>
                    </Badge>

                    <For each={fb().detectedWeaknesses}>
                      {w => (
                        <CitationChip
                          disabled={props.generatingDrill}
                          onClick={() => props.onGenerateDrill({ weaknessId: w.id })}
                        >
                          薄弱点：{w.title} → 专项出题
                        </CitationChip>
                      )}
                    </For>
                  </div>

                  <RichMarkdown content={fb().feedbackMarkdown} />
                </div>
              )}
            </Show>

            <Show when={props.showSolution}>
              <div class="space-y-4 rounded-[11px] border border-separator-subtle bg-surface p-5">
                <Show when={prob().answerMarkdown}>
                  <div>
                    <div class="mb-1.5 text-xs font-semibold text-muted">参考答案</div>
                    <RichMarkdown content={prob().answerMarkdown} />
                  </div>
                </Show>
                <Show when={prob().solutionMarkdown}>
                  <div>
                    <div class="mb-1.5 text-xs font-semibold text-muted">完整解析</div>
                    <RichMarkdown content={prob().solutionMarkdown} />
                  </div>
                </Show>
                <Show when={prob().verificationCode}>
                  <details class="text-xs text-muted">
                    <summary class="quiet-summary w-fit">查看数值验算代码</summary>
                    <pre class="mt-2 overflow-x-auto rounded-lg border border-separator-subtle bg-inset p-3 font-mono text-xs text-heading">
                      <code>{prob().verificationCode}</code>
                    </pre>
                  </details>
                </Show>
              </div>
            </Show>
          </div>
        )}
      </Show>
    </Show>
  )
}
