import type { StudyNoteDetail } from '../../api/client.ts'
import type { CitationTarget } from '../../components/RichMarkdown.tsx'
import { createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { RichMarkdown } from '../../components/RichMarkdown.tsx'
import { Badge } from '../../components/ui/Badge.tsx'
import { Button } from '../../components/ui/Button.tsx'

type CornellModule = StudyNoteDetail['modules'][number]

export function CornellModuleCard(props: {
  module: CornellModule
  concealed: boolean
  revealedRows: Readonly<Record<string, boolean>>
  revealedAnswers: Readonly<Record<string, boolean>>
  deferOffscreen?: boolean
  onToggleRowReveal: (rowKey: string) => void
  onToggleAnswerReveal: (rowKey: string) => void
  onOpenCitation: (target: CitationTarget) => void
  onAskAboutModule: (draftQuestion: string) => void
}) {
  let sectionRef: HTMLElement | undefined
  const [intersected, setIntersected] = createSignal(false)
  const shouldDefer = () => props.deferOffscreen === true && typeof IntersectionObserver !== 'undefined'
  const rowsMounted = () => intersected() || !shouldDefer()

  onSettled(() => {
    if (!untrack(shouldDefer) || untrack(intersected) || sectionRef === undefined) {
      return
    }
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setIntersected(true)
          observer.disconnect()
        }
      },
      { rootMargin: '320px 0px' },
    )
    observer.observe(sectionRef)
    return () => observer.disconnect()
  })

  return (
    <section
      ref={sectionRef}
      id={props.module.id}
      class={['scroll-mt-6 py-5 first:pt-1', props.deferOffscreen === true && 'cv-auto']}
    >
      <header class="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <div class="flex min-w-0 items-baseline gap-2">
          <span class="cornell-module-num font-mono text-sm font-semibold tabular-nums">{props.module.number}</span>
          <h3 class="text-[15px] font-semibold text-heading">{props.module.title}</h3>
          <Show when={props.module.subtitle}>
            <span class="hidden text-xs text-muted sm:inline">{props.module.subtitle}</span>
          </Show>
        </div>

        <div class="flex shrink-0 items-center gap-1.5">
          <Show when={props.module.kind === 'self_test'}>
            <Badge tone="warning">自测</Badge>
          </Show>
          <Show when={props.module.kind === 'examples'}>
            <Badge tone="accent">例题</Badge>
          </Show>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => props.onAskAboutModule(`围绕讲义模块「${props.module.number} ${props.module.title}」：`)}
          >
            追问
          </Button>
        </div>
      </header>

      <Show
        when={rowsMounted()}
        fallback={
          <div
            aria-hidden="true"
            style={{ 'min-height': `${Math.max(1, props.module.rows.length) * 120}px` }}
            class="border-t border-separator-subtle py-4 text-xs text-muted"
          >
            滚动至此模块时渲染内容…
          </div>
        }
      >
        <div class="divide-y divide-separator-subtle border-t border-separator-subtle">
          <For each={props.module.rows}>
            {(row, rowIdx) => {
              const rowKey = () => `${props.module.id}:${rowIdx()}`
              const isConcealable = () => props.module.kind !== 'self_test' && props.concealed
              const isRowRevealed = () => !isConcealable() || Boolean(props.revealedRows[rowKey()])
              const isAnswerOpen = () => Boolean(props.revealedAnswers[rowKey()])

              return (
                <div class="grid grid-cols-1 md:grid-cols-[13.5rem_minmax(0,1fr)]">
                  <div class="py-3 md:border-r md:border-separator-subtle md:pr-4">
                    <div class="text-[13px] font-semibold text-heading">{row.cueTitle}</div>
                    <RichMarkdown
                      class="cornell-cue-text mt-1 text-xs leading-5 text-pretty"
                      content={row.cueQuestion}
                      onCiteClick={props.onOpenCitation}
                    />
                  </div>

                  <div class="relative min-w-0 py-3 md:pl-5">
                    <div
                      class={[
                        'transition-[filter,opacity] duration-[var(--duration-moderate)]',
                        !isRowRevealed() && 'pointer-events-none opacity-25 blur-xs select-none',
                      ]}
                    >
                      <RichMarkdown content={row.noteMarkdown} onCiteClick={props.onOpenCitation} />

                      <Show when={row.answerMarkdown !== undefined && row.answerMarkdown !== ''}>
                        <div class="mt-3 border-t border-separator-subtle pt-2.5">
                          <Button
                            size="sm"
                            variant={isAnswerOpen() ? 'accent-soft' : 'outline'}
                            aria-expanded={isAnswerOpen()}
                            onClick={() => props.onToggleAnswerReveal(rowKey())}
                          >
                            {isAnswerOpen() ? '收起参考答案' : '查看参考答案'}
                          </Button>

                          <Show when={isAnswerOpen()}>
                            <div class="mt-2.5 rounded-lg border border-separator-subtle bg-background/50 p-3">
                              <RichMarkdown content={row.answerMarkdown ?? ''} onCiteClick={props.onOpenCitation} />
                            </div>
                          </Show>
                        </div>
                      </Show>
                    </div>

                    <Show when={!isRowRevealed()}>
                      <button
                        type="button"
                        onClick={() => props.onToggleRowReveal(rowKey())}
                        class="absolute inset-0 flex cursor-pointer items-center justify-center bg-surface/40 text-xs font-medium text-heading transition-colors duration-[var(--duration-fast)] hover:bg-surface/20"
                      >
                        <span class="rounded-lg border border-separator bg-elevated px-3 py-1.5">
                          先看左侧线索回想，点击揭开笔记
                        </span>
                      </button>
                    </Show>
                  </div>
                </div>
              )
            }}
          </For>
        </div>
      </Show>
    </section>
  )
}
