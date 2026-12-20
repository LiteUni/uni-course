import { createRoot, createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { createProgressTween, createSpring, sceneFrequency, settleEase, stepSpringState } from './spring.ts'
import {
  buildStageScene,
  computeDeskColumnWidth,
  computeDeskPerWindow,
  computeLaneRest,
  computeStageColumns,
  computeStageShiftFrames,
  placeHorizonBlocks,
} from './stage.ts'

describe('spring physics and spatial stage math', () => {
  it('converges critically damped spring to target without runaway', () => {
    let state = { value: 280, target: 440, velocity: 0, unit: false }
    for (let i = 0; i < 60; i++) {
      state = stepSpringState(state, 1 / 60, 18.5)
    }
    expect(state.value).toBe(440)
    expect(state.velocity).toBe(0)
    expect(settleEase(0)).toBe(0)
    expect(settleEase(1)).toBe(1)
    expect(settleEase(0.65)).toBeGreaterThan(1)
  })

  it('flies the Desk smoothly from right-edge lane rest (at=0) to full viewport (at=1)', () => {
    const rest = computeLaneRest(1280, 800)
    const atField = buildStageScene(1280, 800, 0, rest)
    expect(atField.field.offsetX).toBe(0)
    expect(atField.field.shown).toBe(1)
    expect(atField.desk.scale).toBeCloseTo(rest.w / 1280, 4)
    expect(atField.desk.offsetX + 640).toBeCloseTo(rest.x + rest.w / 2, 2)
    expect(atField.desk.cornerPx).toBeGreaterThan(20)

    const atDesk = buildStageScene(1280, 800, 1, rest)
    expect(atDesk.field.offsetX).toBeLessThan(0)
    expect(atDesk.field.shown).toBeLessThan(1)
    expect(atDesk.desk.scale).toBe(1)
    expect(atDesk.desk.offsetX).toBe(0)
    expect(atDesk.desk.offsetY).toBe(0)
    expect(atDesk.desk.cornerPx).toBe(0)
  })

  it('places horizon blocks outward below and balanced above the middle band', () => {
    const { cols, colWidth } = computeStageColumns(1100)
    expect(cols).toBe(3)
    const result = placeHorizonBlocks([220, 200, 210, 190, 190, 180], {
      cols,
      colWidth,
      gap: 14,
      above: 42,
      below: 64,
      roomBelow: 240,
      roomAbove: 220,
    })

    expect(result.rects).toHaveLength(6)
    const belowCount = result.rects.filter(r => r.y > 0).length
    const aboveCount = result.rects.filter(r => r.y < 0).length
    expect(belowCount).toBeGreaterThan(0)
    expect(aboveCount).toBeGreaterThan(0)
    expect(result.screenOrder[0]).not.toBeUndefined()
  })

  it('staggers stageSwap cards for in-field settings and adapts multi-column desk counts', () => {
    const from = [{ id: 'course-1', rect: { x: 0, y: 60, w: 320, h: 180 } }]
    const to = [
      { id: 'set-0', rect: { x: -334, y: 60, w: 320, h: 180 }, orderIndex: 0 },
      { id: 'set-1', rect: { x: 0, y: 60, w: 320, h: 180 }, orderIndex: 1 },
    ]
    const mid = computeStageShiftFrames(from, to, {
      depth: 'swap',
      visTop: -300,
      visBot: 300,
      t: 0.25,
    })
    const outFrame = mid.find(f => f.id === 'course-1')
    const set0 = mid.find(f => f.id === 'set-0')
    const set1 = mid.find(f => f.id === 'set-1')
    expect(outFrame?.rect.y).toBeGreaterThan(60)
    expect(set0?.shown).toBeGreaterThan(set1?.shown ?? 0)

    expect(computeDeskPerWindow(1, 1280)).toBe(1)
    expect(computeDeskPerWindow(2, 1280)).toBe(2)
    expect(computeDeskPerWindow(3, 1440)).toBe(3)
    expect(computeDeskPerWindow(3, 390)).toBe(1)
    expect(computeDeskColumnWidth(1200, 2, 1)).toBeCloseTo(599.5, 2)
  })

  it('advances createSpring continuously across multi-frame requestAnimationFrame ticks to target', async () => {
    const queue = new Map<number, FrameRequestCallback>()
    let nextId = 1
    const origRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextId++
      queue.set(id, cb)
      return id
    }
    try {
      let disposeFn: (() => void) | undefined
      let setTarget!: (next: number) => void
      const spring = createRoot(dispose => {
        disposeFn = dispose
        const [target, setNextTarget] = createSignal(0)
        setTarget = setNextTarget
        return createSpring(target, { frequency: sceneFrequency, unit: true })
      })
      setTarget(1)
      flush()
      let now = 1000
      for (let frame = 0; frame < 60 && queue.size > 0; frame++) {
        const pending = [...queue.values()]
        queue.clear()
        now += 16.67
        for (const cb of pending) {
          cb(now)
        }
        flush()
      }
      expect(spring.value()).toBe(1)
      expect(spring.moving()).toBe(false)
      disposeFn?.()
    } finally {
      globalThis.requestAnimationFrame = origRaf
    }
  })

  it('shares one matchMedia listener across multiple springs and tweens', () => {
    const origMatchMedia = window.matchMedia
    let reducedMatches = false
    const changeListeners = new Set<() => void>()
    const matchMediaSpy = vi.fn((query: string) => ({
      get matches() {
        return reducedMatches && query === '(prefers-reduced-motion: reduce)'
      },
      media: query,
      addEventListener: vi.fn((_event: string, listener: () => void) => {
        changeListeners.add(listener)
      }),
      removeEventListener: vi.fn((_event: string, listener: () => void) => {
        changeListeners.delete(listener)
      }),
    }))
    Object.defineProperty(window, 'matchMedia', { writable: true, value: matchMediaSpy })

    try {
      let disposeFn: (() => void) | undefined
      let setTarget!: (next: number) => void
      const { s1, s2 } = createRoot(dispose => {
        disposeFn = dispose
        const [target, setNextTarget] = createSignal(0)
        setTarget = setNextTarget
        const first = createSpring(target)
        const second = createSpring(target)
        createProgressTween(
          () => String(target()),
          () => 200,
        )
        return { s1: first, s2: second }
      })

      expect(matchMediaSpy).toHaveBeenCalledTimes(1)
      expect(changeListeners.size).toBe(1)

      reducedMatches = true
      for (const listener of changeListeners) {
        listener()
      }
      setTarget(100)
      flush()
      expect(s1.value()).toBe(100)
      expect(s1.moving()).toBe(false)
      expect(s2.value()).toBe(100)
      expect(s2.moving()).toBe(false)
      disposeFn?.()
    } finally {
      Object.defineProperty(window, 'matchMedia', { writable: true, value: origMatchMedia })
    }
  })

  it('snaps createProgressTween immediately when reduced motion toggles on or duration drops to zero', () => {
    const origMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: () => ({
        matches: true,
        media: '(prefers-reduced-motion: reduce)',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    })

    try {
      const [key, setKey] = createSignal('k1')
      const [duration, setDuration] = createSignal(250)
      let disposeFn: (() => void) | undefined
      const tween = createRoot(dispose => {
        disposeFn = dispose
        return createProgressTween(key, duration)
      })

      setDuration(0)
      flush()
      expect(tween.progress()).toBe(1)
      expect(tween.active()).toBe(false)

      setKey('k2')
      flush()
      expect(tween.progress()).toBe(1)
      expect(tween.active()).toBe(false)
      disposeFn?.()
    } finally {
      Object.defineProperty(window, 'matchMedia', { writable: true, value: origMatchMedia })
    }
  })
})
