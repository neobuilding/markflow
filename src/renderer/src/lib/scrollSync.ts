// Scroll-sync controller: keeps the source pane and preview pane scroll positions
// aligned in the split view.
//
// Bidirectional ratio mapping: both sides use `ratio = src.scrollTop /
// (src.scrollHeight - src.clientHeight)` projected onto the other side's absolute
// scrollTop. Ratio mapping is inherently continuous and jump-free, and is immune to
// height jumps from uneven block density / async mermaid rendering / content-visibility
// (the preview bakes each diagram lazily as it scrolls into view, so async growth is confined
// to the visible area rather than the whole document).
// This is the industry-standard approach (used by VS Code / Typora / Obsidian).
//
// Two kinds of scroll are NOT user intent and must never be propagated:
//  1. Echo — our own programmatic write to a pane. Guarded by `syncedPane` + armClear's timer.
//  2. Clamp — replacing a pane's CONTENT (document switch / preview patch) makes the browser
//     clamp its scrollTop to the new content height. A clamp fires a real `scroll` event, so
//     without `markContentChanged` the bidirectional mapping reads it as "the user scrolled to
//     the top" and drags the OTHER pane to the top — which used to destroy the freshly restored
//     per-tab viewport (ADR-0042 §2). Content-changed panes are `stale`: their events are
//     ignored until the controller has re-aligned them from the editor.
//
// The EDITOR owns the viewport on a document switch: per-tab view state restores the editor's
// scrollTop, and `realign()` projects it onto the preview once the new content has been laid out
// (a destination whose scrollHeight is still 0 would silently swallow the write).

export type PaneId = 'editor' | 'preview'

/**
 * How long a pane stays "stale" after its content was replaced. A replacement produces clamps
 * over more than one frame (the pane is emptied, then refilled: the preview sets an empty HTML
 * first and the parsed document lands after the worker round trip), so a single-frame guard would
 * miss the second clamp. Bounded so a real user scroll right after a switch is captured again.
 */
const CONTENT_CHANGE_WINDOW_MS = 400

class ScrollSyncController {
  private elements: Partial<Record<PaneId, HTMLElement>> = {}
  private handlers: Partial<Record<PaneId, () => void>> = {}
  private syncedPane: PaneId | null = null
  private clearTimer: ReturnType<typeof setTimeout> | null = null
  private rafId: number | null = null
  /** Panes whose content was just replaced: their scroll events are clamp artifacts. */
  private staleUntil: Partial<Record<PaneId, number>> = {}
  private realignRafId: number | null = null
  /**
   * The offset we wrote to a pane, until its own echo arrives. Matching the VALUE (not a timer)
   * makes the echo guard immune to a slow frame: without it an echo that lands after the 80ms lock
   * is read as a user scroll and bounces the ratio back onto the other pane (measured: a restored
   * 2665 came back as 2713, i.e. the round trip through the preview, which reads as "the viewport
   * drifts by a few dozen pixels on every switch").
   */
  private echoExpected: Partial<Record<PaneId, number>> = {}
  /** Preview geometry the last projection was computed against (the realign convergence check). */
  private lastProjectedGeometry = -1

  register(id: PaneId, el: HTMLElement): void {
    if (this.elements[id]) this.unregister(id)
    const handler = () => this.handleScroll(id)
    this.handlers[id] = handler
    this.elements[id] = el
    el.addEventListener('scroll', handler, { passive: true })
  }

  unregister(id: PaneId): void {
    const el = this.elements[id]
    const handler = this.handlers[id]
    if (el && handler) el.removeEventListener('scroll', handler)
    delete this.elements[id]
    delete this.handlers[id]
    delete this.staleUntil[id]
    delete this.echoExpected[id]
    if (this.syncedPane === id) this.clearLock()
    if (this.realignRafId !== null) {
      cancelAnimationFrame(this.realignRafId)
      this.realignRafId = null
    }
  }

  /**
   * The pane's CONTENT was replaced (document switch, preview patch). Call this BEFORE the new
   * content is laid out: the clamp that follows is layout, not user intent. The pane then gets
   * re-aligned from the editor as soon as its content can hold the offset.
   */
  markContentChanged(id: PaneId): void {
    this.staleUntil[id] = performance.now() + CONTENT_CHANGE_WINDOW_MS
    this.scheduleRealign()
  }

  /**
   * Project the editor's viewport onto the preview. The caller states that the editor's offset is
   * authoritative (a per-tab viewport restore), so it is applied even while the editor is inside
   * its content-change window — that window exists to suppress layout clamps, not truth.
   */
  realign(): void {
    this.sync('editor', 'preview', true)
  }

