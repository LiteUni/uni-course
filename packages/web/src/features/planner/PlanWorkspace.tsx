import type { CourseTreeNode, StudyPlan } from '../../api/client.ts'
import type { CitationTarget } from '../../components/RichMarkdown.tsx'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { api } from '../../api/client.ts'
import { RichMarkdown } from '../../components/RichMarkdown.tsx'
import { Badge, NoticeBanner } from '../../components/ui/Badge.tsx'
import { Button } from '../../components/ui/Button.tsx'
import { Checkbox } from '../../components/ui/Checkbox.tsx'
import { CitationChip } from '../../components/ui/CitationChip.tsx'
import { EmptyState } from '../../components/ui/EmptyState.tsx'
import { Input } from '../../components/ui/Field.tsx'
import { FilterPill } from '../../components/ui/FilterPill.tsx'
import { ProgressRing } from '../../components/ui/ProgressRing.tsx'
import { SegmentedTabs } from '../../components/ui/SegmentedTabs.tsx'
import { errorMessage, isAbortError } from '../../lib/errors.ts'
import { formatTimecode } from '../../ui/format.ts'
import { useCourseDataCoordinator } from '../desk/courseDataCoordinator.ts'

const planModeOptions = [
  { id: 'preview', label: '预习' },
  { id: 'review', label: '复习' },
] as const

function PlanStepsCard(props: {
  plan: StudyPlan
  toggling: boolean
  problemCodeById: Record<string, string>
  onToggleStep: (planId: string, stepOrder: number, completed: boolean) => void
  onOpenCitation: (target: CitationTarget) => void
  onOpenProblem: (problemId: string) => void
  onOpenNodeNotes: (nodeId: string) => void
}) {
  return (
    <div class="divide-y divide-separator-subtle">
      <For each={props.plan.steps} keyed={step => step.stepOrder}>
        {step => (
          <div class="flex flex-col gap-2 px-4 py-3.5">
            <div class="flex items-start gap-2.5">
              <Checkbox
                checked={step().completed}
                disabled={props.toggling}
                aria-label={`完成步骤 ${step().title}`}
                class="mt-0.5"
                onChange={checked => props.onToggleStep(props.plan.id, step().stepOrder, checked)}
              />
              <div class="min-w-0 flex-1">
                <div class={['text-sm font-semibold text-heading', step().completed && 'text-muted line-through']}>
                  {step().stepOrder}. {step().title}
                </div>
                <RichMarkdown
                  class="mt-0.5 text-xs leading-5 text-muted"
                  content={step().objective}
                  onCiteClick={props.onOpenCitation}
                />
              </div>
            </div>

            <Show when={step().keyFormulas.length > 0}>
              <div class="pl-6.5">
                <RichMarkdown
                  content={step()
                    .keyFormulas.map(f => {
                      const t = f.trim()
                      return `- ${t.includes('$') || t.includes('\\(') || t.includes('\\[') ? t : `$${t}$`}`
                    })
                    .join('\n')}
                />
              </div>
            </Show>

            <Show
              when={
                step().nodeId !== null ||
                step().mustReadPages.length > 0 ||
                step().mediaClips.length > 0 ||
                step().recommendedProblemIds.length > 0
              }
            >
              <div class="flex flex-wrap gap-1.5 pl-6.5">
                <Show when={step().nodeId !== null}>
                  <Button size="sm" variant="accent-soft" onClick={() => props.onOpenNodeNotes(step().nodeId!)}>
                    打开本节讲义
                  </Button>
                </Show>
                <For each={step().mustReadPages} keyed={p => `${p.sourceId}:${p.pageStart}-${p.pageEnd}`}>
                  {p => (
                    <CitationChip
                      kind="page"
                      onClick={() =>
                        props.onOpenCitation({
                          kind: 'page',
                          sourceId: p().sourceId,
                          pageNumber: p().pageStart,
                        })
                      }
                    >
                      {p().sourceTitle} P{p().pageStart}
                      {p().pageEnd > p().pageStart ? `-${p().pageEnd}` : ''}
                    </CitationChip>
                  )}
                </For>
                <For each={step().mediaClips} keyed={c => `${c.sourceId}:${c.startSec}:${c.endSec}`}>
                  {c => (
                    <CitationChip
                      kind="media"
                      onClick={() =>
                        props.onOpenCitation({
                          kind: 'media',
                          sourceId: c().sourceId,
                          startSec: c().startSec,
                          endSec: c().endSec,
                        })
                      }
                    >
                      {c().sourceTitle} {formatTimecode(c().startSec)}
                    </CitationChip>
                  )}
                </For>
                <For each={step().recommendedProblemIds}>
                  {(pid, idx) => (
                    <Button size="sm" variant="outline" onClick={() => props.onOpenProblem(pid)}>
                      {props.problemCodeById[pid] !== undefined
                        ? `习题 ${props.problemCodeById[pid]}`
                        : `自测题 #${idx() + 1}`}
                    </Button>
                  )}
                </For>
              </div>
            </Show>

            <Show when={step().selfCheckPrompt}>
              <div class="pl-6.5">
                <RichMarkdown
                  class="text-xs leading-5 text-muted"
                  content={`**自检：**${step().selfCheckPrompt.trimStart()}`}
                  onCiteClick={props.onOpenCitation}
                />
              </div>
            </Show>
          </div>
        )}
      </For>
    </div>
  )
}

