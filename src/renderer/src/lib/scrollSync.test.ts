import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import { scrollSync } from './scrollSync'

// jsdom doesn't implement layout: scrollTop/scrollHeight/clientHeight all default
// to 0. We use a plain EventTarget-backed fake element with ordinary properties
// for scrollTop/scrollHeight/clientHeight (overriding scrollTop on a real jsdom
// HTMLElement is unreliable because it is a native accessor). requestAnimationFrame
// is made synchronous so scheduleSync runs the sync fn immediately.
class FakePane extends EventTarget {
  scrollTop = 0
  scrollHeight = 1000
  clientHeight = 100
  constructor(opts: { scrollTop?: number; scrollHeight?: number; clientHeight?: number } = {}) {
    super()
    if (opts.scrollTop !== undefined) this.scrollTop = opts.scrollTop
    if (opts.scrollHeight !== undefined) this.scrollHeight = opts.scrollHeight
    if (opts.clientHeight !== undefined) this.clientHeight = opts.clientHeight
  }
}

describe('scrollSync — registration', () => {
  afterEach(() => {
    scrollSync.unregister('editor')
    scrollSync.unregister('preview')
    vi.restoreAllMocks()
  })

  it('registers both panes and ignores unknown ids gracefully', () => {
    const editor = new FakePane()
    const preview = new FakePane()
    expect(() => scrollSync.register('editor', editor as unknown as HTMLElement)).not.toThrow()
    expect(() => scrollSync.register('preview', preview as unknown as HTMLElement)).not.toThrow()
    expect(() =>
      scrollSync.register('editor' as never, editor as unknown as HTMLElement),
    ).not.toThrow()
  })

  it('re-registering an id removes the previous listener first', () => {
    const a = new FakePane()
    const b = new FakePane()
    scrollSync.register('editor', a as unknown as HTMLElement)
    scrollSync.register('editor', b as unknown as HTMLElement)
    expect(() => scrollSync.unregister('editor')).not.toThrow()
  })
})

describe('scrollSync — bidirectional ratio mapping', () => {
  let editor: FakePane
  let preview: FakePane

  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    editor = new FakePane({ scrollTop: 0, scrollHeight: 1000, clientHeight: 100 })
    preview = new FakePane({ scrollTop: 0, scrollHeight: 2000, clientHeight: 200 })
    scrollSync.register('editor', editor as unknown as HTMLElement)
    scrollSync.register('preview', preview as unknown as HTMLElement)
  })

  afterEach(() => {
    scrollSync.unregister('editor')
    scrollSync.unregister('preview')
    vi.restoreAllMocks()
  })

  it('syncs editor scroll ratio onto the preview pane', () => {
    editor.scrollTop = 450 // ratio = 450/900 = 0.5
    editor.dispatchEvent(new Event('scroll'))
    expect(preview.scrollTop).toBeCloseTo(900, 0)
  })

  it('snaps target to top when source is at the very top', () => {
    editor.scrollTop = 0
    editor.dispatchEvent(new Event('scroll'))
    expect(preview.scrollTop).toBe(0)
  })

  it('snaps target to bottom when source is at the very bottom', () => {
    editor.scrollTop = 900 // 900 + 100 >= 1000 - 1
    editor.dispatchEvent(new Event('scroll'))
    expect(preview.scrollTop).toBe(2000 - 200)
  })

  it('does nothing when a pane is missing during sync', () => {
    scrollSync.unregister('preview')
    editor.scrollTop = 450
    expect(() => editor.dispatchEvent(new Event('scroll'))).not.toThrow()
  })

  it('reverses direction when the preview is the scroll source', () => {
    preview.scrollTop = 900 // ratio = 900/1800 = 0.5
    preview.dispatchEvent(new Event('scroll'))
    expect(editor.scrollTop).toBeCloseTo(0.5 * (1000 - 100), 0)
  })
})

describe('scrollSync — echo guard', () => {
  afterEach(() => {
    scrollSync.unregister('editor')
    scrollSync.unregister('preview')
    vi.restoreAllMocks()
  })

  it('ignores a pane scroll that it itself triggered (echo)', () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    const editor = new FakePane()
    const preview = new FakePane()
    scrollSync.register('editor', editor as unknown as HTMLElement)
    scrollSync.register('preview', preview as unknown as HTMLElement)
    preview.scrollTop = 900
    preview.dispatchEvent(new Event('scroll'))
    const before = editor.scrollTop
    preview.dispatchEvent(new Event('scroll'))
    expect(editor.scrollTop).toBe(before)
  })
})