  private isStale(id: PaneId): boolean {
    const until = this.staleUntil[id]
    if (until === undefined) return false
    if (performance.now() < until) return true
    delete this.staleUntil[id]
    return false
  }

  private clearLock(): void {
    this.syncedPane = null
    if (this.clearTimer) {
      clearTimeout(this.clearTimer)
      this.clearTimer = null
    }
  }

  private scheduleSync(fn: () => void): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId)
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null
      fn()
    })
  }

  private sync(srcId: PaneId, destId: PaneId, authoritative = false): void {
    const src = this.elements[srcId]
    const dest = this.elements[destId]
    if (!src || !dest) return
    // A pane whose content was replaced cannot be a source until it is settled again: its
    // scrollTop is a clamp artifact, not a position the user chose. An authoritative call has
    // already established that the offset is the real one.
    if (!authoritative && this.isStale(srcId)) return

    // Edge alignment: when the source hits top/bottom, snap the target to top/bottom.
    if (src.scrollTop <= 0) {
      this.applyTo(destId, 0)
      return
    }
    if (src.scrollTop + src.clientHeight >= src.scrollHeight - 1) {
      this.applyTo(destId, dest.scrollHeight - dest.clientHeight)
      return
    }

    const srcMax = Math.max(1, src.scrollHeight - src.clientHeight)
    const ratio = src.scrollTop / srcMax
    const dstMax = Math.max(1, dest.scrollHeight - dest.clientHeight)
    this.applyTo(destId, ratio * dstMax)
  }

  private applyTo(id: PaneId, top: number): void {
    const el = this.elements[id]
    if (!el) return
    this.syncedPane = id
    el.scrollTop = top
    // Remember what the engine ACTUALLY accepted (it clamps to the current max), so the echo can
    // be recognised by value even if it is delivered several frames later.
    this.echoExpected[id] = el.scrollTop
    this.armClear()
  }

  private handleScroll(id: PaneId): void {
    const el = this.elements[id]
    if (!el) return
    // Echo guard (value based): the scroll event our own write produced. Checked before the timer
    // lock because a delayed echo would otherwise be mistaken for a user scroll and bounce the
    // ratio back onto the other pane.
    const expected = this.echoExpected[id]
    if (expected !== undefined) {
      delete this.echoExpected[id]
      if (Math.abs(el.scrollTop - expected) <= 1) return
    }
    // Echo guard (timer based): ignore this pane's own scroll event triggered by programmatic
    // scrolling; the lock is released by armClear's timer to avoid reverse-sync
    // jitter from repeated echo events.
    if (this.syncedPane === id) return
    // Clamp guard: a scroll event caused by replaced content is layout, not intent. Enforced in
    // `sync` (the single place that decides who may be a source) so every path is covered.
    // If the other pane was locked (the target of the previous auto-sync), treat this
    // pane's scroll as user takeover: clear the old lock and continue syncing, removing
    // the 80ms dead zone.
    if (this.syncedPane !== null) this.clearLock()

    const destId: PaneId = id === 'editor' ? 'preview' : 'editor'
    this.scheduleSync(() => this.sync(id, destId))
  }

  private armClear(): void {
    if (this.clearTimer) clearTimeout(this.clearTimer)
    this.clearTimer = setTimeout(() => this.clearLock(), 80)
  }

  /**
   * Re-align after a content change, then keep the projection honest while the pane is still
   * being laid out. A projection computed against a half-rendered preview is WRONG, not just
   * clamped: measured on a tab switch, the write landed on a pane whose max was 165px instead of
   * 637px, producing a preview offset of 35px that then stayed there for the rest of the session
   * (the synchronous patch had already happened, so nothing else would re-align it).
   *
   * So: project now, then re-project on the next frames while the pane's geometry keeps changing.
   * Minimum of 3 ticks covers the layout pass that follows a patch; capped at 30 frames (≈0.5s) so
   * a slow lazy render cannot fight the user's own scrolling indefinitely.
   */
  private scheduleRealign(attempt = 0): void {
    if (this.realignRafId !== null) cancelAnimationFrame(this.realignRafId)
    this.realignRafId = requestAnimationFrame(() => {
      this.realignRafId = null
      const src = this.elements.editor
      const dest = this.elements.preview
      // No preview pane (edit / preview-only mode): nothing to align.
      if (!src || !dest) return
      const geometry = dest.scrollHeight - dest.clientHeight
      this.sync('editor', 'preview', true)
      const settled = geometry === this.lastProjectedGeometry && attempt >= 2
      this.lastProjectedGeometry = geometry
      if (!settled && attempt < 30) this.scheduleRealign(attempt + 1)
    })
  }
}

export const scrollSync = new ScrollSyncController()
