import { cleanup, fireEvent, render, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client.ts'
import { clearToasts, ToastViewport } from '../../components/ui/Toast.tsx'
import { FieldStage } from './FieldStage.tsx'

const originalMatchMedia = window.matchMedia
const popoverMethods = [
  ['showPopover', 'open'],
  ['hidePopover', 'closed'],
] as const
const originalPopoverDescs = new Map<string, PropertyDescriptor | undefined>()

beforeEach(() => {
  for (const [name, newState] of popoverMethods) {
    originalPopoverDescs.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name))
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      writable: true,
      value(this: HTMLElement) {
        this.dispatchEvent(Object.assign(new Event('toggle'), { newState }))
      },
    })
  }
})

afterEach(() => {
  clearToasts()
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: originalMatchMedia,
  })
  for (const [name] of popoverMethods) {
    const desc = originalPopoverDescs.get(name)
    if (desc) {
      Object.defineProperty(HTMLElement.prototype, name, desc)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, name)
    }
  }
})

const sampleCourses = [
  {
    id: 'c1',
    name: '材料力学 Ⅰ',
    term: '2026秋',
    description: '',
    createdAt: '2026-12-11T00:00:00Z',
    sourceCount: 3,
    nodeCount: 12,
    noteCount: 1,
    problemCount: 8,
    activeWeaknessCount: 2,
    latestNote: {
      id: 'n1',
      title: '材料力学的任务与研究对象',
      mode: 'preview' as const,
      updatedAt: '2026-12-11T00:00:00Z',
    },
  },
]

const sampleDesks = [
  {
    id: 'desk-1',
    index: 1,
    courseId: 'c1',
    courseName: '材料力学 Ⅰ',
    tabLabel: '讲义',
    sheetCount: 1,
    active: true,
  },
]