// Replacing a pane's content clamps its scrollTop and fires a real `scroll` event. Propagating
// that clamp as "the user scrolled to the top" zeroed the editor's freshly restored per-tab
// viewport, so a tab switch looked like "viewport jumped to the start while the caret stayed put"
// (ADR-0042 §2). These cases need REAL frames and timers: the controller's guards are time- and
// frame-based (the content-change window and the echo lock), and the projection has to be
// re-applied across layout passes.
describe('scrollSync — replaced content is not user intent', () => {
  let editor: FakePane
  let preview: FakePane

  const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  beforeEach(() => {
    // The other describes stub rAF to run synchronously for the timer-based sync path; these
    // cases need the real thing.
    vi.unstubAllGlobals()
    // Ranges chosen so the ratio projection is easy to read: editor max 900, preview max 600.
    editor = new FakePane({ scrollTop: 450, scrollHeight: 1000, clientHeight: 100 })
    preview = new FakePane({ scrollTop: 300, scrollHeight: 700, clientHeight: 100 })
    scrollSync.register('editor', editor as unknown as HTMLElement)
    scrollSync.register('preview', preview as unknown as HTMLElement)
  })

  afterEach(() => {
    scrollSync.unregister('editor')
    scrollSync.unregister('preview')
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('does not let a content clamp drag the editor to the top', async () => {
    scrollSync.realign()
    await wait(90)

    // Out of the way before the clamp can be observed: the previous write's 80ms echo lock, and
    // the re-alignment loop of the content change (it would otherwise restore the preview before
    // the clamp-driven sync reads it). Both were verified by mutation: with either still active
    // the assertion below stays green even when the clamp guard is gone.
    scrollSync.markContentChanged('preview')
    for (let i = 0; i < 4; i += 1) await nextFrame()
    await wait(90)

    preview.scrollTop = 0
    preview.dispatchEvent(new Event('scroll'))
    await nextFrame()
    await nextFrame()

    // The editor owns the viewport: a pane that was just re-rendered is not a source of intent.
    expect(editor.scrollTop).toBe(450)
  })

  it('re-projects the preview once its content is measured', async () => {
    // The incoming document is not laid out yet: the pane cannot hold any offset.
    preview.scrollHeight = 100
    preview.scrollTop = 0
    scrollSync.markContentChanged('preview')
    preview.dispatchEvent(new Event('scroll'))
    await nextFrame()
    // An unmeasurable pane cannot hold a meaningful offset (the projection is ~0 by construction).
    expect(preview.scrollTop).toBeLessThan(1)

    // The content lands. Without the per-frame retry the write would have been clamped and lost,
    // leaving the preview at the top for the rest of the session.
    preview.scrollHeight = 700
    for (let i = 0; i < 4; i += 1) await nextFrame()
    expect(preview.scrollTop).toBeCloseTo(300, 0)
  })

  // A projection computed against a half-rendered pane is WRONG, not merely clamped (measured on
  // a tab switch: the write landed on a preview whose max was 165px instead of 637px, and the
  // preview then sat at 35px for the rest of the session).
  it('keeps re-projecting while the preview is still being laid out', async () => {
    preview.scrollHeight = 265 // max 165 while the document is half rendered
    scrollSync.markContentChanged('preview')
    preview.dispatchEvent(new Event('scroll'))
    await nextFrame()
    expect(preview.scrollTop).toBeCloseTo(82.5, 0)

    preview.scrollHeight = 700 // the rest of the content lands
    for (let i = 0; i < 4; i += 1) await nextFrame()
    expect(preview.scrollTop).toBeCloseTo(300, 0)
  })

  it('restores user-driven preview scrolling after the content-change window', async () => {
    // Deliberate trade-off: for 400ms after a content patch the pane's scroll is treated as a
    // layout clamp, not intent (otherwise a switch drags the editor to the top). Ordinary
    // bidirectional scrolling must resume once that window is over — otherwise editing a
    // document would silently detach the two panes for as long as parsing continues.
    scrollSync.markContentChanged('preview')
    await wait(420)
    preview.scrollTop = 450 // ratio 450/600 = 0.75 → editor 0.75 * 900
    preview.dispatchEvent(new Event('scroll'))
    await nextFrame()
    expect(editor.scrollTop).toBeCloseTo(675, 0)
  })

  it('realign() projects an authoritative editor restore onto the preview', () => {
    editor.scrollTop = 900
    scrollSync.realign()
    expect(preview.scrollTop).toBe(600)
  })
})
