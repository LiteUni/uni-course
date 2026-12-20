import { cleanup, fireEvent, render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client.ts'
import { NotesWorkspace } from './NotesWorkspace.tsx'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

const cetNoteSummary = {
  id: 'note-cet6',
  courseId: 'c-cet6',
  nodeId: null,
  scopeNodeIds: [],
  mode: 'review' as const,
  title: '大学英语六级 · 翻译与写作复习讲义',
  subtitle: 'CET-6 模板',
  moduleCount: 1,
  createdAt: '2026-12-11T00:00:00Z',
  updatedAt: '2026-12-11T00:00:00Z',
}

const mechNoteSummary = {
  id: 'note-mech',
  courseId: 'c-mech',
  nodeId: null,
  scopeNodeIds: [],
  mode: 'preview' as const,
  title: '材料力学的任务与研究对象',
  subtitle: '第 1 章',
  moduleCount: 1,
  createdAt: '2026-12-10T00:00:00Z',
  updatedAt: '2026-12-10T00:00:00Z',
}

function makeNoteDetail(summary: typeof cetNoteSummary | typeof mechNoteSummary) {
  return {
    ...summary,
    modules: [
      {
        id: 'm-01',
        number: '01',
        title: `${summary.title} · 模块一`,
        subtitle: summary.subtitle,
        kind: 'concept' as const,
        nodeId: null,
        rows: [
          {
            cueTitle: '核心',
            cueQuestion: '核心要点是什么？',
            noteMarkdown: `正文：${summary.title}`,
          },
        ],
      },
    ],
  }
}

describe('notesWorkspace multi-course isolation', () => {
  it('never re-selects the previous course note when switching courseId concurrently with activeNoteId reset', async () => {
    vi.spyOn(api, 'listNotes').mockImplementation(async courseId => ({
      notes: courseId === 'c-cet6' ? [cetNoteSummary] : [mechNoteSummary],
    }))
    vi.spyOn(api, 'getNote').mockImplementation(async noteId => ({
      note: makeNoteDetail(noteId === 'note-cet6' ? cetNoteSummary : mechNoteSummary),
    }))

    const [active, setActive] = createSignal(true)
    const [courseId, setCourseId] = createSignal('c-cet6')
    const [activeNoteId, setActiveNoteId] = createSignal<string | undefined>('note-cet6')

    const onSelectNoteId = vi.fn((nextId: string | undefined) => {
      setActiveNoteId(nextId)
    })

    const view = render(() => (
      <NotesWorkspace
        active={active()}
        courseId={courseId()}
        nodes={[]}
        selectedNodeId={null}
        activeNoteId={activeNoteId()}
        onSelectNoteId={onSelectNoteId}
        onSelectModuleHash={vi.fn()}
        onOpenCitation={vi.fn()}
        onAskAboutModule={vi.fn()}
        onNotesChanged={vi.fn()}
      />
    ))

    await waitFor(() => {
      expect(view.getByText('正文：大学英语六级 · 翻译与写作复习讲义')).toBeTruthy()
    })

    // Simulate returning to Field preview and clicking another course's 讲义 tab in one synchronous flush
    setActive(false)
    flush()
    onSelectNoteId.mockClear()
    setCourseId('c-mech')
    setActiveNoteId(undefined)
    setActive(true)
    flush()

    await waitFor(() => {
      expect(view.getByText('正文：材料力学的任务与研究对象')).toBeTruthy()
    })

    const selectedIds = onSelectNoteId.mock.calls.map(call => call[0])
    expect(selectedIds).not.toContain('note-cet6')
    expect(selectedIds).toContain('note-mech')
    expect(selectedIds.at(-1)).toBe('note-mech')
  })

  it('clears a mismatched activeNoteId belonging to another course instead of rendering foreign content', async () => {
    vi.spyOn(api, 'listNotes').mockResolvedValue({ notes: [mechNoteSummary] })
    vi.spyOn(api, 'getNote').mockResolvedValue({ note: makeNoteDetail(cetNoteSummary) })

    const onSelectNoteId = vi.fn()
    const view = render(() => (
      <NotesWorkspace
        active={true}
        courseId="c-mech"
        nodes={[]}
        selectedNodeId={null}
        activeNoteId="note-cet6"
        onSelectNoteId={onSelectNoteId}
        onSelectModuleHash={vi.fn()}
        onOpenCitation={vi.fn()}
        onAskAboutModule={vi.fn()}
        onNotesChanged={vi.fn()}
      />
    ))

    await waitFor(() => {
      expect(onSelectNoteId).toHaveBeenCalledWith(undefined, true)
    })
    expect(view.queryByText('正文：大学英语六级 · 翻译与写作复习讲义')).toBeNull()
  })

  it('downloads compiled PDF when clicking 导出 PDF in ActionDock', async () => {
    vi.spyOn(api, 'listNotes').mockResolvedValue({ notes: [cetNoteSummary] })
    vi.spyOn(api, 'getNote').mockResolvedValue({ note: makeNoteDetail(cetNoteSummary) })
    const downloadSpy = vi
      .spyOn(api, 'downloadNotePdf')
      .mockResolvedValue(new Blob(['%PDF-1.4'], { type: 'application/pdf' }))
    const createObjectUrlSpy = vi.fn(() => 'blob:mock-pdf')
    const revokeObjectUrlSpy = vi.fn()
    class MockUrl extends URL {
      static override createObjectURL = createObjectUrlSpy
      static override revokeObjectURL = revokeObjectUrlSpy
    }
    vi.stubGlobal('URL', MockUrl)

    const view = render(() => (
      <NotesWorkspace
        active={true}
        courseId="c-cet6"
        nodes={[]}
        selectedNodeId={null}
        activeNoteId="note-cet6"
        onSelectNoteId={vi.fn()}
        onSelectModuleHash={vi.fn()}
        onOpenCitation={vi.fn()}
        onAskAboutModule={vi.fn()}
        onNotesChanged={vi.fn()}
      />
    ))

    await waitFor(() => {
      expect(view.getByText('正文：大学英语六级 · 翻译与写作复习讲义')).toBeTruthy()
    })

    fireEvent.click(view.getByRole('button', { name: '导出 PDF' }))
    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledWith('note-cet6')
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
    })
    vi.unstubAllGlobals()
  })

  it('collapses and expands the ActionDock and keeps 手写体 label stable across aria-pressed toggles', async () => {
    vi.spyOn(api, 'listNotes').mockResolvedValue({ notes: [cetNoteSummary] })
    vi.spyOn(api, 'getNote').mockResolvedValue({ note: makeNoteDetail(cetNoteSummary) })

    const view = render(() => (
      <NotesWorkspace
        active={true}
        courseId="c-cet6"
        nodes={[]}
        selectedNodeId={null}
        activeNoteId="note-cet6"
        onSelectNoteId={vi.fn()}
        onSelectModuleHash={vi.fn()}
        onOpenCitation={vi.fn()}
        onAskAboutModule={vi.fn()}
        onNotesChanged={vi.fn()}
      />
    ))

    const handBtn = await view.findByRole('button', { name: '手写体' })
    expect(handBtn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(handBtn)
    flush()
    expect(view.getByRole('button', { name: '手写体' })).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(view.getByRole('button', { name: '收起讲义工具栏' }))
    flush()
    expect(view.queryByRole('toolbar', { name: '讲义工具栏' })).toBeNull()

    fireEvent.click(view.getByRole('button', { name: '展开讲义工具栏' }))
    flush()
    expect(view.getByRole('toolbar', { name: '讲义工具栏' })).toBeInTheDocument()
  })

  it('scrolls to top when opening 生成讲义 or 图例 from ActionDock', async () => {
    vi.spyOn(api, 'listNotes').mockResolvedValue({ notes: [cetNoteSummary] })
    vi.spyOn(api, 'getNote').mockResolvedValue({ note: makeNoteDetail(cetNoteSummary) })

    const view = render(() => (
      <NotesWorkspace
        active={true}
        courseId="c-cet6"
        nodes={[]}
        selectedNodeId={null}
        activeNoteId="note-cet6"
        onSelectNoteId={vi.fn()}
        onSelectModuleHash={vi.fn()}
        onOpenCitation={vi.fn()}
        onAskAboutModule={vi.fn()}
        onNotesChanged={vi.fn()}
      />
    ))

    await waitFor(() => {
      expect(view.getByRole('button', { name: '生成讲义' })).toBeInTheDocument()
    })

    const scroller = view.container.querySelector('.thin-scroll') as HTMLDivElement
    const scrollToSpy = vi.fn()
    Object.defineProperty(scroller, 'scrollTo', { value: scrollToSpy, configurable: true })

    fireEvent.click(view.getByRole('button', { name: '生成讲义' }))
    flush()
    expect(scrollToSpy).toHaveBeenCalledTimes(1)
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' })

    fireEvent.click(view.getByRole('button', { name: '生成讲义' }))
    flush()
    expect(scrollToSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(view.getByRole('button', { name: '图例' }))
    flush()
    expect(scrollToSpy).toHaveBeenCalledTimes(2)
    expect(scrollToSpy).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' })
  })

  it('gates secondary ActionDock controls during note detail loading and locks concurrent Typst exports', async () => {
    let resolveNote!: (value: { note: ReturnType<typeof makeNoteDetail> }) => void
    const notePromise = new Promise<{ note: ReturnType<typeof makeNoteDetail> }>(resolve => {
      resolveNote = resolve
    })
    vi.spyOn(api, 'listNotes').mockResolvedValue({ notes: [cetNoteSummary] })
    vi.spyOn(api, 'getNote').mockReturnValue(notePromise)

    let resolveTypst!: (value: { cornellTyp: string; noteTyp: string; combinedTyp: string }) => void
    const typstSpy = vi.spyOn(api, 'getNoteTypst').mockReturnValue(
      new Promise(resolve => {
        resolveTypst = resolve
      }),
    )

    const view = render(() => (
      <NotesWorkspace
        active={true}
        courseId="c-cet6"
        nodes={[]}
        selectedNodeId={null}
        activeNoteId="note-cet6"
        onSelectNoteId={vi.fn()}
        onSelectModuleHash={vi.fn()}
        onOpenCitation={vi.fn()}
        onAskAboutModule={vi.fn()}
        onNotesChanged={vi.fn()}
      />
    ))

    await waitFor(() => {
      expect(view.getByRole('button', { name: '生成讲义' })).toBeInTheDocument()
    })
    expect(view.queryByRole('button', { name: '导出 Typst' })).toBeNull()

    resolveNote({ note: makeNoteDetail(cetNoteSummary) })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '导出 Typst' })).toBeInTheDocument()
    })

    const typstButton = view.getByRole('button', { name: '导出 Typst' })
    fireEvent.click(typstButton)
    flush()
    expect(typstSpy).toHaveBeenCalledTimes(1)
    expect(view.getByRole('button', { name: '导出 Typst…' })).toBeDisabled()

    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-typst')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    resolveTypst({ cornellTyp: 'c', noteTyp: 'n', combinedTyp: 'all' })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '导出 Typst' })).toBeEnabled()
    })
    expect(clickSpy).toHaveBeenCalledTimes(1)
  })

  it('ignores in-flight note generation and delete completions after switching to another course', async () => {
    let resolveGenerate!: (value: { note: ReturnType<typeof makeNoteDetail> }) => void
    const generateSpy = vi.spyOn(api, 'createNote').mockReturnValue(
      new Promise(resolve => {
        resolveGenerate = resolve
      }),
    )
    vi.spyOn(api, 'listNotes').mockImplementation(async cid => ({
      notes: cid === 'c-cet6' ? [cetNoteSummary] : [mechNoteSummary],
    }))
    vi.spyOn(api, 'getNote').mockImplementation(async nid => ({
      note: makeNoteDetail(nid === 'note-cet6' ? cetNoteSummary : mechNoteSummary),
    }))

    const [courseId, setCourseId] = createSignal('c-cet6')
    const [activeNoteId, setActiveNoteId] = createSignal<string | undefined>('note-cet6')
    const onSelectNoteId = vi.fn((nextId: string | undefined) => setActiveNoteId(nextId))
    const onNotesChanged = vi.fn()

    const view = render(() => (
      <NotesWorkspace
        active={true}
        courseId={courseId()}
        nodes={[]}
        selectedNodeId={null}
        activeNoteId={activeNoteId()}
        onSelectNoteId={onSelectNoteId}
        onSelectModuleHash={vi.fn()}
        onOpenCitation={vi.fn()}
        onAskAboutModule={vi.fn()}
        onNotesChanged={onNotesChanged}
      />
    ))

    await waitFor(() => {
      expect(view.getByRole('button', { name: '生成讲义' })).toBeInTheDocument()
    })

    fireEvent.click(view.getByRole('button', { name: '生成讲义' }))
    flush()
    fireEvent.click(view.getByRole('button', { name: '生成康奈尔讲义' }))
    await waitFor(() => {
      expect(generateSpy).toHaveBeenCalledTimes(1)
    })

    onSelectNoteId.mockClear()
    onNotesChanged.mockClear()
    setCourseId('c-mech')
    setActiveNoteId('note-mech')
    flush()

    await waitFor(() => {
      expect(view.getByText('正文：材料力学的任务与研究对象')).toBeInTheDocument()
    })

    resolveGenerate({
      note: makeNoteDetail({ ...cetNoteSummary, id: 'note-cet6-new', title: '迟到讲义' }),
    })
    await Promise.resolve()
    await Promise.resolve()
    flush()

    expect(onSelectNoteId).not.toHaveBeenCalledWith('note-cet6-new', false)
    expect(onNotesChanged).not.toHaveBeenCalled()
    expect(view.queryByText('迟到讲义')).toBeNull()

    // Start delete on c-mech and switch back to c-cet6 before completion
    let resolveDelete!: (val: { ok: boolean }) => void
    vi.spyOn(api, 'deleteNote').mockReturnValue(
      new Promise<{ ok: boolean }>(resolve => {
        resolveDelete = resolve
      }),
    )
    fireEvent.click(view.getByRole('button', { name: '删除当前讲义' }))
    flush()
    fireEvent.click(view.getByRole('button', { name: '确认删除讲义' }))

    onSelectNoteId.mockClear()
    onNotesChanged.mockClear()
    setCourseId('c-cet6')
    setActiveNoteId('note-cet6')
    flush()
    await waitFor(() => {
      expect(view.getByText('正文：大学英语六级 · 翻译与写作复习讲义')).toBeInTheDocument()
    })
    resolveDelete({ ok: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(onNotesChanged).not.toHaveBeenCalled()
  })
})
