import type { CourseTreeNode, MediaSegment, SourceRecord } from '../../api/client.ts'
import { cleanup, fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OutlinePopover } from './OutlinePopover.tsx'

afterEach(() => {
  cleanup()
})

const sampleNode: CourseTreeNode = {
  id: 'n-1',
  courseId: 'c-1',
  sourceId: 's-1',
  sourceTitle: '教材',
  parentId: null,
  orderIndex: 0,
  level: 1,
  kind: 'chapter',
  title: '第一章 热力学基础',
  summary: '',
  keyFormulas: [],
  prerequisites: [],
  pageStart: 1,
  pageEnd: 10,
  timeStartSec: null,
  timeEndSec: null,
  masteryStatus: 'new',
  accuracyScore: 0,
  activeWeaknessCount: 0,
  problemCount: 0,
  anchoredEvidenceCount: 0,
}

const sampleSource: SourceRecord = {
  id: 's-1',
  courseId: 'c-1',
  kind: 'textbook',
  title: '物理化学教材',
  originalFilename: 'pchem.pdf',
  pageCount: 100,
  durationSec: 0,
  puaWarning: false,
  status: 'ready',
  progressMessage: '',
  errorMessage: '',
  createdAt: '2026-12-20T00:00:00Z',
}

const sampleSegment: MediaSegment = {
  id: 'seg-1',
  sourceId: 's-2',
  sourceTitle: '第1讲录音',
  nodeId: null,
  title: '热力学第一定律导入',
  timeStartSec: 95,
  timeEndSec: 300,
  summary: '',
}

describe('outlinePopover lazy details sections', () => {
  it('defers collapsed media and source lists until first open, keeps them mounted across collapse, and resets on popover reopen', () => {
    const [open, setOpen] = createSignal(true)
    const view = render(() => (
      <OutlinePopover
        deskActive={true}
        open={open()}
        courseName="物理化学"
        nodes={[sampleNode]}
        sources={[sampleSource]}
        mediaSegments={[sampleSegment]}
        selectedNodeId={null}
        onClose={() => setOpen(false)}
        onSelectNode={vi.fn()}
        onInspectNodeSource={vi.fn()}
        onSelectSource={vi.fn()}
        onSelectMediaSegment={vi.fn()}
        onReprocessSource={vi.fn()}
        onDeleteSource={vi.fn()}
        onRequestImportInField={vi.fn()}
      />
    ))

    expect(view.queryByText('热力学第一定律导入')).toBeNull()
    expect(view.queryByText('物理化学教材')).toBeNull()

    const mediaDetails = view.getByText('课堂录音 (1)').closest('details')!
    mediaDetails.open = true
    fireEvent(mediaDetails, new Event('toggle'))
    flush()
    expect(view.getByText('热力学第一定律导入')).toBeInTheDocument()

    mediaDetails.open = false
    fireEvent(mediaDetails, new Event('toggle'))
    flush()
    expect(view.getByText('热力学第一定律导入')).toBeInTheDocument()

    const sourcesDetails = view.getByText('资料库 (1)').closest('details')!
    sourcesDetails.open = true
    fireEvent(sourcesDetails, new Event('toggle'))
    flush()
    expect(view.getByText('物理化学教材')).toBeInTheDocument()

    setOpen(false)
    flush()
    setOpen(true)
    flush()
    expect(view.queryByText('热力学第一定律导入')).toBeNull()
    expect(view.queryByText('物理化学教材')).toBeNull()
  })

  it('mounts source rows immediately when there are no chapter nodes', () => {
    const view = render(() => (
      <OutlinePopover
        deskActive={true}
        open={true}
        courseName="物理化学"
        nodes={[]}
        sources={[sampleSource]}
        mediaSegments={[]}
        selectedNodeId={null}
        onClose={vi.fn()}
        onSelectNode={vi.fn()}
        onInspectNodeSource={vi.fn()}
        onSelectSource={vi.fn()}
        onSelectMediaSegment={vi.fn()}
        onReprocessSource={vi.fn()}
        onDeleteSource={vi.fn()}
        onRequestImportInField={vi.fn()}
      />
    ))

    const sourcesDetails = view.getByText('资料库 (1)').closest('details')!
    expect(sourcesDetails.open).toBe(true)
    expect(view.getByText('物理化学教材')).toBeInTheDocument()
  })
})
