import { describe, expect, it } from 'vitest'
import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MAX_WINDOW_COORD,
  MAX_WINDOW_SIZE,
  MIN_WINDOW_COORD,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  WindowStateTracker,
  defaultWindowState,
  resolveWindowState,
  sanitizeWindowState,
} from './window-state.ts'
import type { DisplayRect } from './window-state.ts'

const PRIMARY: DisplayRect = { x: 0, y: 0, width: 1920, height: 1040 }
const SECONDARY_RIGHT: DisplayRect = { x: 1920, y: 0, width: 2560, height: 1400 }
const SECONDARY_LEFT: DisplayRect = { x: -1920, y: 0, width: 1920, height: 1040 }

describe('sanitizeWindowState', () => {
  it('returns defaults for missing or non-object input', () => {
    for (const raw of [undefined, null, 'bad', 42, true, [1280, 820], {}]) {
      expect(sanitizeWindowState(raw)).toEqual({
        width: DEFAULT_WINDOW_WIDTH,
        height: DEFAULT_WINDOW_HEIGHT,
        maximized: false,
      })
    }
  })

  it('accepts valid integer bounds at boundaries and normalizes -0', () => {
    expect(
      sanitizeWindowState({
        width: MIN_WINDOW_WIDTH,
        height: MIN_WINDOW_HEIGHT,
        x: -0,
        y: -0,
        maximized: true,
      }),
    ).toEqual({
      width: 900,
      height: 600,
      x: 0,
      y: 0,
      maximized: true,
    })

    expect(
      sanitizeWindowState({
        width: MAX_WINDOW_SIZE,
        height: MAX_WINDOW_SIZE,
        x: MIN_WINDOW_COORD,
        y: MAX_WINDOW_COORD,
        maximized: false,
      }),
    ).toEqual({
      width: MAX_WINDOW_SIZE,
      height: MAX_WINDOW_SIZE,
      x: MIN_WINDOW_COORD,
      y: MAX_WINDOW_COORD,
      maximized: false,
    })
  })

  it('falls back per-field for invalid types, non-integers, and out-of-range values', () => {
    expect(
      sanitizeWindowState({
        width: 899,
        height: 16385,
        x: 100,
        y: 200,
        maximized: 'yes',
      }),
    ).toEqual({
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
      x: 100,
      y: 200,
      maximized: false,
    })

    expect(
      sanitizeWindowState({
        width: 1100.5,
        height: Number.NaN,
        x: Number.POSITIVE_INFINITY,
        y: 120,
        maximized: true,
      }),
    ).toEqual({
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
      maximized: true,
    })

    expect(
      sanitizeWindowState({
        width: '1400',
        height: 750,
        x: 50,
        maximized: 1,
      }),
    ).toEqual({
      width: DEFAULT_WINDOW_WIDTH,
      height: 750,
      maximized: false,
    })

    expect(
      sanitizeWindowState({
        width: 1400,
        height: 750,
        x: MIN_WINDOW_COORD - 1,
        y: 100,
        maximized: false,
      }),
    ).toEqual({
      width: 1400,
      height: 750,
      maximized: false,
    })
  })
})

