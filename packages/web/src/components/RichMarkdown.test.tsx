import type { CitationTarget } from './RichMarkdown.tsx'
import { cleanup, fireEvent, render } from '@solidjs/testing-library'
import katex from 'katex'
import { Lexer } from 'marked'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RichMarkdown } from './RichMarkdown.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('richMarkdown rendering', () => {
  it('renders KaTeX formulas, escapes raw HTML scripts, and dispatches citation clicks', () => {
    const onCiteClick = vi.fn<(target: CitationTarget) => void>()
    const content = [
      '主应力公式为 $\\sigma_1 = \\frac{\\sigma_x + \\sigma_y}{2} + R$。',
      '<script>alert("xss")</script>',
      '证据见 [第8章课件 P5](#cite:page:src-1:5)。',
    ].join('\n\n')

    const { container } = render(() => <RichMarkdown content={content} onCiteClick={onCiteClick} />)

    expect(container.querySelector('.katex')).not.toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(container.textContent).toContain('<script>alert("xss")</script>')

    const citeButton = container.querySelector<HTMLButtonElement>('button.cite-chip')
    expect(citeButton).not.toBeNull()
    expect(citeButton?.parentElement?.classList.contains('whitespace-nowrap')).toBe(true)
    expect(citeButton?.parentElement?.textContent).toContain('。')
    fireEvent.click(citeButton!)

    expect(onCiteClick).toHaveBeenCalledTimes(1)
    expect(onCiteClick).toHaveBeenCalledWith({
      kind: 'page',
      sourceId: 'src-1',
      pageNumber: 5,
    })
  })

  it('wraps GFM tables in an accessible scrollable region and renders inline KaTeX in cells', () => {
    const markdown = [
      '| 考点 | 公式 | 来源 |',
      '| --- | --- | --- |',
      '| 圆轴扭转 | $W_p = \\frac{\\pi D^3}{16}(1 - \\alpha^4)$ | 材力4 |',
    ].join('\n')

    const { container } = render(() => <RichMarkdown class="text-xs" content={markdown} />)
    const wrapper = container.querySelector('.rich-table-wrap[role="region"][tabindex="0"]')
    expect(wrapper).not.toBeNull()
    expect(wrapper?.querySelectorAll('thead th')).toHaveLength(3)
    expect(wrapper?.querySelectorAll('tbody td')).toHaveLength(3)
    expect(wrapper?.querySelector('.katex')).not.toBeNull()
    expect(container.firstElementChild?.classList.contains('text-xs')).toBe(true)
  })

  it('renders bold CJK text adjacent to punctuation and inline KaTeX formulas', () => {
    const content = [
      '**自检：**闭卷写出习题 3-21 和 3-23 中刚体绕铰支点微转后的各杆变形协调比例式',
      '中文**（括号）**、**“引号”**与**$\\sigma_{\\max}$**验算',
    ].join('\n\n')

    const { container } = render(() => <RichMarkdown content={content} />)
    const strongElements = [...container.querySelectorAll('strong')]

    expect(strongElements).toHaveLength(4)
    expect(strongElements.slice(0, 3).map(el => el.textContent)).toEqual(['自检：', '（括号）', '“引号”'])
    expect(strongElements[3]?.querySelector('.katex')).not.toBeNull()
    expect(container.textContent).not.toContain('**')
  })

  it('renders Cornell key/pitfall blocks and all eight scholar annotations while escaping raw HTML', () => {
    const content = [
      ':::key',
      '$$\\Delta_r G_m = \\Delta_r G_m^\\ominus + R T \\ln Q$$',
      ':::',
      '[[wave:考点]][[dline:定义]][[uline:要点]][[stress:必须]][[ring:易混]][[hl:$x_B$]][[alert:考法]][[aside:补充 <script>xss</script>]]',
      ':::pitfall',
      '误区提醒 <img src=x onerror=alert(1)>',
      ':::',
    ].join('\n\n')

    const { container } = render(() => <RichMarkdown content={content} />)
    expect(container.querySelector('.note-key .katex')).not.toBeNull()
    expect(container.querySelector('.note-pitfall .note-pitfall-tag')?.textContent).toBe('易错')
    expect(container.querySelector('.mark-wave')?.textContent).toBe('考点')
    expect(container.querySelector('.mark-dline')?.textContent).toBe('定义')
    expect(container.querySelector('.mark-uline')?.textContent).toBe('要点')
    expect(container.querySelector('.mark-stress')?.textContent).toBe('必须')
    expect(container.querySelector('.mark-ring')?.textContent).toBe('易混')
    expect(container.querySelector('mark.mark-hl .katex')).not.toBeNull()
    expect(container.querySelector('.mark-alert')?.textContent).toBe('考法')
    expect(container.querySelector('.mark-aside svg')).not.toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
  })

  it('opens http/https links in a new tab, preserves cite chips, and neutralizes unsafe link protocols', () => {
    const onCiteClick = vi.fn<(target: CitationTarget) => void>()
    const content = [
      '外部资料见 [Exa 文档](https://docs.exa.ai/reference "Exa API") 与 [预印本](http://example.com/paper)，课程证据见 [[cite:page:src-1:5]]。',
      '忽略 [危险脚本](javascript:alert(1))、[大小写绕过](JaVaScRiPt:alert(2)) 与 [数据负载](data:text/html,<script>alert(3)</script>)。',
    ].join('\n\n')

    const { container } = render(() => <RichMarkdown content={content} onCiteClick={onCiteClick} />)

    const links = [...container.querySelectorAll<HTMLAnchorElement>('a')]
    expect(links).toHaveLength(2)
    expect(links[0]?.getAttribute('href')).toBe('https://docs.exa.ai/reference')
    expect(links[0]?.getAttribute('title')).toBe('Exa API')
    expect(links[0]?.getAttribute('target')).toBe('_blank')
    expect(links[0]?.getAttribute('rel')).toBe('noopener noreferrer')
    expect(links[0]?.textContent).toBe('Exa 文档')

    expect(links[1]?.getAttribute('href')).toBe('http://example.com/paper')
    expect(links[1]?.getAttribute('target')).toBe('_blank')
    expect(links[1]?.getAttribute('rel')).toBe('noopener noreferrer')
    expect(links[1]?.textContent).toBe('预印本')

    const citeButton = container.querySelector<HTMLButtonElement>('button.cite-chip')
    expect(citeButton).not.toBeNull()
    fireEvent.click(citeButton!)
    expect(onCiteClick).toHaveBeenCalledWith({
      kind: 'page',
      sourceId: 'src-1',
      pageNumber: 5,
    })

    expect(container.textContent).toContain('危险脚本')
    expect(container.textContent).toContain('大小写绕过')
    expect(container.textContent).toContain('数据负载')
    expect(container.innerHTML).not.toContain('javascript:')
    expect(container.innerHTML).not.toContain('data:text/html')
    expect(container.querySelector('script')).toBeNull()
  })

  it('caches rendered formulas across streaming Markdown updates and reuses cached document output', () => {
    const katexSpy = vi.spyOn(katex, 'renderToString')
    const [source, setSource] = createSignal('流式推导：$\\alpha_{\\text{stream}} = \\beta^2 + 1$')

    const view = render(() => <RichMarkdown content={source()} />)
    expect(katexSpy).toHaveBeenCalledTimes(1)
    const firstHtml = view.container.innerHTML

    // Streaming delta extends surrounding prose without modifying the existing formula
    setSource('流式推导：$\\alpha_{\\text{stream}} = \\beta^2 + 1$，继续展开')
    flush()
    expect(katexSpy).toHaveBeenCalledTimes(1)
    expect(view.container.textContent).toContain('继续展开')

    // Adding a second formula renders only the new formula
    setSource('流式推导：$\\alpha_{\\text{stream}} = \\beta^2 + 1$，继续展开 $\\gamma_{\\text{stream}} = 2$')
    flush()
    expect(katexSpy).toHaveBeenCalledTimes(2)

    // Reverting to an already-cached document skips KaTeX completely
    setSource('流式推导：$\\alpha_{\\text{stream}} = \\beta^2 + 1$')
    flush()
    expect(katexSpy).toHaveBeenCalledTimes(2)
    expect(view.container.innerHTML).toBe(firstHtml)
  })

  it('neutralizes unsafe markdown image URLs, escapes image attributes, and prevents placeholder spoofing', () => {
    const content = [
      '![恶意脚本](javascript:alert(1)) ![数据图](data:text/html,<script>alert(1)</script>)',
      '![安全图 " onerror="alert(1)](https://example.com/fig.png "图题 \\" onclick=\\"alert(1)")',
      '字面占位符 UNICOURSEMATH0END 与 UNICOURSEBLOCK0END，公式 $a + b$。',
      ':::key',
      '核心公式 $c^2 = a^2 + b^2$',
      ':::',
    ].join('\n\n')

    const { container } = render(() => <RichMarkdown content={content} />)
    const imgs = [...container.querySelectorAll('img')]
    expect(imgs).toHaveLength(1)
    expect(imgs[0]?.getAttribute('src')).toBe('https://example.com/fig.png')
    expect(imgs[0]?.getAttribute('onerror')).toBeNull()
    expect(imgs[0]?.getAttribute('onclick')).toBeNull()
    expect(imgs[0]?.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(container.innerHTML).not.toContain('javascript:')
    expect(container.innerHTML).not.toContain('data:text/html')
    expect(container.textContent).toContain('恶意脚本')
    expect(container.textContent).toContain('UNICOURSEMATH0END')
    expect(container.textContent).toContain('UNICOURSEBLOCK0END')
    expect(container.querySelectorAll('.katex')).toHaveLength(2)
  })

  it('prevents attribute breakout from formulas/marks in link titles, keeps inline code literal, and enforces KaTeX trust: false', () => {
    const content = [
      '[安全链接](https://example.com "公式 $x$ 与标记 [[wave:y]] onfocus=alert(1)")',
      '行内代码 `[[wave:字面]]` 与 `[[cite:page:src-1:5]]` 与 `$HOME`。',
      '无效引用 [假引用](#cite:page:src-1:abc) 与 $\\href{javascript:alert(1)}{危险链接} \\htmlClass{evil}{x}$。',
    ].join('\n\n')

    const { container } = render(() => <RichMarkdown content={content} />)
    const anchors = [...container.querySelectorAll('a')]
    expect(anchors).toHaveLength(1)
    expect(anchors[0]?.getAttribute('onfocus')).toBeNull()
    expect(anchors[0]?.getAttribute('title')).toContain('$x$')
    expect(anchors[0]?.getAttribute('title')).toContain('[[wave:y]]')
    expect(container.querySelector('.mark-wave')).toBeNull()
    expect(container.querySelector('button.cite-chip')).toBeNull()
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
    expect(container.querySelector('.katex-html a')).toBeNull()
    expect(container.querySelector('.evil')).toBeNull()
    const codes = [...container.querySelectorAll('code')].map(c => c.textContent)
    expect(codes).toEqual(['[[wave:字面]]', '[[cite:page:src-1:5]]', '$HOME'])
  })

  it('reuses cached completed Markdown blocks across streaming updates without reparsing earlier blocks', () => {
    const lexSpy = vi.spyOn(Lexer.prototype, 'lex')
    const [source, setSource] = createSignal('第一段已完成：$E_1 = mc^2$\n\n第二段流式：开始')

    const view = render(() => <RichMarkdown content={source()} />)
    expect(lexSpy).toHaveBeenCalledTimes(2)
    expect(view.container.textContent).toContain('第一段已完成')

    lexSpy.mockClear()
    setSource('第一段已完成：$E_1 = mc^2$\n\n第二段流式：开始并继续追加')
    flush()
    expect(lexSpy).toHaveBeenCalledTimes(1)
    expect(lexSpy.mock.calls[0]?.[0]).toContain('第二段流式：开始并继续追加')
  })

  it('handles large malformed inline marks, unclosed delimiters, and indented code blocks in linear time', () => {
    const katexSpy = vi.spyOn(katex, 'renderToString')
    const indentedAndAdversarial = [
      '    $$ignored_indented_math$$',
      `${'[[cite:'.repeat(300)}`,
      `${'[[hl:'.repeat(300)}`,
      `${'\\\\'.repeat(300)}`,
      `${'\\$'.repeat(300)}`,
      `${'`'.repeat(300)}`,
      `${':::key\n'.repeat(120)}`,
      '[[wave:'.repeat(400),
      '\\['.repeat(400),
    ].join('\n\n')
    const { container } = render(() => <RichMarkdown content={indentedAndAdversarial} />)
    expect(container.textContent).toContain('[[wave:')
    expect(container.querySelector('.katex')).toBeNull()
    expect(katexSpy).not.toHaveBeenCalled()
  })

  it('bounds Markdown LRU cache by character budget and evicts stale documents', () => {
    const katexSpy = vi.spyOn(katex, 'renderToString')
    const firstDoc = `$\\alpha_{\\text{lru}}$ ${'m'.repeat(700_000)}`
    const [doc, setDoc] = createSignal(firstDoc)

    render(() => <RichMarkdown content={doc()} />)
    expect(katexSpy).toHaveBeenCalledTimes(1)

    // Exceed the 2M-character Markdown document cache budget (key + html per entry) to evict firstDoc
    setDoc(`第2段 ${'x'.repeat(700_000)}`)
    flush()

    // Revisiting firstDoc after eviction re-renders via marked while reusing KaTeX math cache
    const lexSpy = vi.spyOn(Lexer.prototype, 'lex')
    setDoc(firstDoc)
    flush()
    expect(lexSpy).toHaveBeenCalled()
    expect(katexSpy).toHaveBeenCalledTimes(1)
  })
})