function ArchivedPlanItem(props: {
  plan: StudyPlan
  toggling: boolean
  problemCodeById: Record<string, string>
  onSelectPlanId: (planId: string) => void
  onToggleStep: (planId: string, stepOrder: number, completed: boolean) => void
  onOpenCitation: (target: CitationTarget) => void
  onOpenProblem: (problemId: string) => void
  onOpenNodeNotes: (nodeId: string) => void
}) {
  const [hasOpened, setHasOpened] = createSignal(false)
  const doneCount = createMemo(() => {
    let count = 0
    for (const s of props.plan.steps) {
      if (s.completed) {
        count += 1
      }
    }
    return count
  })

  return (
    <details
      class="overflow-hidden rounded-[11px] border border-separator-subtle bg-surface"
      onToggle={e => {
        if (e.currentTarget.open) {
          setHasOpened(true)
        }
      }}
    >
      <summary class="quiet-summary justify-between px-3 py-2.5">
        <span class="min-w-0 flex-1 truncate font-medium text-heading">
          [{props.plan.mode === 'preview' ? '预习' : '复习'}] {props.plan.title}
        </span>
        <div class="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            onClick={e => {
              e.preventDefault()
              props.onSelectPlanId(props.plan.id)
            }}
          >
            查看
          </Button>
          <Badge tone="neutral">
            {doneCount()} / {props.plan.steps.length}
          </Badge>
        </div>
      </summary>
      <Show when={hasOpened()}>
        <div class="border-t border-separator-subtle">
          <PlanStepsCard
            plan={props.plan}
            toggling={props.toggling}
            problemCodeById={props.problemCodeById}
            onToggleStep={props.onToggleStep}
            onOpenCitation={props.onOpenCitation}
            onOpenProblem={props.onOpenProblem}
            onOpenNodeNotes={props.onOpenNodeNotes}
          />
        </div>
      </Show>
    </details>
  )
}

