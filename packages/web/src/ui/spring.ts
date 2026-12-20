import type { Accessor } from 'solid-js'
import { createEffect, createSignal, getOwner, onCleanup, untrack } from 'solid-js'

export const motionSceneMs = 420

export const panelFrequency = 18.5
export const sceneFrequency = 13.5

const positionEpsilon = 0.5
const velocityEpsilon = 2.0

export function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

export function lerp(start: number, end: number, t: number): number {
  return start + (end - start) * t
}

export function smoothstep(t: number): number {
  const x = clamp01(t)
  return x * x * (3 - 2 * x)
}

export function glideEase(t: number): number {
  const u = 1 - clamp01(t)
  return 1 - u * u * u
}

export function settleEase(t: number): number {
  if (t <= 0) {
    return 0
  }
  if (t >= 1) {
    return 1
  }
  const u = t - 1
  return 1 + 1.9 * u * u * u + 0.9 * u * u
}

export interface SpringState {
  value: number
  target: number
  velocity: number
  unit: boolean
}

function isSpringMoving(state: SpringState): boolean {
  const posEps = state.unit ? positionEpsilon / 100 : positionEpsilon
  const velEps = state.unit ? velocityEpsilon / 100 : velocityEpsilon
  return Math.abs(state.value - state.target) > posEps || Math.abs(state.velocity) > velEps
}

export function stepSpringState(state: SpringState, dtSec: number, frequency: number): SpringState {
  const dt = Math.min(0.05, Math.max(0, dtSec))
  if (dt === 0) {
    return state
  }
  const displacement = state.value - state.target
  const travel = (frequency * displacement + state.velocity) * dt
  const decay = Math.exp(-frequency * dt)
  const nextValue = (displacement + travel) * decay + state.target
  const nextVelocity = (-frequency * travel + state.velocity) * decay
  const next: SpringState = {
    value: nextValue,
    target: state.target,
    velocity: nextVelocity,
    unit: state.unit,
  }
  if (!isSpringMoving(next)) {
    next.value = state.target
    next.velocity = 0
  }
  return next
}

export function prefersReducedMotionNow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

type ReducedMotionSignal = ReturnType<typeof createSignal<boolean>>

let sharedReducedMotion: ReducedMotionSignal | null = null
let activeMatchMediaFn: typeof window.matchMedia | undefined
let activeMediaList: MediaQueryList | null = null
let activeMediaListener: ((event: MediaQueryListEvent) => void) | null = null

function getSharedReducedMotion(): Accessor<boolean> {
  const hasMatchMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  if (!hasMatchMedia) {
    if (sharedReducedMotion === null) {
      sharedReducedMotion = createSignal(false)
    }
    return sharedReducedMotion[0]
  }
  if (sharedReducedMotion === null || activeMatchMediaFn !== window.matchMedia) {
    if (activeMediaList !== null && activeMediaListener !== null) {
      activeMediaList.removeEventListener('change', activeMediaListener)
    }
    activeMatchMediaFn = window.matchMedia
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const signalPair = createSignal(media.matches)
    const [, setReduced] = signalPair
    const onChange = (event: MediaQueryListEvent) => {
      setReduced(typeof event?.matches === 'boolean' ? event.matches : media.matches)
    }
    media.addEventListener('change', onChange)
    activeMediaList = media
    activeMediaListener = onChange
    sharedReducedMotion = signalPair
  }
  return sharedReducedMotion[0]
}

type FrameCallback = (now: number) => boolean

const activeCallbacks = new Set<FrameCallback>()
const frameBatch: FrameCallback[] = []
let rafId: number | null = null

function tickSharedFrames(now: number): void {
  rafId = null
  frameBatch.length = 0
  for (const cb of activeCallbacks) {
    frameBatch.push(cb)
  }
  for (let i = 0; i < frameBatch.length; i++) {
    const cb = frameBatch[i]!
    if (activeCallbacks.has(cb) && !cb(now)) {
      activeCallbacks.delete(cb)
    }
  }
  frameBatch.length = 0
  if (activeCallbacks.size > 0 && typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(tickSharedFrames)
  }
}

