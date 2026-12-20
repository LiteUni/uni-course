import { cleanup, fireEvent, render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client.ts'
import { PlanWorkspace } from './PlanWorkspace.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const planLatest = {
  id: 'plan-1',
  courseId: 'c1',
  mode: 'review' as const,
  title: '物理化学总复习',
  focusNote: '',
  createdAt: '2026-12-11T00:00:00Z',
  steps: [
    {
      stepOrder: 1,
      title: '热力学第一定律',
      nodeId: null,
      objective: '掌握焓变计算',
      keyFormulas: [],
      completed: false,
      selfCheckPrompt: '',
      mustReadPages: [],
      mediaClips: [],
      recommendedProblemIds: [],
    },
  ],
}

const planArchived = {
  id: 'plan-old',
  courseId: 'c1',
  mode: 'preview' as const,
  title: '早期预习路线',
  focusNote: '',
  createdAt: '2026-12-01T00:00:00Z',
  steps: [
    {
      stepOrder: 1,
      title: '归档步骤一',
      nodeId: null,
      objective: '复习引言',
      keyFormulas: [],
      completed: false,
      selfCheckPrompt: '',
      mustReadPages: [],
      mediaClips: [],
      recommendedProblemIds: [],
    },
  ],
}

describe('planWorkspace lazy archived rendering and cross-course isolation', () => {
  it('defers archived plan step DOM until <details> opens and drops stale generate/toggle completions across courseId switches', async () => {
    vi.spyOn(api, 'listProblems').mockResolvedValue({ problems: [] })
    vi.spyOn(api, 'listPlans').mockImplementation(async cid => ({
      plans: cid === 'c1' ? [planLatest, planArchived] : [],
    }))

    let createSignalRef: AbortSignal | undefined
    let resolveCreate!: (val: { plan: typeof planLatest }) => void
    vi.spyOn(api, 'createPlan').mockImplementation(async (_cid, _payload, options) => {
      createSignalRef = options?.signal
      return new Promise(resolve => {
        resolveCreate = resolve
      })
    })

    let toggleSignalRef: AbortSignal | undefined
    vi.spyOn(api, 'togglePlanStep').mockImplementation(async (_pid, _order, _done, options) => {
      toggleSignalRef = options?.signal
      return new Promise(() => {})
    })

    const [courseId, setCourseId] = createSignal('c1')
    const onSelectPlanId = vi.fn()
    const onPlansChanged = vi.fn()

    const view = render(() => (
      <PlanWorkspace
        courseId={courseId()}
        nodes={[]}
        selectedNodeId={null}
        onSelectPlanId={onSelectPlanId}
        onOpenNodeNotes={vi.fn()}
        onOpenCitation={vi.fn()}
        onOpenProblem={vi.fn()}
        onPlansChanged={onPlansChanged}
      />
    ))

    await waitFor(() => {
      expect(view.getByText(/热力学第一定律/)).toBeInTheDocument()
      expect(view.getByText(/早期预习路线/)).toBeInTheDocument()
    })

    // Archived step checklist must not mount while <details> stays closed
    expect(view.queryByRole('checkbox', { name: '完成步骤 归档步骤一' })).toBeNull()

    const details = view.getByText(/早期预习路线/).closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
    flush()
    expect(view.getByRole('checkbox', { name: '完成步骤 归档步骤一' })).toBeInTheDocument()

    // Concurrent generate + step toggle on c1 must abort when switching to c2
    fireEvent.click(view.getByRole('button', { name: '生成路线' }))
    fireEvent.click(view.getByRole('checkbox', { name: '完成步骤 热力学第一定律' }))
    await waitFor(() => {
      expect(createSignalRef).toBeDefined()
      expect(toggleSignalRef).toBeDefined()
    })

    onSelectPlanId.mockClear()
    onPlansChanged.mockClear()
    setCourseId('c2')
    flush()

    expect(createSignalRef?.aborted).toBe(true)
    expect(toggleSignalRef?.aborted).toBe(true)

    resolveCreate({ plan: { ...planLatest, id: 'plan-c1-late' } })
    await Promise.resolve()
    await Promise.resolve()
    flush()

    expect(onSelectPlanId).not.toHaveBeenCalled()
    expect(onPlansChanged).not.toHaveBeenCalled()
  })
})
