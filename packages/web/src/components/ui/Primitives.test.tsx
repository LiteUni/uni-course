import type { ToastTone } from './Toast.tsx'
import { cleanup, fireEvent, render, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush, Show } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sanitizeDownloadName, triggerBlobDownload, triggerTextDownload } from '../../lib/download.ts'
import { ActionDock, ActionDockDivider } from './ActionDock.tsx'
import { Button } from './Button.tsx'
import { Checkbox } from './Checkbox.tsx'
import { CitationChip } from './CitationChip.tsx'
import { EmptyState } from './EmptyState.tsx'
import { FileDropTrigger } from './FileDropTrigger.tsx'
import { FilterPill } from './FilterPill.tsx'
import { PageRail } from './PageRail.tsx'
import { ProgressRing } from './ProgressRing.tsx'
import { RollingNumber } from './RollingNumber.tsx'
import { SegmentedTabs } from './SegmentedTabs.tsx'
import { AccentSwatches } from './SettingGroup.tsx'
import { clearToasts, dismissToast, pushToast, ToastViewport } from './Toast.tsx'

afterEach(() => {
  clearToasts()
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('incipit-adapted UI primitives', () => {
  it('renders ProgressRing arc and completion checkmark at 100%', () => {
    const partial = render(() => <ProgressRing progress={0.5} label="部分完成" />)
    const partialSvg = partial.getByRole('img', { name: '部分完成' })
    expect(partialSvg.querySelectorAll('circle')).toHaveLength(2)
    expect(partialSvg.querySelector('path')).toBeNull()

    cleanup()
    const done = render(() => <ProgressRing progress={1} label="全部完成" />)
    const doneSvg = done.getByRole('img', { name: '全部完成' })
    expect(doneSvg.querySelectorAll('circle')).toHaveLength(2)
    expect(doneSvg.querySelector('path')).not.toBeNull()
  })

  it('switches SegmentedTabs selection state and updates aria-selected', () => {
    const onChange = vi.fn()
    const view = render(() => (
      <SegmentedTabs
        ariaLabel="学习模式"
        items={[
          { id: 'notes', label: '讲义' },
          { id: 'plan', label: '路线' },
        ]}
        value="notes"
        onChange={onChange}
      />
    ))

    const notesTab = view.getByRole('tab', { name: '讲义' })
    const planTab = view.getByRole('tab', { name: '路线' })
    expect(notesTab.getAttribute('aria-selected')).toBe('true')
    expect(planTab.getAttribute('aria-selected')).toBe('false')

    fireEvent.click(planTab)
    expect(onChange).toHaveBeenCalledWith('plan')
  })

  it('selects Cosmofi accent swatches via radio group and marks active choice with InkRing', () => {
    const onChange = vi.fn()
    const view = render(() => <AccentSwatches value="halo" onChange={onChange} />)

    const halo = view.getByRole('radio', { name: '暮霭' })
    const life = view.getByRole('radio', { name: '松石' })
    expect(halo.getAttribute('aria-checked')).toBe('true')
    expect(halo.querySelector('svg path')).not.toBeNull()
    expect(life.getAttribute('aria-checked')).toBe('false')
    expect(life.querySelector('svg')).toBeNull()

    fireEvent.click(life)
    expect(onChange).toHaveBeenCalledWith('life')
  })

  it('renders RollingNumber digits with tabular sr-only value and PageRail focus preview', () => {
    const [count, setCount] = createSignal(59)
    const numView = render(() => <RollingNumber value={count()} />)
    expect(numView.getByText('59')).toBeInTheDocument()
    setCount(60)
    flush()
    expect(numView.getByText('60')).toBeInTheDocument()

    const onSelect = vi.fn()
    const railView = render(() => (
      <PageRail
        items={[
          { id: 'm-1', number: '01', label: '轴向拉压' },
          { id: 'm-2', number: '02', label: '剪切变形' },
        ]}
        activeId="m-1"
        onSelect={onSelect}
      />
    ))
    const secondBtn = railView.getByRole('button', { name: '跳至 02 剪切变形' })
    fireEvent.focus(secondBtn)
    flush()
    expect(railView.getByText('剪切变形')).toBeInTheDocument()
    fireEvent.click(secondBtn)
    expect(onSelect).toHaveBeenCalledWith('m-2')
  })

  it('keeps ActionDock single-row without width lock when controls mount dynamically and supports arrow-key roving focus across groups', async () => {
    const [showExtra, setShowExtra] = createSignal(false)
    const view = render(() => (
      <ActionDock ariaLabel="讲义工具栏" avoidStartCorner={true}>
        <div role="group" aria-label="生成">
          <Button size="sm">生成讲义</Button>
        </div>
        <Show when={showExtra()}>
          <ActionDockDivider />
          <div role="group" aria-label="视图与导出">
            <Button size="sm">遮挡自测</Button>
            <Button size="sm">导出 PDF</Button>
          </div>
        </Show>
      </ActionDock>
    ))

    const toolbar = view.getByRole('toolbar', { name: '讲义工具栏' })
    expect(toolbar.parentElement?.className).toContain('md:pl-32')
    expect(toolbar.parentElement?.className).not.toContain('md:justify-end')
    expect(toolbar.style.width).toBe('')
    expect(toolbar.firstElementChild?.className).toContain('flex-nowrap')
    expect(toolbar.firstElementChild?.className).not.toContain('flex-wrap')

    setShowExtra(true)
    flush()
    await waitFor(() => {
      expect(view.getByRole('button', { name: '导出 PDF' })).toBeInTheDocument()
    })
    expect(toolbar.style.width).toBe('')
    expect(view.getByRole('separator')).toHaveAttribute('aria-orientation', 'vertical')

    const first = view.getByRole('button', { name: '生成讲义' })
    const middle = view.getByRole('button', { name: '遮挡自测' })
    const last = view.getByRole('button', { name: '导出 PDF' })

    await waitFor(() => {
      expect(first.tabIndex).toBe(0)
      expect(middle.tabIndex).toBe(-1)
      expect(last.tabIndex).toBe(-1)
    })

    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(middle)
    expect(middle.tabIndex).toBe(0)
    expect(first.tabIndex).toBe(-1)

    fireEvent.keyDown(middle, { key: 'End' })
    expect(document.activeElement).toBe(last)

    fireEvent.keyDown(last, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(first)

    fireEvent.keyDown(first, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(last)

    fireEvent.keyDown(last, { key: 'Home' })
    expect(document.activeElement).toBe(first)
  })

  it('centers ActionDock without corner offset when avoidStartCorner is omitted', () => {
    const view = render(() => (
      <ActionDock ariaLabel="右侧分栏工具栏">
        <Button size="sm">导出 PDF</Button>
      </ActionDock>
    ))

    const wrapper = view.getByRole('toolbar', { name: '右侧分栏工具栏' }).parentElement!
    expect(wrapper.className).toContain('justify-center')
    expect(wrapper.className).not.toContain('md:pl-32')
    expect(wrapper.className).not.toContain('md:justify-end')
  })

  it('collapses ActionDock into corner pill with active indicator and expands back on click', () => {
    const [collapsed, setCollapsed] = createSignal(false)
    const view = render(() => (
      <ActionDock
        ariaLabel="讲义工具栏"
        collapsed={collapsed()}
        collapsedLabel="工具栏"
        hasActiveState={true}
        onCollapsedChange={setCollapsed}
      >
        <Button size="sm">生成讲义</Button>
      </ActionDock>
    ))

    fireEvent.click(view.getByRole('button', { name: '收起讲义工具栏' }))
    flush()
    expect(view.queryByRole('toolbar', { name: '讲义工具栏' })).toBeNull()

    const expandBtn = view.getByRole('button', { name: '展开讲义工具栏' })
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false')
    expect(expandBtn.querySelector('.bg-accent')).not.toBeNull()

    fireEvent.click(expandBtn)
    flush()
    expect(view.getByRole('toolbar', { name: '讲义工具栏' })).toBeInTheDocument()
  })

  it('renders ToastViewport region, toggles popover on stack transitions, announces visible text only, and auto-dismisses by tone duration', () => {
    const showPopover = vi.fn()
    const hidePopover = vi.fn()
    const origShow = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'showPopover')
    const origHide = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidePopover')
    Object.defineProperty(HTMLElement.prototype, 'showPopover', {
      configurable: true,
      writable: true,
      value: showPopover,
    })
    Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
      configurable: true,
      writable: true,
      value: hidePopover,
    })

    try {
      vi.useFakeTimers()
      const view = render(() => <ToastViewport />)
      const region = view.getByRole('region', { hidden: true })
      expect(region).toHaveAttribute('aria-label', '系统通知')
      expect(region).toHaveAttribute('popover', 'manual')
      expect(showPopover).not.toHaveBeenCalled()

      pushToast({ message: '设置已保存', tone: 'success' })
      flush()
      expect(showPopover).toHaveBeenCalledTimes(1)
      expect(view.getByRole('region', { name: '系统通知' })).toBe(region)
      expect(within(region).getByText('设置已保存')).toBeInTheDocument()
      const liveRegion = view.container.querySelector('[aria-live="polite"]')!
      expect(liveRegion.textContent).toBe('设置已保存')
      expect(liveRegion.textContent).not.toContain('关闭通知')

      pushToast({ message: '同步失败', tone: 'danger' })
      flush()
      expect(showPopover).toHaveBeenCalledTimes(1)
      expect(hidePopover).not.toHaveBeenCalled()

      vi.advanceTimersByTime(2799)
      flush()
      const firstToast = within(region).getByText('设置已保存').closest('.toast-item')!
      expect(firstToast).not.toHaveAttribute('data-closing')

      vi.advanceTimersByTime(1)
      flush()
      expect(firstToast).toHaveAttribute('data-closing')
      expect(hidePopover).not.toHaveBeenCalled()

      vi.advanceTimersByTime(120)
      flush()
      expect(within(region).queryByText('设置已保存')).toBeNull()
      expect(within(region).getByText('同步失败')).toBeInTheDocument()
      expect(hidePopover).not.toHaveBeenCalled()

      vi.advanceTimersByTime(4800 - 2920)
      flush()
      const dangerToast = within(region).getByText('同步失败').closest('.toast-item')!
      expect(dangerToast).toHaveAttribute('data-closing')

      vi.advanceTimersByTime(120)
      flush()
      expect(within(region).queryByText('同步失败')).toBeNull()
      expect(hidePopover).toHaveBeenCalledTimes(1)
      expect(view.queryByRole('region', { name: '系统通知' })).toBeNull()
    } finally {
      if (origShow) {
        Object.defineProperty(HTMLElement.prototype, 'showPopover', origShow)
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'showPopover')
      }
      if (origHide) {
        Object.defineProperty(HTMLElement.prototype, 'hidePopover', origHide)
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'hidePopover')
      }
    }
  })

  it('pauses toast countdown on pointerEnter and focusIn and resumes on pointerLeave and focusOut', () => {
    vi.useFakeTimers()
    const view = render(() => <ToastViewport />)
    pushToast({ message: '正在同步配置' })
    flush()

    const region = view.getByRole('region', { name: '系统通知' })
    const toastEl = within(region).getByText('正在同步配置').closest('.toast-item')!
    const closeBtn = within(toastEl as HTMLElement).getByRole('button', { name: '关闭通知' })

    vi.advanceTimersByTime(1000)
    fireEvent.pointerEnter(toastEl)
    vi.advanceTimersByTime(5000)
    flush()
    expect(within(region).getByText('正在同步配置')).toBeInTheDocument()

    fireEvent.focusIn(closeBtn)
    fireEvent.pointerLeave(toastEl)
    vi.advanceTimersByTime(5000)
    flush()
    expect(within(region).getByText('正在同步配置')).toBeInTheDocument()

    fireEvent.focusOut(closeBtn, { relatedTarget: toastEl })
    vi.advanceTimersByTime(5000)
    flush()
    expect(within(region).getByText('正在同步配置')).toBeInTheDocument()

    fireEvent.focusOut(closeBtn, { relatedTarget: null })
    vi.advanceTimersByTime(1799)
    flush()
    expect(within(region).getByText('正在同步配置')).toBeInTheDocument()

    vi.advanceTimersByTime(1)
    flush()
    expect(toastEl).toHaveAttribute('data-closing')
    vi.advanceTimersByTime(120)
    flush()
    expect(within(region).queryByText('正在同步配置')).toBeNull()
  })

  it('replaces dedupeKey toast in place and caps stack at 4 while preserving focused item', () => {
    vi.useFakeTimers()
    const view = render(() => <ToastViewport />)

    pushToast({ message: '网关保存中', tone: 'neutral', dedupeKey: 'gateway' })
    flush()
    const region = view.getByRole('region', { name: '系统通知' })
    const initialEl = within(region).getByText('网关保存中').closest('.toast-item')!

    vi.advanceTimersByTime(2000)
    pushToast({ message: '网关配置已保存', tone: 'success', dedupeKey: 'gateway' })
    flush()

    const updatedEl = within(region).getByText('网关配置已保存').closest('.toast-item')!
    expect(updatedEl).toBe(initialEl)
    expect(within(region).queryByText('网关保存中')).toBeNull()

    vi.advanceTimersByTime(1000)
    flush()
    expect(within(region).getByText('网关配置已保存')).toBeInTheDocument()

    vi.advanceTimersByTime(1800 + 120)
    flush()
    expect(within(region).queryByText('网关配置已保存')).toBeNull()

    pushToast({ message: '第一条', durationMs: 0 })
    pushToast({ message: '第二条', durationMs: 0 })
    pushToast({ message: '第三条', durationMs: 0 })
    pushToast({ message: '第四条', durationMs: 0 })
    flush()

    const firstCloseBtn = within(within(region).getByText('第一条').closest('.toast-item') as HTMLElement).getByRole(
      'button',
      { name: '关闭通知' },
    )
    firstCloseBtn.focus()

    pushToast({ message: '第五条', durationMs: 0 })
    flush()
    expect(within(region).getByText('第一条')).toBeInTheDocument()
    expect(within(region).queryByText('第二条')).toBeNull()
    expect(within(region).getByText('第三条')).toBeInTheDocument()
    expect(within(region).getByText('第四条')).toBeInTheDocument()
    expect(within(region).getByText('第五条')).toBeInTheDocument()
  })

  it('dismisses toast on close button click and restores focus to next toast or external control', () => {
    vi.useFakeTimers()
    const view = render(() => (
      <>
        <button type="button">触发保存</button>
        <ToastViewport />
      </>
    ))

    const triggerBtn = view.getByRole('button', { name: '触发保存' })
    triggerBtn.focus()

    pushToast({ message: '第一条通知', durationMs: 0 })
    pushToast({ message: '第二条通知', durationMs: 0 })
    flush()

    const region = view.getByRole('region', { name: '系统通知' })
    const closeButtons = within(region).getAllByRole('button', { name: '关闭通知' })
    closeButtons[0]!.focus()
    fireEvent.click(closeButtons[0]!)
    flush()
    expect(document.activeElement).toBe(closeButtons[1]!)

    fireEvent.click(closeButtons[1]!)
    flush()
    expect(document.activeElement).toBe(triggerBtn)

    vi.advanceTimersByTime(120)
    flush()
    expect(within(region).queryByText('第一条通知')).toBeNull()
    expect(within(region).queryByText('第二条通知')).toBeNull()

    const persistentTone: ToastTone = 'danger'
    const persistentId = pushToast({ message: '持久提示', tone: persistentTone, durationMs: 0 })
    vi.advanceTimersByTime(10000)
    flush()
    expect(within(region).getByText('持久提示')).toBeInTheDocument()

    dismissToast(persistentId)
    flush()
    expect(within(region).getByText('持久提示').closest('.toast-item')).toHaveAttribute('data-closing')
    vi.advanceTimersByTime(120)
    flush()
    expect(within(region).queryByText('持久提示')).toBeNull()
  })

  it('normalizes boolean ARIA toggle states on Button and renders new atomic UI components cleanly', () => {
    const [pressed, setPressed] = createSignal(false)
    const [checked, setChecked] = createSignal(false)
    const [fileName, setFileName] = createSignal<string | undefined>(undefined)
    const [pillActive, setPillActive] = createSignal(false)
    const onCite = vi.fn()
    const onClear = vi.fn()

    const view = render(() => (
      <div>
        <Button aria-pressed={pressed()} aria-expanded={pressed()} onClick={() => setPressed(v => !v)}>
          遮挡自测
        </Button>
        <Checkbox checked={checked()} aria-label="完成步骤" onChange={next => setChecked(next)} />
        <CitationChip kind="page" onClick={onCite}>
          第1章 P3
        </CitationChip>
        <FileDropTrigger
          placeholder="选择讲义 PDF"
          fileName={fileName()}
          accept=".pdf"
          onFileChange={file => setFileName(file?.name)}
        />
        <FilterPill active={pillActive()} onClick={() => setPillActive(v => !v)}>
          第一章
        </FilterPill>
        <FilterPill active tone="accent" removable removeLabel="移除章节筛选" onClick={onClear}>
          章节：静力学
        </FilterPill>
        <EmptyState title="暂无讲义" description="导入资料后即可生成" actions={<Button size="sm">去导入</Button>} />
      </div>
    ))

    const toggleBtn = view.getByRole('button', { name: '遮挡自测' })
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggleBtn)
    flush()
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true')

    const checkbox = view.getByRole('checkbox', { name: '完成步骤' })
    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(checkbox)
    flush()
    expect(checkbox).toHaveAttribute('aria-checked', 'true')

    const citeChip = view.getByRole('button', { name: '第1章 P3' })
    expect(citeChip).toHaveAttribute('data-cite-kind', 'page')
    fireEvent.click(citeChip)
    expect(onCite).toHaveBeenCalledTimes(1)

    const fileInput = view.container.querySelector<HTMLInputElement>('input[type="file"]')!
    const sampleFile = new File(['hello'], 'notes.pdf', { type: 'application/pdf' })
    fireEvent.change(fileInput, { target: { files: [sampleFile] } })
    flush()
    expect(view.getByText('notes.pdf')).toBeInTheDocument()

    const scopePill = view.getByRole('button', { name: '第一章' })
    expect(scopePill).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(scopePill)
    flush()
    expect(scopePill).toHaveAttribute('aria-pressed', 'true')

    const clearPill = view.getByRole('button', { name: /章节：静力学/ })
    expect(clearPill).not.toHaveAttribute('aria-pressed')
    fireEvent.click(clearPill)
    expect(onClear).toHaveBeenCalledTimes(1)

    expect(view.getByText('暂无讲义')).toBeInTheDocument()
    expect(view.getByText('导入资料后即可生成')).toBeInTheDocument()
    expect(view.getByRole('button', { name: '去导入' })).toBeInTheDocument()
  })

  it('sanitizes download filenames and triggers blob and text downloads with delayed URL cleanup', () => {
    expect(sanitizeDownloadName('材料力学: 第1/2章*讲义?"<>|')).toBe('材料力学- 第1-2章-讲义-----')
    expect(sanitizeDownloadName('..')).toBe('download')
    expect(sanitizeDownloadName('\u0000\u0007a')).toBe('--a')
    expect(sanitizeDownloadName('note\u202Etxt.pdf . ')).toBe('note-txt.pdf')
    expect(sanitizeDownloadName('CON')).toBe('_CON')
    expect(sanitizeDownloadName('NUL.pdf')).toBe('_NUL.pdf')
    const capped = sanitizeDownloadName(`${'😀'.repeat(130)}.pdf`)
    expect(capped.length).toBeLessThanOrEqual(240)
    expect(capped.endsWith('.pdf')).toBe(true)
    expect(Number.isNaN(capped.charCodeAt(235))).toBe(false)

    vi.useFakeTimers()
    const createObjectUrlSpy = vi.fn(() => 'blob:mock-url')
    const revokeObjectUrlSpy = vi.fn()
    class MockUrl extends URL {
      static override createObjectURL = createObjectUrlSpy
      static override revokeObjectURL = revokeObjectUrlSpy
    }
    vi.stubGlobal('URL', MockUrl)
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    try {
      triggerBlobDownload('note.pdf', new Blob(['pdf'], { type: 'application/pdf' }))
      triggerTextDownload('note.typ', 'hello typst')
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(2)
      expect(revokeObjectUrlSpy).not.toHaveBeenCalled()
      expect(clickSpy).toHaveBeenCalledTimes(2)

      vi.advanceTimersByTime(999)
      expect(revokeObjectUrlSpy).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(2)

      clickSpy.mockImplementationOnce(() => {
        throw new Error('click blocked')
      })
      expect(() => triggerBlobDownload('bad?.pdf', new Blob(['pdf']))).toThrow('click blocked')
      expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(2)
      vi.advanceTimersByTime(1000)
      expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})