function scheduleSharedFrame(cb: FrameCallback): () => void {
  activeCallbacks.add(cb)
  if (rafId === null && typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(tickSharedFrames)
  }
  return () => {
    activeCallbacks.delete(cb)
  }
}

export function createSpring(
  target: Accessor<number>,
  opts?: { frequency?: number; unit?: boolean },
): {
  value: Accessor<number>
  moving: Accessor<boolean>
  snap: (nextValue: number) => void
} {
  const frequency = opts?.frequency ?? panelFrequency
  const unit = opts?.unit ?? false
  const reduced = getSharedReducedMotion()
  const initial = untrack(target)
  let reducedNow = untrack(reduced)

  let state: SpringState = {
    value: initial,
    target: initial,
    velocity: 0,
    unit,
  }
  let lastFrameMs = 0
  let stopFrame: (() => void) | null = null

  const [value, setValue] = createSignal(initial)
  const [moving, setMoving] = createSignal(false)

  function cancelLoop() {
    stopFrame?.()
    stopFrame = null
    lastFrameMs = 0
  }

  function stepFrame(now: number): boolean {
    if (reducedNow) {
      state = { value: state.target, target: state.target, velocity: 0, unit }
      setValue(state.target)
      setMoving(false)
      stopFrame = null
      lastFrameMs = 0
      return false
    }
    const prev = lastFrameMs === 0 ? now - 16.67 : lastFrameMs
    lastFrameMs = now
    state = stepSpringState(state, (now - prev) / 1000, frequency)
    setValue(state.value)
    const active = isSpringMoving(state)
    setMoving(active)
    if (!active) {
      stopFrame = null
      lastFrameMs = 0
    }
    return active
  }

  createEffect(
    () => ({ nextTarget: target(), isReduced: reduced() }),
    ({ nextTarget, isReduced }) => {
      reducedNow = isReduced
      state = { ...state, target: nextTarget }
      if (isReduced || !isSpringMoving(state)) {
        cancelLoop()
        state = { value: nextTarget, target: nextTarget, velocity: 0, unit }
        setValue(nextTarget)
        setMoving(false)
        return
      }
      setMoving(true)
      if (stopFrame === null) {
        lastFrameMs = 0
        stopFrame = scheduleSharedFrame(stepFrame)
      }
    },
  )

  if (getOwner() !== null) {
    onCleanup(cancelLoop)
  }

  function snap(nextValue: number) {
    cancelLoop()
    state = { value: nextValue, target: nextValue, velocity: 0, unit }
    setValue(nextValue)
    setMoving(false)
  }

  return { value, moving, snap }
}

export function createProgressTween(
  triggerKey: Accessor<string>,
  durationMs: Accessor<number>,
): {
  progress: Accessor<number>
  active: Accessor<boolean>
} {
  const reduced = getSharedReducedMotion()
  const [progress, setProgress] = createSignal(1)
  const [active, setActive] = createSignal(false)
  let previousKey: string | undefined
  let startMs = 0
  let stopFrame: (() => void) | null = null

  function cancelLoop() {
    stopFrame?.()
    stopFrame = null
    startMs = 0
  }

  createEffect(
    () => ({ key: triggerKey(), duration: durationMs(), isReduced: reduced() }),
    ({ key, duration, isReduced }) => {
      if (previousKey === undefined) {
        previousKey = key
        return
      }
      if (isReduced || duration <= 0) {
        previousKey = key
        cancelLoop()
        setProgress(1)
        setActive(false)
        return
      }
      if (key === previousKey) {
        return
      }
      previousKey = key
      cancelLoop()
      setProgress(0)
      setActive(true)
      stopFrame = scheduleSharedFrame(now => {
        if (startMs === 0) {
          startMs = now
        }
        const next = clamp01((now - startMs) / duration)
        setProgress(next)
        const running = next < 1
        setActive(running)
        if (!running) {
          stopFrame = null
          startMs = 0
        }
        return running
      })
    },
  )

  if (getOwner() !== null) {
    onCleanup(cancelLoop)
  }

  return { progress, active }
}
