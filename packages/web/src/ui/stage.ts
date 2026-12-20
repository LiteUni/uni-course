import { clamp01, glideEase, lerp, settleEase } from './spring.ts'

export interface StageRect {
  x: number
  y: number
  w: number
  h: number
}

export interface StageScene {
  field: {
    offsetX: number
    shown: number
  }
  desk: {
    scale: number
    offsetX: number
    offsetY: number
    cornerPx: number
  }
  upright: number
}

export const laneWidthPx = 52
const fieldGapPx = 14
const laneShownPx = laneWidthPx - fieldGapPx
export const mobileBreakpointPx = 768

const defaultStageAside = {
  shift: 0.14,
  dim: 0.48,
}

export function computeLaneRest(viewportW: number, viewportH: number): StageRect {
  const safeW = Math.max(viewportW, 1)
  const safeH = Math.max(viewportH, 1)
  if (viewportW < mobileBreakpointPx) {
    const pw = Math.max(120, Math.round(safeW * 0.42))
    const ph = Math.max(140, Math.round((pw * safeH) / safeW))
    return {
      x: safeW + 12,
      y: safeH / 2 - ph / 2,
      w: pw,
      h: ph,
    }
  }
  const ph = Math.max((2 * laneShownPx * safeH) / safeW, Math.min(safeH * 0.38, Math.max(0, safeH - 120)))
  const pw = (ph * safeW) / safeH
  return {
    x: safeW - laneShownPx,
    y: safeH / 2 - ph / 2,
    w: pw,
    h: ph,
  }
}

export function buildStageScene(viewportW: number, viewportH: number, at: number, rest: StageRect): StageScene {
  const clampedAt = clamp01(at)
  const away = 1 - clampedAt
  const safeW = Math.max(viewportW, 1)
  const safeH = Math.max(viewportH, 1)
  const scale = lerp(1, rest.w / safeW, away)
  const cornerPx = away * (12 / Math.max(scale, 0.14))

  return {
    field: {
      offsetX: clampedAt === 0 ? 0 : -clampedAt * defaultStageAside.shift * safeW,
      shown: 1 - clampedAt * defaultStageAside.dim,
    },
    desk: {
      scale,
      offsetX: away * (rest.x + rest.w / 2 - safeW / 2),
      offsetY: away * (rest.y + rest.h / 2 - safeH / 2),
      cornerPx,
    },
    upright: clampedAt,
  }
}

export function computeStageColumns(
  innerW: number,
  least = 290,
  most = 370,
  gap = fieldGapPx,
): { cols: number; colWidth: number } {
  const safeW = Math.max(200, innerW)
  const cols = Math.max(1, Math.floor((safeW + gap) / (least + gap)))
  const colWidth = Math.max(1, Math.min(most, (safeW - (cols - 1) * gap) / cols))
  return { cols, colWidth }
}

interface StageSlot {
  col: number
  below: boolean
}

function stageAcrossOrder(cols: number): number[] {
  const across: number[] = []
  let right = Math.floor(cols / 2)
  let left = right - 1
  if (cols % 2 === 1) {
    across.push(right)
    right++
  }
  while (left >= 0) {
    across.push(right, left)
    right++
    left--
  }
  return across
}

export interface HorizonPlacementOptions {
  cols: number
  colWidth: number
  gap: number
  above: number
  below: number
  roomBelow: number
  roomAbove: number
}

export interface HorizonPlacementResult {
  rects: StageRect[]
  slots: StageSlot[]
  belowReach: number
  aboveReach: number
  screenOrder: number[]
  poiseY: number
}

function stageScreenOrder(rects: ReadonlyArray<StageRect>, levels: ReadonlyArray<number>): number[] {
  const indices = rects.map((_, idx) => idx)
  indices.sort((a, b) => {
    const ra = rects[a]!
    const rb = rects[b]!
    const aboveA = ra.y < 0
    const aboveB = rb.y < 0
    if (aboveA !== aboveB) {
      return aboveA ? -1 : 1
    }
    if (levels[a]! !== levels[b]!) {
      return aboveA ? levels[b]! - levels[a]! : levels[a]! - levels[b]!
    }
    return ra.x - rb.x
  })
  return indices
}

