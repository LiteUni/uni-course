import { cleanup, fireEvent, render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client.ts'
import { PracticeWorkspace } from './PracticeWorkspace.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const problem1 = {
  id: 'prob-1',
  courseId: 'c1',
  sourceId: null,
  sourceTitle: '物理化学作业',
  nodeIds: ['node-1'],
  origin: 'corpus' as const,
  problemCode: '1-1',
  stemMarkdown: '求系统熵变',
  visualDescription: '',
  hasCropImage: false,
  pageNumber: null,
  bbox: null,
  answerMarkdown: '$\\Delta S = 0$',
  solutionMarkdown: '',
  verificationCode: '',
  targetWeaknessId: null,
  latestAttempt: null,
  createdAt: '2026-12-11T00:00:00Z',
}

const problem2 = {
  ...problem1,
  id: 'prob-2',
  problemCode: '1-2',
  stemMarkdown: '求亥姆霍兹自由能',
}

describe('practiceWorkspace upload guards and cross-course request isolation', () => {
  it('validates answer image MIME and size before FileReader and drops stale onload after switching problems', async () => {
    vi.spyOn(api, 'listProblems').mockResolvedValue({ problems: [problem1, problem2] })
    vi.spyOn(api, 'listWeaknesses').mockResolvedValue({ weaknesses: [] })

    const readCalls: MockFileReader[] = []
    class MockFileReader {
      result: string | null = null
      onload: ((ev: ProgressEvent<FileReader>) => void) | null = null
      onerror: ((ev: ProgressEvent<FileReader>) => void) | null = null
      abort = vi.fn()
      readAsDataURL = vi.fn(() => {
        readCalls.push(this)
      })
    }
    vi.stubGlobal('FileReader', MockFileReader)

    try {
      const [focusedId, setFocusedId] = createSignal<string | null>('prob-1')
      const view = render(() => (
        <PracticeWorkspace
          courseId="c1"
          selectedNode={undefined}
          subView="problems"
          originFilter="all"
          focusedProblemId={focusedId()}
          onChangeRoute={next => {
            if (next.problemId !== undefined) {
              setFocusedId(next.problemId)
            }
          }}
          onInspectProblemSource={vi.fn()}
          onOpenNodeNotes={vi.fn()}
          onDataChanged={vi.fn()}
        />
      ))

      await waitFor(() => {
        expect(view.getByText('求系统熵变')).toBeInTheDocument()
      })

      const fileInput = view.container.querySelector<HTMLInputElement>('input[type="file"]')!
      const wrongType = new File(['abc'], 'notes.txt', { type: 'text/plain' })
      fireEvent.change(fileInput, { target: { files: [wrongType] } })
      flush()
      expect(view.getByText('仅支持 PNG、JPEG 或 WebP 格式的草稿图片')).toBeInTheDocument()
      expect(readCalls).toHaveLength(0)

      const hugeImg = new File(['x'], 'huge.png', { type: 'image/png' })
      Object.defineProperty(hugeImg, 'size', { value: 8 * 1024 * 1024 })
      fireEvent.change(fileInput, { target: { files: [hugeImg] } })
      flush()
      expect(view.getByText('图片体积过大，请选择约 7MB 以内的 PNG/JPEG/WebP 图片')).toBeInTheDocument()
      expect(readCalls).toHaveLength(0)

      const validImg = new File(['pngdata'], 'draft.png', { type: 'image/png' })
      fireEvent.change(fileInput, { target: { files: [validImg] } })
      flush()
      expect(readCalls).toHaveLength(1)

      // Switching problem aborts active FileReader and ignores late onload
      setFocusedId('prob-2')
      flush()
      await waitFor(() => {
        expect(view.getByText('求亥姆霍兹自由能')).toBeInTheDocument()
      })
      expect(readCalls[0]!.abort).toHaveBeenCalledTimes(1)

      readCalls[0]!.result = 'data:image/png;base64,abc'
      readCalls[0]!.onload?.({} as ProgressEvent<FileReader>)
      flush()
      expect(view.queryByText('draft.png')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('aborts in-flight attempt grading and drill generation when switching courses', async () => {
    vi.spyOn(api, 'listProblems').mockImplementation(async cid => ({
      problems: cid === 'c1' ? [problem1] : [],
    }))
    vi.spyOn(api, 'listWeaknesses').mockResolvedValue({ weaknesses: [] })

    let attemptSignal: AbortSignal | undefined
    vi.spyOn(api, 'submitAttempt').mockImplementation(async (_cid, _pid, _payload, options) => {
      attemptSignal = options?.signal
      return new Promise(() => {})
    })

    let drillSignal: AbortSignal | undefined
    vi.spyOn(api, 'generateTargetedDrill').mockImplementation(async (_cid, _payload, options) => {
      drillSignal = options?.signal
      return new Promise(() => {})
    })

    const [courseId, setCourseId] = createSignal('c1')
    const onDataChanged = vi.fn()

    const view = render(() => (
      <PracticeWorkspace
        courseId={courseId()}
        selectedNode={{
          id: 'node-1',
          courseId: 'c1',
          sourceId: null,
          sourceTitle: '物理化学课件',
          parentId: null,
          orderIndex: 1,
          level: 1,
          kind: 'chapter',
          title: '热力学',
          summary: '',
          keyFormulas: [],
          prerequisites: [],
          pageStart: 1,
          pageEnd: 5,
          timeStartSec: null,
          timeEndSec: null,
          masteryStatus: 'learning',
          accuracyScore: 0,
          activeWeaknessCount: 0,
          problemCount: 1,
          anchoredEvidenceCount: 0,
        }}
        subView="problems"
        originFilter="all"
        focusedProblemId="prob-1"
        onChangeRoute={vi.fn()}
        onInspectProblemSource={vi.fn()}
        onOpenNodeNotes={vi.fn()}
        onDataChanged={onDataChanged}
      />
    ))

    await waitFor(() => {
      expect(view.getByText('求系统熵变')).toBeInTheDocument()
    })

    fireEvent.input(view.getByPlaceholderText('输入解题过程与最终结果'), { target: { value: '我的解答' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '提交批改' }))
    await waitFor(() => {
      expect(attemptSignal).toBeDefined()
    })

    // Generate targeted drill while grading? Or switch to empty course/node? Check weaknesses tab or empty node button after switching
    setCourseId('c2')
    flush()
    expect(attemptSignal?.aborted).toBe(true)

    await waitFor(() => {
      expect(view.getByRole('button', { name: '就「热力学」AI 出题' })).toBeInTheDocument()
    })
    fireEvent.click(view.getByRole('button', { name: '就「热力学」AI 出题' }))
    await waitFor(() => {
      expect(drillSignal).toBeDefined()
    })
    setCourseId('c1')
    flush()
    expect(drillSignal?.aborted).toBe(true)
  })
})