export function PlanWorkspace(props: {
  courseId: string
  nodes: CourseTreeNode[]
  selectedNodeId: string | null
  activePlanId?: string | undefined
  onSelectPlanId: (planId: string | undefined, replace?: boolean) => void
  onOpenNodeNotes: (nodeId: string) => void
  onOpenCitation: (target: CitationTarget) => void
  onOpenProblem: (problemId: string) => void
  onPlansChanged: () => void
}) {
  const [plans, setPlans] = createSignal<StudyPlan[]>([])
  const [problemCodes, setProblemCodes] = createSignal<Record<string, string>>({})
  const [mode, setMode] = createSignal<'preview' | 'review'>('preview')
  const [selectedNodeIds, setSelectedNodeIds] = createSignal<string[]>([])
  const [focusNote, setFocusNote] = createSignal('')
  const [generating, setGenerating] = createSignal(false)
  const [toggling, setToggling] = createSignal(false)
  const [errorMsg, setErrorMsg] = createSignal('')
  const coordinator = useCourseDataCoordinator()
  let plansAbort: AbortController | null = null
  let generateAbort: AbortController | null = null
  let toggleAbort: AbortController | null = null
  let workspaceEpoch = 0
  let togglingInFlight = false

  function abortWorkspaceRequests() {
    workspaceEpoch += 1
    plansAbort?.abort()
    plansAbort = null
    generateAbort?.abort()
    generateAbort = null
    toggleAbort?.abort()
    toggleAbort = null
    togglingInFlight = false
    setGenerating(false)
    setToggling(false)
  }

  onSettled(() => () => {
    abortWorkspaceRequests()
  })

  async function refreshPlans(courseId: string) {
    plansAbort?.abort()
    const controller = new AbortController()
    plansAbort = controller
    const epoch = workspaceEpoch
    try {
      const [loadedPlans, probRes] = await Promise.all([
        coordinator !== null
          ? coordinator.loadPlans(courseId, { signal: controller.signal })
          : api.listPlans(courseId, { signal: controller.signal }).then(r => r.plans),
        api.listProblems(courseId, undefined, { signal: controller.signal }),
      ])
      if (controller.signal.aborted || epoch !== workspaceEpoch || courseId !== props.courseId) {
        return
      }
      setPlans(loadedPlans)
      const nextCodes: Record<string, string> = {}
      for (const prob of probRes.problems) {
        nextCodes[prob.id] = prob.problemCode
      }
      setProblemCodes(nextCodes)
    } catch (error) {
      const wasAborted = controller.signal.aborted || isAbortError(error)
      controller.abort()
      if (wasAborted) {
        return
      }
      if (epoch === workspaceEpoch && courseId === props.courseId) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (plansAbort === controller) {
        plansAbort = null
      }
    }
  }

  const workspaceCourseId = createMemo(() => props.courseId)

  createEffect(workspaceCourseId, cid => {
    abortWorkspaceRequests()
    setPlans([])
    setProblemCodes({})
    setSelectedNodeIds([])
    setFocusNote('')
    setErrorMsg('')
    if (cid) {
      void refreshPlans(cid)
    }
  })

  const selectedNode = createMemo(() => props.selectedNodeId)

  createEffect(selectedNode, nodeId => {
    if (nodeId !== null) {
      setSelectedNodeIds([nodeId])
    }
  })

  const chapterNodes = createMemo(() => props.nodes.filter(n => n.level <= 2))
  const selectedNodeIdSet = createMemo(() => new Set(selectedNodeIds()))
  const latestPlan = createMemo(() => {
    const targetId = props.activePlanId
    if (targetId !== undefined && targetId !== '') {
      const match = plans().find(p => p.id === targetId)
      if (match) {
        return match
      }
    }
    return plans()[0]
  })
  const archivedPlans = createMemo(() => {
    const cur = latestPlan()
    return cur ? plans().filter(p => p.id !== cur.id) : []
  })

  function toggleNode(nodeId: string) {
    setSelectedNodeIds(prev => (prev.includes(nodeId) ? prev.filter(id => id !== nodeId) : [...prev, nodeId]))
  }

  async function handleGenerate(event: SubmitEvent) {
    event.preventDefault()
    const cid = props.courseId
    if (!cid || generateAbort !== null) {
      return
    }
    const controller = new AbortController()
    generateAbort = controller
    const epoch = workspaceEpoch
    setGenerating(true)
    setErrorMsg('')
    try {
      const res = await api.createPlan(
        cid,
        {
          mode: mode(),
          ...(selectedNodeIds().length > 0 ? { scopeNodeIds: selectedNodeIds() } : {}),
          ...(focusNote().trim() ? { focusNote: focusNote().trim() } : {}),
        },
        { signal: controller.signal },
      )
      if (controller.signal.aborted || epoch !== workspaceEpoch || props.courseId !== cid) {
        return
      }
      const nextList = [res.plan, ...plans()]
      setPlans(nextList)
      coordinator?.publishPlans(cid, nextList)
      setFocusNote('')
      props.onSelectPlanId(res.plan.id, false)
      props.onPlansChanged()
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return
      }
      if (epoch === workspaceEpoch && props.courseId === cid) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (generateAbort === controller) {
        generateAbort = null
        if (epoch === workspaceEpoch) {
          setGenerating(false)
        }
      }
    }
  }

  async function handleToggleStep(planId: string, stepOrder: number, completed: boolean) {
    const cid = props.courseId
    if (!cid || togglingInFlight) {
      return
    }
    togglingInFlight = true
    setToggling(true)
    setErrorMsg('')
    const controller = new AbortController()
    toggleAbort = controller
    const epoch = workspaceEpoch
    try {
      const res = await api.togglePlanStep(planId, stepOrder, completed, { signal: controller.signal })
      if (controller.signal.aborted || epoch !== workspaceEpoch || props.courseId !== cid) {
        return
      }
      const nextList = plans().map(p => (p.id === planId ? res.plan : p))
      setPlans(nextList)
      coordinator?.publishPlans(cid, nextList)
      props.onPlansChanged()
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return
      }
      if (epoch === workspaceEpoch && props.courseId === cid) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (toggleAbort === controller) {
        toggleAbort = null
        if (epoch === workspaceEpoch) {
          togglingInFlight = false
          setToggling(false)
        }
      }
    }
  }

  return (
    <div class="thin-scroll flex-1 overflow-x-clip overflow-y-auto px-4 py-5 sm:px-6 sm:py-6">
      <div class="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-5">
        <form class="space-y-2.5" onSubmit={e => void handleGenerate(e)}>
          <div class="flex flex-wrap items-center gap-2">
            <SegmentedTabs
              role="group"
              ariaLabel="规划模式"
              items={planModeOptions}
              value={mode()}
              onChange={next => setMode(next)}
            />

            <Input
              class="min-w-[180px] flex-1"
              placeholder={
                mode() === 'preview' ? '预习目标，如：掌握组合变形前置公式' : '复习目标，如：突击应力状态与强度理论'
              }
              value={focusNote()}
              onInput={e => setFocusNote(e.currentTarget.value)}
            />

            <Button type="submit" variant="primary" disabled={generating()}>
              {generating() ? '生成中…' : '生成路线'}
            </Button>
          </div>

          <Show when={chapterNodes().length > 0}>
            <details class="text-xs text-muted">
              <summary class="quiet-summary w-fit">
                {selectedNodeIds().length > 0
                  ? `限定章节范围（已选 ${selectedNodeIds().length} 节）`
                  : '限定章节范围（默认全课）'}
              </summary>
              <div class="flex flex-wrap gap-1.5 pt-2">
                <For each={chapterNodes()} keyed={node => node.id}>
                  {node => {
                    const picked = () => selectedNodeIdSet().has(node().id)
                    return (
                      <FilterPill active={picked()} onClick={() => toggleNode(node().id)}>
                        {node().title}
                      </FilterPill>
                    )
                  }}
                </For>
              </div>
            </details>
          </Show>

          <Show when={errorMsg()}>
            <NoticeBanner tone="danger">{errorMsg()}</NoticeBanner>
          </Show>
        </form>

        <Show
          when={latestPlan()}
          fallback={<EmptyState description="设定预习或复习目标后生成路线，系统会结合章节依赖与薄弱点排列学习步骤。" />}
        >
          {plan => {
            const doneCount = () => plan().steps.filter(s => s.completed).length
            return (
              <section class="overflow-hidden rounded-[11px] border border-separator-subtle bg-surface">
                <div class="flex items-center justify-between gap-3 border-b border-separator-subtle bg-background/45 px-4 py-3">
                  <div class="flex min-w-0 flex-1 items-center gap-2">
                    <Badge tone={plan().mode === 'preview' ? 'accent' : 'warning'}>
                      {plan().mode === 'preview' ? '预习' : '复习'}
                    </Badge>
                    <h3 class="min-w-0 flex-1 truncate text-sm font-semibold text-heading">{plan().title}</h3>
                  </div>
                  <div class="flex shrink-0 items-center gap-2 text-xs text-muted tabular-nums">
                    <ProgressRing
                      progress={plan().steps.length > 0 ? doneCount() / plan().steps.length : 0}
                      size={18}
                      strokeWidth={2}
                      label={`完成进度 ${doneCount()} / ${plan().steps.length}`}
                    />
                    <span>
                      {doneCount()} / {plan().steps.length}
                    </span>
                  </div>
                </div>

                <PlanStepsCard
                  plan={plan()}
                  toggling={toggling()}
                  problemCodeById={problemCodes()}
                  onToggleStep={(pid, order, completed) => void handleToggleStep(pid, order, completed)}
                  onOpenCitation={props.onOpenCitation}
                  onOpenProblem={props.onOpenProblem}
                  onOpenNodeNotes={props.onOpenNodeNotes}
                />
              </section>
            )
          }}
        </Show>

        <Show when={archivedPlans().length > 0}>
          <div class="space-y-2">
            <For each={archivedPlans()} keyed={p => p.id}>
              {plan => (
                <ArchivedPlanItem
                  plan={plan()}
                  toggling={toggling()}
                  problemCodeById={problemCodes()}
                  onSelectPlanId={id => props.onSelectPlanId(id, false)}
                  onToggleStep={(pid, order, completed) => void handleToggleStep(pid, order, completed)}
                  onOpenCitation={props.onOpenCitation}
                  onOpenProblem={props.onOpenProblem}
                  onOpenNodeNotes={props.onOpenNodeNotes}
                />
              )}
            </For>
          </div>
        </Show>
      </div>
    </div>
  )
}