// Curves horizon shift subtly toward center while bounding vertical travel inside the viewport
function leanPoise(distance: number, room: number): number {
  if (room <= 0 || distance <= 0) {
    return 0
  }
  return (distance * room) / (distance + room)
}

export function placeHorizonBlocks(
  heights: ReadonlyArray<number>,
  opts: HorizonPlacementOptions,
): HorizonPlacementResult {
  const cols = Math.max(1, opts.cols)
  const across = stageAcrossOrder(cols)
  const totalWidth = cols * opts.colWidth + (cols - 1) * opts.gap
  const left = -totalWidth / 2
  const fillBelow = Array.from<number>({ length: cols }).fill(opts.below)
  const fillAbove = Array.from<number>({ length: cols }).fill(opts.above)

  function nearestIn(fill: ReadonlyArray<number>): { col: number; start: number } {
    let bestCol = across[0]!
    let bestStart = fill[bestCol]!
    for (let i = 1; i < across.length; i++) {
      const col = across[i]!
      if (fill[col]! < bestStart) {
        bestCol = col
        bestStart = fill[col]!
      }
    }
    return { col: bestCol, start: bestStart }
  }

  const rects: StageRect[] = []
  const slots: StageSlot[] = []
  const levels: number[] = []
  const belowCount = Array.from<number>({ length: cols }).fill(0)
  const aboveCount = Array.from<number>({ length: cols }).fill(0)
  let overCount = 0

  for (let i = 0; i < heights.length; i++) {
    const h = heights[i]!
    const fullBelow = Math.min(...fillBelow) - opts.gap >= opts.below + opts.roomBelow
    const belowCand = nearestIn(fillBelow)
    const aboveCand = nearestIn(fillAbove)

    let slot: StageSlot
    if (i < cols) {
      slot = { col: across[i]!, below: true }
    } else if (belowCand.start + h <= opts.below + opts.roomBelow) {
      slot = { col: belowCand.col, below: true }
    } else if (
      aboveCand.start < belowCand.start &&
      (aboveCand.start + h <= opts.above + opts.roomAbove || fullBelow) &&
      (overCount > 0 || heights.length - i >= cols || cols > 1)
    ) {
      slot = { col: aboveCand.col, below: false }
    } else {
      slot = { col: belowCand.col, below: true }
    }

    slots.push(slot)
    if (!slot.below) {
      overCount++
    }
    const x = left + slot.col * (opts.colWidth + opts.gap)
    if (slot.below) {
      const y = fillBelow[slot.col]!
      rects.push({ x, y, w: opts.colWidth, h })
      levels.push(belowCount[slot.col]!)
      belowCount[slot.col]!++
      fillBelow[slot.col] = y + h + opts.gap
    } else {
      const y = -fillAbove[slot.col]! - h
      rects.push({ x, y, w: opts.colWidth, h })
      if (y < 0) {
        levels.push(aboveCount[slot.col]!)
        aboveCount[slot.col]!++
      } else {
        levels.push(belowCount[slot.col]!)
        belowCount[slot.col]!++
      }
      fillAbove[slot.col] = fillAbove[slot.col]! + h + opts.gap
    }
  }

  let belowReach = opts.below
  let aboveReach = opts.above
  for (const r of rects) {
    if (r.y >= 0) {
      belowReach = Math.max(belowReach, r.y + r.h)
    } else {
      aboveReach = Math.max(aboveReach, -r.y)
    }
  }

  const cardsBelow = Math.max(0, belowReach - opts.below)
  const cardsAbove = Math.max(0, aboveReach - opts.above)
  const rawPoiseY = (cardsBelow - cardsAbove) / 2
  const maxUp = Math.max(0, opts.roomAbove)
  const maxDown = Math.max(0, opts.roomBelow)
  const boundedPoise = Math.max(-maxDown, Math.min(maxUp, rawPoiseY))
  const poiseY =
    boundedPoise >= 0
      ? leanPoise(boundedPoise, Math.max(120, opts.roomAbove + opts.above))
      : -leanPoise(-boundedPoise, Math.max(120, opts.roomBelow + opts.below))

  return {
    rects,
    slots,
    belowReach,
    aboveReach,
    screenOrder: stageScreenOrder(rects, levels),
    poiseY,
  }
}

