export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  maximized: boolean
}

export interface DisplayRect {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowSnapshot {
  bounds: WindowBounds
  maximized: boolean
  minimized: boolean
  fullScreen: boolean
}

export const DEFAULT_WINDOW_WIDTH = 1280
export const DEFAULT_WINDOW_HEIGHT = 820
export const MIN_WINDOW_WIDTH = 900
export const MIN_WINDOW_HEIGHT = 600
export const MAX_WINDOW_SIZE = 16384
export const MIN_WINDOW_COORD = -32768
export const MAX_WINDOW_COORD = 32768

const TITLEBAR_HEIGHT = 40
const MIN_VISIBLE_WIDTH = 120
const MIN_VISIBLE_HEIGHT = 100
const MIN_VISIBLE_TITLEBAR_HEIGHT = 24

/** Default window size and unmaximized state, centered by omitting coordinates. */
export function defaultWindowState(): WindowState {
  return {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    maximized: false,
  }
}

/**
 * Validates untrusted persisted window state. Any missing, non-integer, or
 * out-of-range field falls back cleanly to its default; position is kept only
 * when both `x` and `y` are valid integers in range.
 */
export function sanitizeWindowState(raw: unknown): WindowState {
  const defaults = defaultWindowState()
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return defaults
  const source = raw as Record<string, unknown>

  const width = isIntInRange(source.width, MIN_WINDOW_WIDTH, MAX_WINDOW_SIZE)
    ? normalizeZero(source.width)
    : defaults.width
  const height = isIntInRange(source.height, MIN_WINDOW_HEIGHT, MAX_WINDOW_SIZE)
    ? normalizeZero(source.height)
    : defaults.height
  const maximized = typeof source.maximized === 'boolean' ? source.maximized : defaults.maximized

  if (
    isIntInRange(source.x, MIN_WINDOW_COORD, MAX_WINDOW_COORD) &&
    isIntInRange(source.y, MIN_WINDOW_COORD, MAX_WINDOW_COORD)
  ) {
    return {
      width,
      height,
      x: normalizeZero(source.x),
      y: normalizeZero(source.y),
      maximized,
    }
  }

  return { width, height, maximized }
}

/**
 * Resolves persisted window state against the current displays' work areas.
 * Keeps position only when a meaningful part of the window and its titlebar are
 * reachable on a display; otherwise omits `x`/`y` so the OS centers it.
 */
export function resolveWindowState(
  raw: unknown,
  displays: readonly DisplayRect[],
  primaryDisplay?: DisplayRect,
): WindowState {
  const state = sanitizeWindowState(raw)
  const validDisplays = displays.filter(isValidDisplayRect)
  const validPrimary =
    primaryDisplay !== undefined && isValidDisplayRect(primaryDisplay) ? primaryDisplay : undefined

  if (state.x !== undefined && state.y !== undefined && validDisplays.length > 0) {
    let bestDisplay: DisplayRect | undefined
    let bestSize: { width: number; height: number } | undefined
    let bestArea = -1

    for (const display of validDisplays) {
      const width = clampWindowSize(state.width, MIN_WINDOW_WIDTH, display.width)
      const height = clampWindowSize(state.height, MIN_WINDOW_HEIGHT, display.height)
      const overlapArea = visibleOverlapArea({ x: state.x, y: state.y, width, height }, display)
      if (overlapArea !== undefined && overlapArea > bestArea) {
        bestArea = overlapArea
        bestDisplay = display
        bestSize = { width, height }
      }
    }

    if (bestDisplay !== undefined && bestSize !== undefined) {
      return {
        width: bestSize.width,
        height: bestSize.height,
        x: state.x,
        y: state.y,
        maximized: state.maximized,
      }
    }
  }

  const fallback = validPrimary ?? validDisplays[0]
  if (fallback === undefined) {
    return { width: state.width, height: state.height, maximized: state.maximized }
  }
  return {
    width: clampWindowSize(state.width, MIN_WINDOW_WIDTH, fallback.width),
    height: clampWindowSize(state.height, MIN_WINDOW_HEIGHT, fallback.height),
    maximized: state.maximized,
  }
}

/**
 * Tracks live window state without Electron dependencies so normal bounds are
 * preserved when a window is maximized, minimized, or closed while minimized.
 */
export class WindowStateTracker {
  #state: WindowState

  constructor(initial: WindowState) {
    this.#state = sanitizeWindowState(initial)
  }

  state(): WindowState {
    return { ...this.#state }
  }

  recordNormalBounds(snapshot: WindowSnapshot): void {
    if (snapshot.maximized || snapshot.minimized || snapshot.fullScreen) return
    const { bounds } = snapshot
    if (
      !Number.isFinite(bounds.width) ||
      !Number.isFinite(bounds.height) ||
      !Number.isFinite(bounds.x) ||
      !Number.isFinite(bounds.y)
    ) {
      return
    }
    const width = clampInt(bounds.width, MIN_WINDOW_WIDTH, MAX_WINDOW_SIZE)
    const height = clampInt(bounds.height, MIN_WINDOW_HEIGHT, MAX_WINDOW_SIZE)
    const x = Math.round(bounds.x)
    const y = Math.round(bounds.y)

    if (
      x >= MIN_WINDOW_COORD &&
      x <= MAX_WINDOW_COORD &&
      y >= MIN_WINDOW_COORD &&
      y <= MAX_WINDOW_COORD
    ) {
      this.#state = {
        width,
        height,
        x: normalizeZero(x),
        y: normalizeZero(y),
        maximized: this.#state.maximized,
      }
      return
    }

    this.#state = {
      width,
      height,
      maximized: this.#state.maximized,
    }
  }

  setMaximized(maximized: boolean): void {
    this.#state = { ...this.#state, maximized }
  }
}

function visibleOverlapArea(bounds: WindowBounds, display: DisplayRect): number | undefined {
  const overlapX =
    Math.min(bounds.x + bounds.width, display.x + display.width) - Math.max(bounds.x, display.x)
  const overlapY =
    Math.min(bounds.y + bounds.height, display.y + display.height) - Math.max(bounds.y, display.y)
  const titlebarBottom = bounds.y + Math.min(TITLEBAR_HEIGHT, bounds.height)
  const titlebarOverlapY =
    Math.min(titlebarBottom, display.y + display.height) - Math.max(bounds.y, display.y)

  if (
    overlapX < MIN_VISIBLE_WIDTH ||
    overlapY < MIN_VISIBLE_HEIGHT ||
    titlebarOverlapY < MIN_VISIBLE_TITLEBAR_HEIGHT
  ) {
    return undefined
  }
  return overlapX * overlapY
}

function isValidDisplayRect(rect: DisplayRect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  )
}

function clampWindowSize(size: number, minSize: number, displayExtent: number): number {
  const upper = Math.max(minSize, Math.floor(displayExtent))
  return Math.max(minSize, Math.min(size, upper))
}

function clampInt(value: number, min: number, max: number): number {
  return normalizeZero(Math.max(min, Math.min(max, Math.round(value))))
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}