describe('fieldStage Horizon, Ribbons, and In-Field Settings', () => {
  function mockReducedMotion(enabled: boolean) {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: enabled && query === '(prefers-reduced-motion: reduce)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    })
  }

  it('focuses the Horizon pill on / without typing a slash and supports live filtering', async () => {
    mockReducedMotion(true)
    const view = render(() => (
      <FieldStage
        active={true}
        courses={sampleCourses}
        loading={false}
        mode="study"
        composer={null}
        theme="system"
        accent="halo"
        laneRest={{ x: 1242, y: 240, w: 380, h: 240 }}
        desks={sampleDesks}
        trayItems={[]}
        onModeChange={vi.fn()}
        onComposerChange={vi.fn()}
        onThemeChange={vi.fn()}
        onAccentChange={vi.fn()}
        onCreateCourse={vi.fn(async () => {})}
        onImported={vi.fn(async () => {})}
        onNavigateDesk={vi.fn()}
        onOpenSourceOnDesk={vi.fn()}
        onPreviewDesk={vi.fn()}
        onEnterDesk={vi.fn()}
        onCloseDesk={vi.fn()}
        onStageItem={vi.fn()}
        onOpenTrayOnDesk={vi.fn()}
        onRemoveTrayItem={vi.fn()}
        onClearTray={vi.fn()}
      />
    ))

    const searchInput = view.getByRole<HTMLInputElement>('searchbox', { name: '筛选课程、讲义与学习命令' })
    const event = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true })
    document.body.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    await Promise.resolve()
    expect(document.activeElement).toBe(searchInput)
    expect(searchInput.value).toBe('')

    fireEvent.input(searchInput, { target: { value: '不存在xyz' } })
    flush()
    expect(view.getByText('没有匹配「不存在xyz」的内容')).toBeInTheDocument()
  })

  function mockSettingsFetch(models: Array<Record<string, unknown>> = []) {
    const savedPayloads: Array<Record<string, unknown>> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/settings/models')) {
        return new Response(JSON.stringify({ models }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/api/settings') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        savedPayloads.push(body)
        return new Response(JSON.stringify({ settings: body }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          settings: {
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-***',
            exaApiKey: '',
            ingestModel: 'gpt-4o-mini',
            reasoningModel: 'gpt-4o',
            chatModel: 'gpt-4o',
            embeddingModel: 'text-embedding-3-small',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })
    return savedPayloads
  }

  it('swaps Field into searchable Settings cards with InkRing swatch without opening a modal dialog', () => {
    mockReducedMotion(true)
    mockSettingsFetch([{ id: 'gpt-4o', displayName: 'GPT-4o', type: 'chat', inputModalities: ['text'] }])

    const view = render(() => {
      const [mode, setMode] = createSignal<'study' | 'settings'>('study')
      return (
        <FieldStage
          active={true}
          courses={sampleCourses}
          loading={false}
          mode={mode()}
          composer={null}
          theme="dark"
          accent="halo"
          laneRest={{ x: 1242, y: 240, w: 380, h: 240 }}
          desks={sampleDesks}
          trayItems={[]}
          onModeChange={setMode}
          onComposerChange={vi.fn()}
          onThemeChange={vi.fn()}
          onAccentChange={vi.fn()}
          onCreateCourse={vi.fn(async () => {})}
          onImported={vi.fn(async () => {})}
          onNavigateDesk={vi.fn()}
          onOpenSourceOnDesk={vi.fn()}
          onPreviewDesk={vi.fn()}
          onEnterDesk={vi.fn()}
          onCloseDesk={vi.fn()}
          onStageItem={vi.fn()}
          onOpenTrayOnDesk={vi.fn()}
          onRemoveTrayItem={vi.fn()}
          onClearTray={vi.fn()}
        />
      )
    })

    const settingsBtn = view.getAllByRole('button', { name: '设置 (⌘,)' })[0]!
    fireEvent.click(settingsBtn)
    flush()
    expect(settingsBtn.getAttribute('aria-pressed')).toBe('true')
    expect(view.queryByRole('dialog')).toBeNull()
    expect(view.getByText('界面外观')).toBeInTheDocument()
    expect(view.getByText('键盘与空间导航')).toBeInTheDocument()

    expect(view.getByLabelText<HTMLInputElement>('API 密钥')).toHaveAttribute('autocomplete', 'off')
    const settingsFilter = view.getByRole<HTMLInputElement>('searchbox', { name: '筛选设置项' })
    fireEvent.input(settingsFilter, { target: { value: '快捷键' } })
    flush()
    expect(view.queryByText('界面外观')).toBeNull()
    expect(view.getByText('键盘与空间导航')).toBeInTheDocument()
  })

  it('auto-saves model allocation immediately when changing 聊天问答模型 (Chat)', async () => {
    mockReducedMotion(true)
    const savedPayloads = mockSettingsFetch([
      { id: 'gpt-4o', displayName: 'GPT-4o', type: 'chat', inputModalities: ['text'] },
      { id: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', type: 'chat', inputModalities: ['text'] },
    ])

    const view = render(() => (
      <>
        <FieldStage
          active={true}
          courses={sampleCourses}
          loading={false}
          mode="settings"
          composer={null}
          theme="dark"
          accent="halo"
          laneRest={{ x: 1242, y: 240, w: 380, h: 240 }}
          desks={sampleDesks}
          trayItems={[]}
          onModeChange={vi.fn()}
          onComposerChange={vi.fn()}
          onThemeChange={vi.fn()}
          onAccentChange={vi.fn()}
          onCreateCourse={vi.fn(async () => {})}
          onImported={vi.fn(async () => {})}
          onNavigateDesk={vi.fn()}
          onOpenSourceOnDesk={vi.fn()}
          onPreviewDesk={vi.fn()}
          onEnterDesk={vi.fn()}
          onCloseDesk={vi.fn()}
          onStageItem={vi.fn()}
          onOpenTrayOnDesk={vi.fn()}
          onRemoveTrayItem={vi.fn()}
          onClearTray={vi.fn()}
        />
        <ToastViewport />
      </>
    ))

    const chatTrigger = view.container.querySelector<HTMLButtonElement>('button#field-chat-model')!
    await waitFor(() => {
      expect(chatTrigger.textContent).toContain('GPT-4o')
    })

    vi.useFakeTimers()
    fireEvent.click(chatTrigger)
    flush()
    expect(chatTrigger.getAttribute('aria-expanded')).toBe('true')
    const chatMenu = document.getElementById(chatTrigger.getAttribute('aria-controls')!)!
    const carbonOpt = [...chatMenu.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(el =>
      el.textContent?.includes('Gemini 4 Carbon'),
    )
    expect(carbonOpt).toBeDefined()
    fireEvent.click(carbonOpt!)
    flush()

    await vi.advanceTimersByTimeAsync(0)
    expect(savedPayloads).toHaveLength(1)
    const toastRegion = view.getByRole('region', { name: '系统通知' })
    const modelsCard = view.getByRole('heading', { name: '模型分配' }).closest('section')!
    expect(within(toastRegion).getByText('模型分配已自动保存')).toBeInTheDocument()
    expect(within(modelsCard).queryByText('模型分配已自动保存')).toBeNull()
    expect(savedPayloads[0]?.['chatModel']).toBe('gemini-4-carbon')
    expect(savedPayloads[0]?.['reasoningModel']).toBe('gpt-4o')
    expect(savedPayloads[0]?.['exaApiKey']).toBe('')

    await vi.advanceTimersByTimeAsync(2800)
    expect(within(toastRegion).queryByText('模型分配已自动保存')).toBeNull()
  })

  it('filters Exa settings card and saves or clears exaApiKey inline', async () => {
    mockReducedMotion(true)
    const savedPayloads = mockSettingsFetch()

    const view = render(() => (
      <>
        <FieldStage
          active={true}
          courses={sampleCourses}
          loading={false}
          mode="settings"
          composer={null}
          theme="dark"
          accent="halo"
          laneRest={{ x: 1242, y: 240, w: 380, h: 240 }}
          desks={sampleDesks}
          trayItems={[]}
          onModeChange={vi.fn()}
          onComposerChange={vi.fn()}
          onThemeChange={vi.fn()}
          onAccentChange={vi.fn()}
          onCreateCourse={vi.fn(async () => {})}
          onImported={vi.fn(async () => {})}
          onNavigateDesk={vi.fn()}
          onOpenSourceOnDesk={vi.fn()}
          onPreviewDesk={vi.fn()}
          onEnterDesk={vi.fn()}
          onCloseDesk={vi.fn()}
          onStageItem={vi.fn()}
          onOpenTrayOnDesk={vi.fn()}
          onRemoveTrayItem={vi.fn()}
          onClearTray={vi.fn()}
        />
        <ToastViewport />
      </>
    ))

    expect(view.getByLabelText<HTMLInputElement>('API 密钥')).toHaveAttribute('autocomplete', 'off')
    const settingsFilter = view.getByRole<HTMLInputElement>('searchbox', { name: '筛选设置项' })
    fireEvent.input(settingsFilter, { target: { value: 'exa' } })
    flush()
    expect(view.queryByText('界面外观')).toBeNull()
    expect(view.getByText('联网检索 (Exa)')).toBeInTheDocument()

    const exaInput = view.getByLabelText<HTMLInputElement>('Exa API 密钥')
    const exaForm = exaInput.closest('form')!
    const exaCard = view.getByRole('heading', { name: '联网检索 (Exa)' }).closest('section')!
    const saveButton = within(exaForm).getByRole('button', { name: '保存' })

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalled()
    })

    vi.useFakeTimers()
    fireEvent.input(exaInput, { target: { value: '  exa-live-key  ' } })
    flush()
    fireEvent.click(saveButton)

    await vi.advanceTimersByTimeAsync(0)
    flush()
    expect(savedPayloads).toHaveLength(1)
    const toastRegion = view.getByRole('region', { name: '系统通知' })
    expect(within(toastRegion).getByText('Exa 密钥已保存，聊天联网检索已启用')).toBeInTheDocument()
    expect(within(exaCard).queryByText('Exa 密钥已保存，聊天联网检索已启用')).toBeNull()
    expect(saveButton).toBeEnabled()
    expect(savedPayloads[0]).toEqual({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-***',
      exaApiKey: 'exa-live-key',
      ingestModel: 'gpt-4o-mini',
      reasoningModel: 'gpt-4o',
      chatModel: 'gpt-4o',
      embeddingModel: 'text-embedding-3-small',
    })
    expect(exaInput.value).toBe('exa-live-key')

    await vi.advanceTimersByTimeAsync(2800)
    expect(within(toastRegion).queryByText('Exa 密钥已保存，聊天联网检索已启用')).toBeNull()

    fireEvent.input(exaInput, { target: { value: '' } })
    flush()
    fireEvent.click(saveButton)

    await vi.advanceTimersByTimeAsync(0)
    flush()
    expect(savedPayloads).toHaveLength(2)
    expect(within(toastRegion).getByText('已清空 Exa 密钥，联网检索已关闭')).toBeInTheDocument()
    expect(within(exaCard).queryByText('已清空 Exa 密钥，联网检索已关闭')).toBeNull()
    expect(saveButton).toBeEnabled()
    expect(savedPayloads[1]?.['exaApiKey']).toBe('')
    expect(exaInput.value).toBe('')

    await vi.advanceTimersByTimeAsync(2800)
    expect(within(toastRegion).queryByText('已清空 Exa 密钥，联网检索已关闭')).toBeNull()
  })

  it('keeps DeskLane gliding indicators synchronized when previewing and closing multi-desks', () => {
    mockReducedMotion(true)
    const [activeId, setActiveId] = createSignal('desk-1')
    const onEnterDesk = vi.fn()
    const onCloseDesk = vi.fn()
    const onPreviewDesk = vi.fn((id: string) => setActiveId(id))

    const desks = () => [
      { ...sampleDesks[0]!, active: activeId() === 'desk-1' },
      {
        id: 'desk-2',
        index: 2,
        courseId: 'c2',
        courseName: '物理化学',
        tabLabel: '刷题',
        sheetCount: 2,
        active: activeId() === 'desk-2',
      },
    ]

    const view = render(() => (
      <FieldStage
        active={true}
        courses={sampleCourses}
        loading={false}
        mode="study"
        composer={null}
        theme="dark"
        accent="halo"
        laneRest={{ x: 1242, y: 240, w: 380, h: 240 }}
        desks={desks()}
        trayItems={[]}
        onModeChange={vi.fn()}
        onComposerChange={vi.fn()}
        onThemeChange={vi.fn()}
        onAccentChange={vi.fn()}
        onCreateCourse={vi.fn(async () => {})}
        onImported={vi.fn(async () => {})}
        onNavigateDesk={vi.fn()}
        onOpenSourceOnDesk={vi.fn()}
        onPreviewDesk={onPreviewDesk}
        onEnterDesk={onEnterDesk}
        onCloseDesk={onCloseDesk}
        onStageItem={vi.fn()}
        onOpenTrayOnDesk={vi.fn()}
        onRemoveTrayItem={vi.fn()}
        onClearTray={vi.fn()}
      />
    ))

    const dock = view.container.querySelector('.desk-lane-dock')!
    const menu = dock.querySelector('.desk-lane-menu')!
    const menuIndicator = menu.querySelector<HTMLElement>('.bg-chosen')!
    const stripIndicator = dock.querySelector<HTMLElement>('.bg-inverse')!

    expect(menu.textContent).toContain('已开书桌')
    expect(menu.textContent).toContain('2')
    expect(menuIndicator.style.transform).toBe('translate3d(0px, 0px, 0px)')
    expect(stripIndicator.style.transform).toBe('translate3d(0px, 0px, 0px)')

    const desk2Trigger = view.getByRole('button', { name: '进入书桌 2：物理化学 · 刷题' })
    fireEvent.pointerEnter(desk2Trigger)
    flush()

    expect(onPreviewDesk).toHaveBeenCalledWith('desk-2')
    expect(menuIndicator.style.transform).toBe('translate3d(0px, 32px, 0px)')
    expect(stripIndicator.style.transform).toBe('translate3d(22px, 0px, 0px)')

    const closeDesk2 = view.container.querySelector<HTMLButtonElement>('button[aria-label="关闭书桌 2：物理化学"]')!
    fireEvent.click(closeDesk2)
    expect(onCloseDesk).toHaveBeenCalledWith('desk-2')

    fireEvent.click(view.getByRole('button', { name: '进入书桌 1：材料力学 Ⅰ · 讲义' }))
    expect(onEnterDesk).toHaveBeenCalledWith('desk-1')
  })

  it('rejects oversized CourseComposerCard uploads, aborts import on close, and reports imported courseId', async () => {
    mockReducedMotion(true)
    const uploadSpy = vi.spyOn(api, 'uploadSource').mockResolvedValue({
      registered: [{ id: 's-new', title: '讲义', deduplicated: false }],
    })

    let importSignal: AbortSignal | undefined
    let resolveImport!: () => void
    const importSpy = vi.spyOn(api, 'importDirectory').mockImplementation(async (_cid, _dir, _sub, options) => {
      importSignal = options?.signal
      return new Promise(resolve => {
        resolveImport = () =>
          resolve({
            registered: [{ sourceId: 's-dir', kind: 'slides', title: '目录资料', deduplicated: false }],
            queuedCount: 1,
          })
      })
    })

    const onImported = vi.fn(async () => {})
    const onComposerChange = vi.fn()

    const view = render(() => (
      <FieldStage
        active={true}
        courses={sampleCourses}
        loading={false}
        mode="study"
        composer={{ kind: 'import', courseId: 'c1' }}
        theme="dark"
        accent="halo"
        laneRest={{ x: 1242, y: 240, w: 380, h: 240 }}
        desks={sampleDesks}
        trayItems={[]}
        onModeChange={vi.fn()}
        onComposerChange={onComposerChange}
        onThemeChange={vi.fn()}
        onAccentChange={vi.fn()}
        onCreateCourse={vi.fn(async () => {})}
        onImported={onImported}
        onNavigateDesk={vi.fn()}
        onOpenSourceOnDesk={vi.fn()}
        onPreviewDesk={vi.fn()}
        onEnterDesk={vi.fn()}
        onCloseDesk={vi.fn()}
        onStageItem={vi.fn()}
        onOpenTrayOnDesk={vi.fn()}
        onRemoveTrayItem={vi.fn()}
        onClearTray={vi.fn()}
      />
    ))

    fireEvent.click(view.getByRole('tab', { name: '单个文件' }))
    flush()
    const oversized = new File(['x'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversized, 'size', { value: 201 * 1024 * 1024 })
    const fileInput = view.container.querySelector<HTMLInputElement>('input#field-import-file')!
    fireEvent.change(fileInput, { target: { files: [oversized] } })
    flush()
    fireEvent.click(view.getByRole('button', { name: '开始导入' }))
    await waitFor(() => {
      expect(view.getByText('单个文件大小不能超过 200 MiB')).toBeInTheDocument()
    })
    expect(uploadSpy).not.toHaveBeenCalled()

    fireEvent.click(view.getByRole('tab', { name: '本地文件夹' }))
    flush()
    fireEvent.input(view.getByLabelText('文件夹路径'), { target: { value: '/data/mech' } })
    fireEvent.click(view.getByRole('button', { name: '开始导入' }))
    await waitFor(() => {
      expect(importSpy).toHaveBeenCalledTimes(1)
      expect(importSignal?.aborted).toBe(false)
    })

    fireEvent.click(view.getByRole('button', { name: '收起导入卡片' }))
    expect(importSignal?.aborted).toBe(true)
    resolveImport()
    await Promise.resolve()
    expect(onImported).not.toHaveBeenCalled()

    importSpy.mockResolvedValueOnce({
      registered: [{ sourceId: 's-dir2', kind: 'slides', title: '目录资料2', deduplicated: false }],
      queuedCount: 1,
    })
    fireEvent.click(view.getByRole('button', { name: '开始导入' }))
    await waitFor(() => {
      expect(onImported).toHaveBeenCalledWith('c1')
    })
  })
})