export type StageShiftDepth = 'across' | 'down' | 'up' | 'swap'

export interface StageShiftItem {
  id: string
  rect: StageRect
  orderIndex?: number
}

export interface StageShiftFrame {
  id: string
  rect: StageRect
  shown: number
  scale: number
  entering: boolean
}

const swapOut = 0.3
const swapIn = 0.15
const swapSpread = 0.3
const swapEach = 0.55
const swapStagger = 12

function lerpRect(a: StageRect, b: StageRect, t: number): StageRect {
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    w: lerp(a.w, b.w, t),
    h: lerp(a.h, b.h, t),
  }
}

function centeredScaledRect(r: StageRect, factor: number): StageRect {
  const w = r.w * factor
  const h = r.h * factor
  return {
    x: r.x + (r.w - w) / 2,
    y: r.y + (r.h - h) / 2,
    w,
    h,
  }
}

export interface PreparedStageShift {
  depth: StageShiftDepth
  from: ReadonlyArray<StageShiftItem>
  to: ReadonlyArray<StageShiftItem>
  settledFrames: StageShiftFrame[]
  inScale: number
  outScale: number
  exits: ReadonlyArray<{ id: string; fromRect: StageRect; targetRect: StageRect }>
  entries: ReadonlyArray<{ id: string; toRect: StageRect; fromRect?: StageRect; enterStart?: StageRect }>
  hasExplicitEnterRect: boolean
  hasExplicitExitRect: boolean
}

function lerpRectWithOffset(a: StageRect, dx: number, dy: number, t: number): StageRect {
  return {
    x: lerp(a.x, a.x + dx, t),
    y: lerp(a.y, a.y + dy, t),
    w: a.w,
    h: a.h,
  }
}

export function prepareStageShift(
  from: ReadonlyArray<StageShiftItem>,
  to: ReadonlyArray<StageShiftItem>,
  opts: {
    depth: StageShiftDepth
    enterRect?: StageRect
    exitRect?: StageRect
  },
): PreparedStageShift {
  const settledFrames = to.map(item => ({
    id: item.id,
    rect: item.rect,
    shown: 1,
    scale: 1,
    entering: true,
  }))
  const inScale = opts.depth === 'down' ? 0.92 : opts.depth === 'up' ? 1.08 : 0.96
  const outScale = opts.depth === 'down' ? 1.08 : opts.depth === 'up' ? 0.92 : 0.96

  if (opts.depth === 'swap') {
    return {
      depth: opts.depth,
      from,
      to,
      settledFrames,
      inScale,
      outScale,
      exits: [],
      entries: [],
      hasExplicitEnterRect: false,
      hasExplicitExitRect: false,
    }
  }

  const fromById = new Map<string, StageShiftItem>()
  for (const item of from) {
    fromById.set(item.id, item)
  }
  const toIds = new Set<string>()
  for (const item of to) {
    toIds.add(item.id)
  }

  const exits: Array<{ id: string; fromRect: StageRect; targetRect: StageRect }> = []
  for (const item of from) {
    if (!toIds.has(item.id)) {
      exits.push({
        id: item.id,
        fromRect: item.rect,
        targetRect: opts.exitRect ?? centeredScaledRect(item.rect, outScale),
      })
    }
  }

  const entries: Array<{ id: string; toRect: StageRect; fromRect?: StageRect; enterStart?: StageRect }> = []
  for (const item of to) {
    const prev = fromById.get(item.id)
    if (prev !== undefined) {
      entries.push({ id: item.id, toRect: item.rect, fromRect: prev.rect })
    } else {
      entries.push({
        id: item.id,
        toRect: item.rect,
        enterStart: opts.enterRect ?? centeredScaledRect(item.rect, inScale),
      })
    }
  }

  return {
    depth: opts.depth,
    from,
    to,
    settledFrames,
    inScale,
    outScale,
    exits,
    entries,
    hasExplicitEnterRect: opts.enterRect !== undefined,
    hasExplicitExitRect: opts.exitRect !== undefined,
  }
}