describe('resolveWindowState', () => {
  it('preserves valid position and size on the primary display', () => {
    expect(
      resolveWindowState(
        { width: 1100, height: 700, x: 120, y: 80, maximized: true },
        [PRIMARY],
        PRIMARY,
      ),
    ).toEqual({
      width: 1100,
      height: 700,
      x: 120,
      y: 80,
      maximized: true,
    })
  })

  it('preserves position on connected secondary monitors (right and negative-left)', () => {
    expect(
      resolveWindowState(
        { width: 1400, height: 900, x: 2100, y: 120, maximized: false },
        [PRIMARY, SECONDARY_RIGHT],
        PRIMARY,
      ),
    ).toEqual({
      width: 1400,
      height: 900,
      x: 2100,
      y: 120,
      maximized: false,
    })

    expect(
      resolveWindowState(
        { width: 1200, height: 800, x: -1600, y: 90, maximized: true },
        [PRIMARY, SECONDARY_LEFT],
        PRIMARY,
      ),
    ).toEqual({
      width: 1200,
      height: 800,
      x: -1600,
      y: 90,
      maximized: true,
    })
  })

  it('falls back to centered position when saved coordinates are off-screen (unplugged monitor)', () => {
    expect(
      resolveWindowState(
        { width: 1400, height: 900, x: 2100, y: 120, maximized: false },
        [PRIMARY],
        PRIMARY,
      ),
    ).toEqual({
      width: 1400,
      height: 900,
      maximized: false,
    })

    expect(
      resolveWindowState(
        { width: 1200, height: 800, x: -1600, y: 90, maximized: true },
        [PRIMARY],
        PRIMARY,
      ),
    ).toEqual({
      width: 1200,
      height: 800,
      maximized: true,
    })
  })

  it('rejects positions with unreachable titlebar or sliver-only overlap', () => {
    // Titlebar pushed above the top of the screen
    expect(
      resolveWindowState(
        { width: 1200, height: 800, x: 100, y: -30, maximized: false },
        [PRIMARY],
        PRIMARY,
      ),
    ).toEqual({ width: 1200, height: 800, maximized: false })

    // Only a narrow sliver visible on the right edge
    expect(
      resolveWindowState(
        { width: 1200, height: 800, x: 1860, y: 100, maximized: false },
        [PRIMARY],
        PRIMARY,
      ),
    ).toEqual({ width: 1200, height: 800, maximized: false })

    // Pushed below the bottom taskbar so <100px is visible
    expect(
      resolveWindowState(
        { width: 1200, height: 800, x: 100, y: 990, maximized: false },
        [PRIMARY],
        PRIMARY,
      ),
    ).toEqual({ width: 1200, height: 800, maximized: false })

    // Windows snap border (-8, -8) still keeps 32px of titlebar reachable -> preserved
    expect(
      resolveWindowState(
        { width: 1200, height: 800, x: -8, y: -8, maximized: false },
        [PRIMARY],
        PRIMARY,
      ),
    ).toEqual({ width: 1200, height: 800, x: -8, y: -8, maximized: false })
  })

  it('clamps oversized dimensions to the target display work area while honoring minWidth/minHeight', () => {
    const laptop: DisplayRect = { x: 0, y: 0, width: 1366, height: 720 }
    expect(
      resolveWindowState(
        { width: 2200, height: 1200, x: 2050, y: 100, maximized: false },
        [laptop],
        laptop,
      ),
    ).toEqual({
      width: 1366,
      height: 720,
      maximized: false,
    })

    // Visible on laptop -> keeps position and clamps size to laptop work area
    expect(
      resolveWindowState(
        { width: 1920, height: 1080, x: 40, y: 20, maximized: false },
        [laptop],
        laptop,
      ),
    ).toEqual({
      width: 1366,
      height: 720,
      x: 40,
      y: 20,
      maximized: false,
    })

    // Huge window positioned far left so clamping width moves its right edge off-screen -> centers
    expect(
      resolveWindowState(
        { width: 2000, height: 700, x: -1500, y: 20, maximized: false },
        [laptop],
        laptop,
      ),
    ).toEqual({
      width: 1366,
      height: 700,
      maximized: false,
    })

    // Display smaller than minWidth/minHeight still enforces minimum window size
    const tiny: DisplayRect = { x: 0, y: 0, width: 800, height: 500 }
    expect(resolveWindowState(defaultWindowState(), [tiny], tiny)).toEqual({
      width: MIN_WINDOW_WIDTH,
      height: MIN_WINDOW_HEIGHT,
      maximized: false,
    })
  })

  it('handles an empty displays list cleanly', () => {
    expect(
      resolveWindowState({ width: 1100, height: 700, x: 100, y: 100, maximized: true }, []),
    ).toEqual({
      width: 1100,
      height: 700,
      maximized: true,
    })
  })
})

describe('WindowStateTracker', () => {
  it('preserves normal bounds across maximize, minimize, and restore transitions', () => {
    const tracker = new WindowStateTracker({
      width: 1100,
      height: 700,
      x: 120,
      y: 80,
      maximized: false,
    })

    // Normal resize/move updates normal bounds
    tracker.recordNormalBounds({
      bounds: { x: 150, y: 100, width: 1200, height: 760 },
      maximized: false,
      minimized: false,
      fullScreen: false,
    })
    expect(tracker.state()).toEqual({
      width: 1200,
      height: 760,
      x: 150,
      y: 100,
      maximized: false,
    })

    // Maximizing: subsequent resize/move with maximized=true must not overwrite normal bounds
    tracker.setMaximized(true)
    tracker.recordNormalBounds({
      bounds: { x: -8, y: -8, width: 1936, height: 1056 },
      maximized: true,
      minimized: false,
      fullScreen: false,
    })
    expect(tracker.state()).toEqual({
      width: 1200,
      height: 760,
      x: 150,
      y: 100,
      maximized: true,
    })

    // Minimizing while maximized (on Windows isMaximized() becomes false while minimized=true)
    tracker.recordNormalBounds({
      bounds: { x: 150, y: 100, width: 1200, height: 760 },
      maximized: false,
      minimized: true,
      fullScreen: false,
    })
    expect(tracker.state()).toEqual({
      width: 1200,
      height: 760,
      x: 150,
      y: 100,
      maximized: true,
    })

    // Fullscreen must also not overwrite normal bounds
    tracker.recordNormalBounds({
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      maximized: false,
      minimized: false,
      fullScreen: true,
    })
    expect(tracker.state().width).toBe(1200)

    // Unmaximizing and resizing records the new normal bounds
    tracker.setMaximized(false)
    tracker.recordNormalBounds({
      bounds: { x: 200, y: 140, width: 1050, height: 680 },
      maximized: false,
      minimized: false,
      fullScreen: false,
    })
    expect(tracker.state()).toEqual({
      width: 1050,
      height: 680,
      x: 200,
      y: 140,
      maximized: false,
    })
  })
})
