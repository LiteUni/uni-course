import type { SelectOption } from './Field.tsx'
import { cleanup, fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Field, Select } from './Field.tsx'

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
  cleanup()
  for (const [name] of popoverMethods) {
    const desc = originalPopoverDescs.get(name)
    if (desc) {
      Object.defineProperty(HTMLElement.prototype, name, desc)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, name)
    }
  }
})

describe('field and searchable select', () => {
  it('renders Field labels and falls back to raw value when options are empty', () => {
    const { container } = render(() => (
      <Field for="model-select" label="推理模型">
        <Select
          id="model-select"
          searchable
          allowCustomValue
          options={[]}
          value="remote-magpie-sg/auto/gemini-4-carbon"
          onChange={() => {}}
        />
      </Field>
    ))

    const label = container.querySelector('label[for="model-select"]')
    expect(label?.textContent).toBe('推理模型')

    const trigger = container.querySelector<HTMLButtonElement>('button#model-select')
    expect(trigger?.textContent).toContain('remote-magpie-sg/auto/gemini-4-carbon')
  })

  it('filters options, picks by click, clears query on close, and confirms custom value via Enter without submitting form', () => {
    const onSubmit = vi.fn<(event: SubmitEvent) => void>(e => e.preventDefault())
    const options: SelectOption[] = [
      {
        value: 'remote-magpie-sg/auto/gemini-4-neon',
        label: 'remote-magpie-sg/auto/gemini-4-neon',
        description: 'Neon',
      },
      {
        value: 'remote-magpie-sg/auto/gemini-4-carbon',
        label: 'remote-magpie-sg/auto/gemini-4-carbon',
        description: 'Carbon',
      },
    ]

    const { container } = render(() => {
      const [value, setValue] = createSignal('remote-magpie-sg/auto/gemini-4-neon')
      return (
        <form onSubmit={e => onSubmit(e)}>
          <Select
            id="model-select"
            searchable
            allowCustomValue
            searchPlaceholder="搜索或输入模型 ID…"
            options={options}
            value={value()}
            onChange={v => setValue(v)}
          />
        </form>
      )
    })

    const trigger = container.querySelector<HTMLButtonElement>('button#model-select')!
    const searchInput = container.querySelector<HTMLInputElement>('input[placeholder="搜索或输入模型 ID…"]')!

    fireEvent.click(trigger)
    flush()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    fireEvent.input(searchInput, { target: { value: 'Carbon' } })
    flush()
    const carbonOpt = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(el =>
      el.textContent?.includes('gemini-4-carbon'),
    )
    expect(carbonOpt).toBeDefined()
    fireEvent.click(carbonOpt!)
    flush()

    expect(trigger.textContent).toContain('remote-magpie-sg/auto/gemini-4-carbon')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(searchInput.value).toBe('')

    fireEvent.click(trigger)
    flush()
    fireEvent.input(searchInput, { target: { value: 'custom/my-model' } })
    flush()
    fireEvent.keyDown(searchInput, { key: 'Enter' })
    flush()

    expect(onSubmit).not.toHaveBeenCalled()
    expect(trigger.textContent).toContain('custom/my-model')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })
})