export function evaluatePreparedStageShift(
  prepared: PreparedStageShift,
  opts: {
    visTop: number
    visBot: number
    t: number
  },
): StageShiftFrame[] {
  const t = clamp01(opts.t)
  if (t >= 1) {
    return prepared.settledFrames
  }
  if (prepared.depth === 'swap') {
    return computeStageSwapFrames(prepared.from, prepared.to, opts.visTop, opts.visBot, t)
  }

  const eased = glideEase(t)
  const exitShown = clamp01(1 - eased * 2)
  const exitScale = prepared.hasExplicitExitRect ? lerp(1, 0.94, eased) : lerp(1, prepared.outScale, eased)
  const enterShown = clamp01((eased - 0.25) / 0.75)
  const enterScale = prepared.hasExplicitEnterRect ? lerp(0.92, 1, eased) : lerp(prepared.inScale, 1, eased)
  const frames: StageShiftFrame[] = []

  for (const exit of prepared.exits) {
    frames.push({
      id: exit.id,
      rect: lerpRect(exit.fromRect, exit.targetRect, eased),
      shown: exitShown,
      scale: exitScale,
      entering: false,
    })
  }

  for (const entry of prepared.entries) {
    if (entry.fromRect !== undefined) {
      frames.push({
        id: entry.id,
        rect: lerpRect(entry.fromRect, entry.toRect, eased),
        shown: 1,
        scale: 1,
        entering: true,
      })
      continue
    }
    frames.push({
      id: entry.id,
      rect: lerpRect(entry.enterStart!, entry.toRect, eased),
      shown: enterShown,
      scale: enterScale,
      entering: true,
    })
  }

  return frames
}

function computeStageSwapFrames(
  from: ReadonlyArray<StageShiftItem>,
  to: ReadonlyArray<StageShiftItem>,
  visTop: number,
  visBot: number,
  t: number,
): StageShiftFrame[] {
  const frames: StageShiftFrame[] = []
  if (t < swapOut) {
    const outRaw = clamp01(t / swapOut)
    const out = 1 - (1 - outRaw) * (1 - outRaw)
    for (const f of from) {
      frames.push({
        id: f.id,
        rect: lerpRectWithOffset(f.rect, 0, 6, out),
        shown: 1 - out,
        scale: 1,
        entering: false,
      })
    }
  }

  let visibleRank = 0
  for (const item of to) {
    let rank = 0
    if (item.rect.y + item.rect.h >= visTop && item.rect.y <= visBot) {
      rank = item.orderIndex ?? visibleRank
      visibleRank++
    }
    const start = swapIn + (swapSpread * Math.min(rank, swapStagger)) / swapStagger
    const k = clamp01((t - start) / swapEach)
    const riseFraction = 1 - settleEase(k)
    frames.push({
      id: item.id,
      rect: lerpRectWithOffset(item.rect, 0, 14, riseFraction),
      shown: glideEase(k),
      scale: 1,
      entering: true,
    })
  }
  return frames
}

export function computeStageShiftFrames(
  from: ReadonlyArray<StageShiftItem>,
  to: ReadonlyArray<StageShiftItem>,
  opts: {
    depth: StageShiftDepth
    enterRect?: StageRect
    exitRect?: StageRect
    visTop: number
    visBot: number
    t: number
  },
): StageShiftFrame[] {
  const prepared = prepareStageShift(from, to, opts)
  return evaluatePreparedStageShift(prepared, opts)
}

export function computeDeskPerWindow(count: number, innerW: number, minPageW = 460, gap = 1): number {
  if (count <= 1 || innerW < 860) {
    return 1
  }
  if (count >= 3 && (innerW - 2 * gap) / 3 >= minPageW) {
    return 3
  }
  return 2
}

export function computeDeskColumnWidth(innerW: number, perWindow: number, gap = 1): number {
  return Math.max(0, (innerW - (perWindow - 1) * gap) / Math.max(perWindow, 1))
}
