import type { CourseTreeNode, ProblemItem, WeaknessItem } from '../../api/client.ts'
import type { AttemptFeedback } from './ProblemPracticePane.tsx'
import { createEffect, createMemo, createSignal, onSettled, Show } from 'solid-js'
import { api } from '../../api/client.ts'
import { NoticeBanner } from '../../components/ui/Badge.tsx'
import { Select } from '../../components/ui/Field.tsx'
import { FilterPill } from '../../components/ui/FilterPill.tsx'
import { SegmentedTabs } from '../../components/ui/SegmentedTabs.tsx'
import { errorMessage, isAbortError } from '../../lib/errors.ts'
import { ProblemPracticePane } from './ProblemPracticePane.tsx'
import { WeaknessLedgerPane } from './WeaknessLedgerPane.tsx'

const originOptions = [
  { value: 'all', label: '全部来源' },
  { value: 'corpus', label: '课程真题' },
  { value: 'ai_generated', label: 'AI 突破题' },
] as const

export function PracticeWorkspace(props: {
  courseId: string
  selectedNode: CourseTreeNode | undefined
  subView: 'problems' | 'weaknesses'
  originFilter: 'all' | 'corpus' | 'ai_generated'
  focusedProblemId: string | null
  onChangeRoute: (next: {
    subView?: 'problems' | 'weaknesses'
    problemId?: string | null
    origin?: 'all' | 'corpus' | 'ai_generated'
    nodeId?: string | null
  }) => void
  onInspectProblemSource: (problem: ProblemItem) => void
  onOpenNodeNotes: (nodeId: string) => void
  onDataChanged: () => void
}) {
  const [problems, setProblems] = createSignal<ProblemItem[]>([])
  const [weaknesses, setWeaknesses] = createSignal<WeaknessItem[]>([])
  const [answerText, setAnswerText] = createSignal('')
  const [answerImageUrl, setAnswerImageUrl] = createSignal<string | undefined>()
  const [answerImageName, setAnswerImageName] = createSignal('')
  const [grading, setGrading] = createSignal(false)
  const [generatingDrill, setGeneratingDrill] = createSignal(false)
  const [showSolution, setShowSolution] = createSignal(false)
  const [attemptFeedback, setAttemptFeedback] = createSignal<AttemptFeedback | null>(null)
  const [errorMsg, setErrorMsg] = createSignal('')

  const allowedAnswerImageTypes = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp'])
  const maxEncodedImageChars = 10_000_000
  let workspaceEpoch = 0
  let problemsSeq = 0
  let weaknessesSeq = 0
  let attemptSeq = 0
  let drillSeq = 0
  let problemsAbort: AbortController | null = null
  let weaknessesAbort: AbortController | null = null
  let attemptAbort: AbortController | null = null
  let drillAbort: AbortController | null = null
  let activeImageReader: FileReader | null = null

  function invalidateImageRead() {
    activeImageReader?.abort()
    activeImageReader = null
  }

  function clearAnswerImage() {
    invalidateImageRead()
    setAnswerImageUrl(undefined)
    setAnswerImageName('')
  }

  function abortPendingWork() {
    workspaceEpoch += 1
    problemsSeq += 1
    weaknessesSeq += 1
    attemptSeq += 1
    drillSeq += 1
    problemsAbort?.abort()
    problemsAbort = null
    weaknessesAbort?.abort()
    weaknessesAbort = null
    attemptAbort?.abort()
    attemptAbort = null
    drillAbort?.abort()
    drillAbort = null
    invalidateImageRead()
    setGrading(false)
    setGeneratingDrill(false)
  }

  onSettled(() => () => {
    abortPendingWork()
  })

  async function refreshProblems(cid: string, origin: 'all' | 'corpus' | 'ai_generated', nodeId: string | undefined) {
    if (!cid) {
      return
    }
    problemsAbort?.abort()
    const controller = new AbortController()
    problemsAbort = controller
    const requestId = ++problemsSeq
    const epoch = workspaceEpoch
    try {
      const probRes = await api.listProblems(
        cid,
        {
          ...(origin !== 'all' ? { origin } : {}),
          ...(nodeId !== undefined ? { nodeId } : {}),
        },
        { signal: controller.signal },
      )
      if (
        controller.signal.aborted ||
        requestId !== problemsSeq ||
        epoch !== workspaceEpoch ||
        cid !== props.courseId
      ) {
        return
      }
      setProblems(probRes.problems)
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return
      }
      if (requestId === problemsSeq && epoch === workspaceEpoch && cid === props.courseId) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (problemsAbort === controller) {
        problemsAbort = null
      }
    }
  }

  async function refreshWeaknesses(cid: string) {
    if (!cid) {
      return
    }
    weaknessesAbort?.abort()
    const controller = new AbortController()
    weaknessesAbort = controller
    const requestId = ++weaknessesSeq
    const epoch = workspaceEpoch
    try {
      const weakRes = await api.listWeaknesses(cid, { signal: controller.signal })
      if (
        controller.signal.aborted ||
        requestId !== weaknessesSeq ||
        epoch !== workspaceEpoch ||
        cid !== props.courseId
      ) {
        return
      }
      setWeaknesses(weakRes.weaknesses)
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return
      }
      if (requestId === weaknessesSeq && epoch === workspaceEpoch && cid === props.courseId) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (weaknessesAbort === controller) {
        weaknessesAbort = null
      }
    }
  }

  async function refreshProblemsCurrent(cid = props.courseId) {
    await refreshProblems(cid, props.originFilter, props.selectedNode?.id)
  }

  const workspaceCourseId = createMemo(() => props.courseId)

  createEffect(workspaceCourseId, cid => {
    abortPendingWork()
    setProblems([])
    setWeaknesses([])
    setAnswerText('')
    clearAnswerImage()
    setAttemptFeedback(null)
    setShowSolution(false)
    setErrorMsg('')
    if (cid) {
      void refreshWeaknesses(cid)
    }
  })

  const loadParams = createMemo(
    () => ({
      cid: props.courseId,
      origin: props.originFilter,
      nodeId: props.selectedNode?.id,
    }),
    { equals: (a, b) => a.cid === b.cid && a.origin === b.origin && a.nodeId === b.nodeId },
  )

  createEffect(loadParams, ({ cid, origin, nodeId }) => {
    void refreshProblems(cid, origin, nodeId)
  })

  const focusedProblem = createMemo(() => props.focusedProblemId)

  createEffect(focusedProblem, () => {
    attemptSeq += 1
    attemptAbort?.abort()
    attemptAbort = null
    invalidateImageRead()
    setGrading(false)
    setShowSolution(false)
    setAttemptFeedback(null)
  })

  const activeProblemIndex = () => {
    const list = problems()
    const idx = list.findIndex(p => p.id === props.focusedProblemId)
    return idx >= 0 ? idx : 0
  }

  const activeProblem = () => problems()[activeProblemIndex()]

  function selectProblem(problemId: string) {
    props.onChangeRoute({ subView: 'problems', problemId })
  }

  function stepProblem(delta: number) {
    const list = problems()
    const next = list[activeProblemIndex() + delta]
    if (next) {
      selectProblem(next.id)
    }
  }

  function handleImageUpload(file: File | undefined) {
    if (!file) {
      return
    }
    invalidateImageRead()
    const mime = file.type.toLowerCase()
    if (!allowedAnswerImageTypes.has(mime)) {
      setErrorMsg('仅支持 PNG、JPEG 或 WebP 格式的草稿图片')
      return
    }
    if (file.size <= 0) {
      setErrorMsg('草稿图片为空，请重新选择')
      return
    }
    const prefixLength = `data:${file.type};base64,`.length
    const estimatedLength = prefixLength + 4 * Math.ceil(file.size / 3)
    if (estimatedLength > maxEncodedImageChars) {
      setErrorMsg('图片体积过大，请选择约 7MB 以内的 PNG/JPEG/WebP 图片')
      return
    }
    const reader = new FileReader()
    activeImageReader = reader
    reader.onload = () => {
      if (activeImageReader !== reader || typeof reader.result !== 'string') {
        return
      }
      activeImageReader = null
      if (reader.result.length > maxEncodedImageChars) {
        setErrorMsg('图片编码长度超出限制，请换一张较小的图片')
        return
      }
      setErrorMsg('')
      setAnswerImageUrl(reader.result)
      setAnswerImageName(file.name)
    }
    reader.onerror = () => {
      if (activeImageReader === reader) {
        activeImageReader = null
        setErrorMsg('读取草稿图片失败，请重试')
      }
    }
    reader.readAsDataURL(file)
  }

  async function handleSubmitAttempt(event: SubmitEvent) {
    event.preventDefault()
    const cid = props.courseId
    const prob = activeProblem()
    const imgUrl = answerImageUrl()
    if (!cid || !prob || attemptAbort !== null || (!answerText().trim() && imgUrl === undefined)) {
      return
    }
    const controller = new AbortController()
    attemptAbort = controller
    const seq = ++attemptSeq
    const epoch = workspaceEpoch
    const problemId = prob.id
    setGrading(true)
    setErrorMsg('')
    try {
      const res = await api.submitAttempt(
        cid,
        problemId,
        {
          userAnswerText: answerText().trim(),
          ...(imgUrl !== undefined ? { userAnswerImageDataUrl: imgUrl } : {}),
        },
        { signal: controller.signal },
      )
      if (
        controller.signal.aborted ||
        seq !== attemptSeq ||
        epoch !== workspaceEpoch ||
        props.courseId !== cid ||
        activeProblem()?.id !== problemId
      ) {
        return
      }
      setAttemptFeedback({
        verdict: res.verdict,
        feedbackMarkdown: res.feedbackMarkdown,
        detectedWeaknesses: res.detectedWeaknesses,
      })
      setShowSolution(true)
      await Promise.all([refreshProblemsCurrent(cid), refreshWeaknesses(cid)])
      if (epoch === workspaceEpoch && props.courseId === cid && !controller.signal.aborted) {
        props.onDataChanged()
      }
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return
      }
      if (seq === attemptSeq && epoch === workspaceEpoch && props.courseId === cid) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (attemptAbort === controller) {
        attemptAbort = null
        if (epoch === workspaceEpoch) {
          setGrading(false)
        }
      }
    }
  }

  async function handleGenerateDrill(opts: { weaknessId?: string; nodeId?: string }) {
    const cid = props.courseId
    if (!cid || drillAbort !== null) {
      return
    }
    const controller = new AbortController()
    drillAbort = controller
    const seq = ++drillSeq
    const epoch = workspaceEpoch
    setGeneratingDrill(true)
    setErrorMsg('')
    try {
      const res = await api.generateTargetedDrill(cid, opts, { signal: controller.signal })
      if (controller.signal.aborted || seq !== drillSeq || epoch !== workspaceEpoch || props.courseId !== cid) {
        return
      }
      await refreshProblemsCurrent(cid)
      if (controller.signal.aborted || seq !== drillSeq || epoch !== workspaceEpoch || props.courseId !== cid) {
        return
      }
      props.onChangeRoute({ subView: 'problems', problemId: res.problem.id })
      setAnswerText('')
      clearAnswerImage()
      setAttemptFeedback(null)
      setShowSolution(false)
      props.onDataChanged()
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return
      }
      if (seq === drillSeq && epoch === workspaceEpoch && props.courseId === cid) {
        setErrorMsg(errorMessage(error))
      }
    } finally {
      if (drillAbort === controller) {
        drillAbort = null
        if (epoch === workspaceEpoch) {
          setGeneratingDrill(false)
        }
      }
    }
  }

  async function handleToggleWeaknessResolved(w: WeaknessItem) {
    const cid = props.courseId
    if (!cid) {
      return
    }
    const epoch = workspaceEpoch
    setErrorMsg('')
    try {
      await api.resolveWeakness(w.id, w.resolvedAt === null)
      if (epoch !== workspaceEpoch || props.courseId !== cid) {
        return
      }
      await refreshWeaknesses(cid)
      if (epoch === workspaceEpoch && props.courseId === cid) {
        props.onDataChanged()
      }
    } catch (error) {
      if (epoch === workspaceEpoch && props.courseId === cid) {
        setErrorMsg(errorMessage(error))
      }
    }
  }

  const activeWeaknessCount = () => weaknesses().filter(w => w.resolvedAt === null).length

  const subViewTabs = createMemo(
    () =>
      [
        { id: 'problems', label: `题库 (${problems().length})` },
        { id: 'weaknesses', label: `薄弱点 (${activeWeaknessCount()})` },
      ] as const,
  )

  return (
    <div class="thin-scroll flex-1 overflow-x-clip overflow-y-auto px-4 py-5 sm:px-6 sm:py-6">
      <div class="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <SegmentedTabs
            role="group"
            ariaLabel="刷题视图"
            items={subViewTabs()}
            value={props.subView}
            onChange={v => props.onChangeRoute({ subView: v })}
          />

          <Show when={props.subView === 'problems'}>
            <div class="flex items-center gap-2">
              <Show when={props.selectedNode}>
                {node => (
                  <FilterPill
                    active
                    tone="accent"
                    removable
                    removeLabel="清除章节筛选"
                    onClick={() => props.onChangeRoute({ nodeId: null })}
                  >
                    章节：{node().title.slice(0, 10)}
                  </FilterPill>
                )}
              </Show>

              <Select
                size="sm"
                variant="ghost"
                aria-label="筛选题目来源"
                options={originOptions}
                value={props.originFilter}
                onChange={v => props.onChangeRoute({ origin: v as 'all' | 'corpus' | 'ai_generated' })}
              />
            </div>
          </Show>
        </div>

        <Show when={errorMsg()}>
          <NoticeBanner tone="danger">{errorMsg()}</NoticeBanner>
        </Show>

        <Show when={props.subView === 'problems'}>
          <ProblemPracticePane
            problems={problems()}
            selectedNode={props.selectedNode}
            activeProblemIndex={activeProblemIndex()}
            activeProblem={activeProblem()}
            answerText={answerText()}
            answerImageUrl={answerImageUrl()}
            answerImageName={answerImageName()}
            grading={grading()}
            generatingDrill={generatingDrill()}
            showSolution={showSolution()}
            attemptFeedback={attemptFeedback()}
            onSelectProblem={selectProblem}
            onStepProblem={stepProblem}
            onInspectProblemSource={props.onInspectProblemSource}
            onAnswerTextChange={setAnswerText}
            onImageUpload={handleImageUpload}
            onClearImage={clearAnswerImage}
            onToggleSolution={() => setShowSolution(v => !v)}
            onSubmitAttempt={e => void handleSubmitAttempt(e)}
            onGenerateDrill={opts => void handleGenerateDrill(opts)}
          />
        </Show>

        <Show when={props.subView === 'weaknesses'}>
          <WeaknessLedgerPane
            weaknesses={weaknesses()}
            selectedNode={props.selectedNode}
            generatingDrill={generatingDrill()}
            onGenerateDrill={opts => void handleGenerateDrill(opts)}
            onOpenNodeNotes={props.onOpenNodeNotes}
            onToggleWeaknessResolved={w => void handleToggleWeaknessResolved(w)}
          />
        </Show>
      </div>
    </div>
  )
}
