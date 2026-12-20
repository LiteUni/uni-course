import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client.ts'
import { EvidenceViewerPane } from './EvidenceViewerPane.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('evidenceViewerPane listener cleanup and URL encoding', () => {
  it('removes pending loadedmetadata listener on media target change or unmount and encodes asset URLs', async () => {
    vi.spyOn(api, 'getSourcePages').mockResolvedValue({ pages: [] })

    const [target, setTarget] = createSignal({
      sourceId: 'aud?1#a',
      sourceTitle: '第1讲录音',
      sourceKind: 'audio',
      pageNumber: 1,
      totalPages: 1,
      mediaStartSec: 15,
    })

    const view = render(() => (
      <EvidenceViewerPane target={target()} sources={[]} onClose={vi.fn()} onNavigatePage={vi.fn()} />
    ))

    const audio = view.container.querySelector('audio')!
    expect(audio.getAttribute('src')).toBe('/api/sources/aud%3F1%23a/media')
    Object.defineProperty(audio, 'readyState', { value: 0, configurable: true })
    let seekTime = 0
    Object.defineProperty(audio, 'currentTime', {
      get: () => seekTime,
      set: (value: number) => {
        seekTime = value
      },
      configurable: true,
    })
    const pauseSpy = vi.spyOn(audio, 'pause').mockImplementation(() => {})
    const loadSpy = vi.spyOn(audio, 'load').mockImplementation(() => {})

    // Changing mediaStartSec before loadedmetadata fires must replace, not stack, the pending seek
    setTarget({
      sourceId: 'aud?1#a',
      sourceTitle: '第1讲录音',
      sourceKind: 'audio',
      pageNumber: 1,
      totalPages: 1,
      mediaStartSec: 42,
    })
    flush()

    audio.dispatchEvent(new Event('loadedmetadata'))
    expect(seekTime).toBe(42)
    expect(pauseSpy).toHaveBeenCalledTimes(1)

    // Switching to another audio source sharing the same startSec must re-seek
    seekTime = 0
    setTarget({
      sourceId: 'aud?2#b',
      sourceTitle: '第2讲录音',
      sourceKind: 'audio',
      pageNumber: 1,
      totalPages: 1,
      mediaStartSec: 42,
    })
    flush()
    audio.dispatchEvent(new Event('loadedmetadata'))
    expect(seekTime).toBe(42)
    expect(pauseSpy).toHaveBeenCalledTimes(2)

    // After unmount, media stops/detaches src and pending loadedmetadata events must no longer seek
    setTarget({
      sourceId: 'aud?2#b',
      sourceTitle: '第2讲录音',
      sourceKind: 'audio',
      pageNumber: 1,
      totalPages: 1,
      mediaStartSec: 99,
    })
    flush()
    view.unmount()
    audio.dispatchEvent(new Event('loadedmetadata'))
    expect(seekTime).toBe(42)
    expect(pauseSpy).toHaveBeenCalledTimes(3)
    expect(loadSpy).toHaveBeenCalledTimes(1)
    expect(audio.hasAttribute('src')).toBe(false)

    // Unsafe path segments must not render a media element
    const unsafeView = render(() => (
      <EvidenceViewerPane
        target={{
          sourceId: 'aud/1',
          sourceTitle: '非法录音',
          sourceKind: 'audio',
          pageNumber: 1,
          totalPages: 1,
        }}
        sources={[]}
        onClose={vi.fn()}
        onNavigatePage={vi.fn()}
      />
    ))
    expect(unsafeView.container.querySelector('audio')).toBeNull()
  })

  it('refreshes pages when sourceRevision updates, evicts LRU beyond 2 sources, and seeks across distinct sourceIds', async () => {
    const getPagesSpy = vi.spyOn(api, 'getSourcePages').mockImplementation(async sid => ({
      pages: [
        {
          id: `p-${sid}`,
          sourceId: sid,
          pageNumber: 1,
          timeStartSec: 12,
          timeEndSec: null,
          title: `${sid}-标题`,
          markdownText: `${sid}-正文`,
          visualDescription: '',
          hasPuaChars: false,
          generatorModel: 'mock',
        },
      ],
    }))

    const makeSource = (id: string, title: string, fileName: string, pageCount = 2) => ({
      id,
      courseId: 'c1',
      kind: 'notes',
      title,
      originalFilename: fileName,
      pageCount,
      durationSec: 0,
      puaWarning: false,
      status: 'ready',
      progressMessage: '',
      errorMessage: '',
      createdAt: '2026-12-01',
    })

    const [sources, setSources] = createSignal([
      makeSource('s1', '笔记1', 's1.md'),
      makeSource('s2', '笔记2', 's2.md'),
      makeSource('s3', '笔记3', 's3.md'),
    ])
    const [target, setTarget] = createSignal({
      sourceId: 's1',
      sourceTitle: '笔记1',
      sourceKind: 'notes',
      pageNumber: 1,
      totalPages: 2,
    })

    const view = render(() => (
      <EvidenceViewerPane target={target()} sources={sources()} onClose={vi.fn()} onNavigatePage={vi.fn()} />
    ))

    await waitFor(() => {
      expect(getPagesSpy).toHaveBeenCalledWith('s1', expect.anything())
      expect(view.getByText('s1-标题')).toBeInTheDocument()
    })

    // View s2 then s3 -> LRU capacity 2 evicts s1
    setTarget({ sourceId: 's2', sourceTitle: '笔记2', sourceKind: 'notes', pageNumber: 1, totalPages: 2 })
    flush()
    await waitFor(() => expect(getPagesSpy).toHaveBeenCalledWith('s2', expect.anything()))

    setTarget({ sourceId: 's3', sourceTitle: '笔记3', sourceKind: 'notes', pageNumber: 1, totalPages: 2 })
    flush()
    await waitFor(() => expect(getPagesSpy).toHaveBeenCalledWith('s3', expect.anything()))

    // Revisiting s2 stays cached; revisiting s1 refetches due to eviction
    getPagesSpy.mockClear()
    setTarget({ sourceId: 's2', sourceTitle: '笔记2', sourceKind: 'notes', pageNumber: 1, totalPages: 2 })
    flush()
    await new Promise(r => setTimeout(r, 0))
    expect(getPagesSpy).not.toHaveBeenCalled()

    setTarget({ sourceId: 's1', sourceTitle: '笔记1', sourceKind: 'notes', pageNumber: 1, totalPages: 2 })
    flush()
    await waitFor(() => expect(getPagesSpy).toHaveBeenCalledWith('s1', expect.anything()))

    // Updating sourceRevision on s1 invalidates cache and triggers fresh fetch
    getPagesSpy.mockClear()
    setSources(prev => prev.map(s => (s.id === 's1' ? { ...s, pageCount: 3 } : s)))
    flush()
    await waitFor(() => expect(getPagesSpy).toHaveBeenCalledWith('s1', expect.anything()))
  })
})
