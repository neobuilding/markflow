import { create } from 'zustand'
import {
  findTabByDocumentId,
  moveTabInList,
  openTabInList,
  removeTabFromList,
  removeTabsFromList,
  replaceDocumentInList,
  updateTabInList,
  type OpenTabOptions,
  type Tab,
} from '../lib/tabList'
import { disposeHistory } from './tabHistory'
import type { EditorPosition } from './navigationHistory'
import { useUIStore } from './ui'

// ADR-0040 renderer-owned tab list + ADR-0041 single unpinned slot. `activeTabId` is the source
// of truth for the active document; `unpinnedTabId` is the single replaceable tab in this window.
// `activeDocumentId` / `activeDocumentTitle` / `editable` / `isNewUnsaved` / `dirty` in ui.ts are
// mirrors written by `activateTab` so existing readers need no change. A tab is unpinned iff its
// id equals `unpinnedTabId`; pinned state is never stored twice on the tab itself.
//
// `editorPositions` is the per-tab editing position (ADR-0042's character range). CodeMirror has
// ONE view for all tabs, so leaving a tab must remember where the caret was before the sync effect
// overwrites the view with the next document; activating it again feeds that range back through
// the existing `pendingMatch` restore path. `editorScrollPositions` is the companion viewport
// offset: restoring only the caret scrolls it into view but does NOT reproduce the previous
// viewport (measured: the visible first line drifted by 12 lines). Scroll is per-tab view state,
// never a navigation-history entry (ADR-0042 §2). Undo history stays shared (ADR-0040 §4).

export type { Tab } from '../lib/tabList'

export interface TabsState {
  tabs: Tab[]
  activeTabId: string | null
  unpinnedTabId: string | null
  editorPositions: Record<string, EditorPosition>
  editorScrollPositions: Record<string, number>

  openTab: (documentId: string, options?: OpenTabOptions) => string
  openTabWithId: (tabId: string, documentId: string, options?: OpenTabOptions) => string
  activateTab: (tabId: string) => void
  pinTab: (tabId: string) => void
  pinTabByDocumentId: (documentId: string) => void
  closeTab: (tabId: string) => void
  replaceDocument: (tabId: string, newDocumentId: string) => void
  moveTab: (tabId: string, toIndex: number) => void
  removeTabs: (tabIds: string[]) => void
  updateTab: (tabId: string, patch: Partial<Omit<Tab, 'id'>>) => void
  reset: () => void
}

/** Mirror the active tab's identity/editor state into the UI store. */
function mirrorActiveTab(tab: Tab | undefined): void {
  const ui = useUIStore.getState()
  if (!tab) {
    ui.setActiveDocumentId(null)
    ui.setActiveDocumentTitle(null)
    ui.setEditable(false)
    ui.setIsNewUnsaved(false)
    ui.setDirty(false)
    return
  }
  ui.setActiveDocumentId(tab.documentId)
  ui.setActiveDocumentTitle(tab.title)
  ui.setEditable(tab.editable)
  ui.setIsNewUnsaved(tab.isNewUnsaved)
  ui.setDirty(ui.isTabDirty(tab.documentId))
}

/**
 * Drop the view state of tabs that are gone: a closed tab, a replaced document, or an unpinned slot
 * that another document took over. The state is keyed by tab id, so keeping it would let a later
 * tab with the same id inherit another document's caret and viewport.
 */
function withoutTabState<T>(positions: Record<string, T>, tabIds: string[]): Record<string, T> {
  const next = { ...positions }
  for (const id of tabIds) delete next[id]
  return next
}

/**
 * Remove a replaced unpinned without a discard prompt. ADR-0041 pins dirty editors on the first
 * dirty transition; if an out-of-band path still left a dirty buffer, keeping it is safer than
 * losing the user's edits.
 */
function disposeReplacedUnpinned(tab: Tab): boolean {
  const ui = useUIStore.getState()
  if (ui.isTabDirty(tab.documentId)) return false
  ui.closeTabDocument(tab.documentId, tab.isNewUnsaved)
  disposeHistory(tab.id)
  return true
}

export const useTabsStore = create<TabsState>((set, get) => {
  /** Shared ADR-0041 open transition: explicit unpinned replaces the slot; everything else pins. */
  function openDocument(
    documentId: string,
    tabId: string | undefined,
    options: OpenTabOptions,
  ): string {
    const state = get()
    const existing = findTabByDocumentId(state.tabs, documentId)
    if (existing) {
      // openTabWithId is also the handoff/re-import path: an existing tab must pick up the new
      // document's title and flags, exactly as it did before ADR-0041.
      if (tabId !== undefined) set({ tabs: updateTabInList(state.tabs, existing.id, options) })
      if (options.unpinned === false && state.unpinnedTabId === existing.id) {
        set({ unpinnedTabId: null })
      }
      // Re-opening the current unpinned, or activating an already-pinned tab, never moves the slot.
      if (options.activate !== false) get().activateTab(existing.id)
      return existing.id
    }

    let tabs = state.tabs
    let unpinnedTabId = state.unpinnedTabId
    const removedTabIds: string[] = []
    if (options.unpinned === true && state.unpinnedTabId) {
      const previous = tabs.find((tab) => tab.id === state.unpinnedTabId)
      if (previous) {
        if (disposeReplacedUnpinned(previous)) {
          tabs = removeTabFromList(tabs, previous.id).tabs
          // The replaced unpinned is gone: its view state must go with it, otherwise a later tab
          // that reuses the id would inherit a caret and a viewport from another document.
          removedTabIds.push(previous.id)
        } else {
          // Exception path: an unexpectedly dirty unpinned becomes pinned and survives.
          unpinnedTabId = null
        }
      }
    }
    const opened = openTabInList(tabs, documentId, { ...options, tabId: tabId ?? options.tabId })
    tabs = opened.tabs
    if (options.unpinned === true) unpinnedTabId = opened.tabId
    set({
      tabs,
      unpinnedTabId,
      editorPositions: withoutTabState(get().editorPositions, removedTabIds),
      editorScrollPositions: withoutTabState(get().editorScrollPositions, removedTabIds),
    })
    if (options.unpinned === true && useUIStore.getState().isTabDirty(documentId)) {
      // Restored drafts are permanent: a tab that is already dirty must not be replaceable.
      set({ unpinnedTabId: null })
    }
    if (options.activate !== false) get().activateTab(opened.tabId)
    return opened.tabId
  }

  return {
    tabs: [],
    activeTabId: null,
    unpinnedTabId: null,
    editorPositions: {},
    editorScrollPositions: {},

    openTab: (documentId, options = {}) => openDocument(documentId, undefined, options),

    openTabWithId: (tabId, documentId, options = {}) => openDocument(documentId, tabId, options),

    activateTab: (tabId) => {
      const { tabs, activeTabId, editorPositions, editorScrollPositions } = get()
      const tab = tabs.find((item) => item.id === tabId)
      if (!tab) return
      // Re-activating the ALREADY active tab must not restore a remembered position: doing so
      // would drag the caret back to where the user was when they LAST left the tab, which
      // reads as a random jump after they kept editing. It also keeps an explicit jump that is
      // still pending for this document (a search hit in the open file). Everything else still
      // re-mirrors, so a stale title/editable/dirty flag is refreshed.
      if (activeTabId === tabId) {
        mirrorActiveTab(tab)
        return
      }
      const ui = useUIStore.getState()
      const positions = { ...editorPositions }
      const scrolls = { ...editorScrollPositions }
      // Capture BEFORE the new document is rendered: the editor's sync effect rewrites the
      // shared view's selection and scroll position as soon as the target document arrives.
      if (activeTabId) {
        if (ui.editorSelection) positions[activeTabId] = { ...ui.editorSelection }
        // The scroll event mirror can be one gesture behind; ask the live view for the truth.
        const outgoingTop = ui.editorScrollTopReader?.() ?? ui.editorScrollTop
        if (outgoingTop !== null) scrolls[activeTabId] = outgoingTop
      }
      set({ activeTabId: tabId, editorPositions: positions, editorScrollPositions: scrolls })
      mirrorActiveTab(tab)
      // A pending jump belongs to ONE document (ADR-0042). Activating another document drops it:
      // otherwise a stale offset (e.g. from a closed tab) could later move this tab's caret, or
      // block the remembered position below. An explicit jump for THIS document still wins.
      const pending = ui.pendingMatch?.id === tab.documentId ? ui.pendingMatch : null
      if (pending !== ui.pendingMatch) ui.setPendingMatch(null)
      const pendingScroll = ui.pendingScrollTop?.id === tab.documentId ? ui.pendingScrollTop : null
      if (pendingScroll !== ui.pendingScrollTop) ui.setPendingScrollTop(null)
      const remembered = positions[tabId]
      if (remembered && !pending) {
        ui.setPendingMatch({ id: tab.documentId, ...remembered })
      }
      const rememberedScroll = scrolls[tabId]
      // An explicit jump owns the viewport as well: its scrollIntoView has to bring the hit into
      // view, so the offset the user left in that tab must not be restored on top of it.
      if (typeof rememberedScroll === 'number' && !pending && !pendingScroll) {
        ui.setPendingScrollTop({ id: tab.documentId, top: rememberedScroll })
      }
    },

    pinTab: (tabId) => {
      if (get().unpinnedTabId === tabId) set({ unpinnedTabId: null })
    },

    pinTabByDocumentId: (documentId) => {
      const state = get()
      if (!state.unpinnedTabId) return
      const tab = state.tabs.find((item) => item.id === state.unpinnedTabId)
      if (tab?.documentId === documentId) set({ unpinnedTabId: null })
    },

    closeTab: (tabId) => {
      const { tabs, activeTabId, unpinnedTabId, editorPositions, editorScrollPositions } = get()
      const { tabs: next, removedIndex, nextActiveId } = removeTabFromList(tabs, tabId)
      if (removedIndex < 0) return
      set({
        tabs: next,
        // The active id is cleared first: activateTab() captures the OUTGOING tab's view state,
        // and the closed tab must not contribute a stale position to the neighbour.
        activeTabId: activeTabId === tabId ? null : activeTabId,
        unpinnedTabId: unpinnedTabId === tabId ? null : unpinnedTabId,
        editorPositions: withoutTabState(editorPositions, [tabId]),
        editorScrollPositions: withoutTabState(editorScrollPositions, [tabId]),
      })
      if (activeTabId === tabId) {
        // Closing the active tab switches documents too, so the neighbour's remembered caret and
        // viewport come back instead of resetting to the top of the document.
        if (nextActiveId) get().activateTab(nextActiveId)
        else mirrorActiveTab(undefined)
      }
    },

    replaceDocument: (tabId, newDocumentId) => {
      const { tabs: previousTabs, editorPositions, editorScrollPositions } = get()
      const tabs = replaceDocumentInList(previousTabs, tabId, newDocumentId)
      // An unpinned slot that changes document must not inherit the previous document's view state.
      set({
        tabs,
        editorPositions: withoutTabState(editorPositions, [tabId]),
        editorScrollPositions: withoutTabState(editorScrollPositions, [tabId]),
      })
      if (get().activeTabId === tabId) {
        const ui = useUIStore.getState()
        ui.setActiveDocumentId(newDocumentId)
        ui.setDirty(ui.isTabDirty(newDocumentId))
      }
    },

    moveTab: (tabId, toIndex) => {
      // ADR-0041: moving a tab is an explicit commitment to keep it.
      const { unpinnedTabId } = get()
      set({
        tabs: moveTabInList(get().tabs, tabId, toIndex),
        unpinnedTabId: unpinnedTabId === tabId ? null : unpinnedTabId,
      })
    },

    removeTabs: (tabIds) => {
      const { tabs, activeTabId, unpinnedTabId, editorPositions, editorScrollPositions } = get()
      const next = removeTabsFromList(tabs, tabIds)
      set({
        tabs: next,
        activeTabId: activeTabId && tabIds.includes(activeTabId) ? null : activeTabId,
        unpinnedTabId: unpinnedTabId && tabIds.includes(unpinnedTabId) ? null : unpinnedTabId,
        editorPositions: withoutTabState(editorPositions, tabIds),
        editorScrollPositions: withoutTabState(editorScrollPositions, tabIds),
      })
      if (activeTabId && tabIds.includes(activeTabId)) mirrorActiveTab(undefined)
    },

    updateTab: (tabId, patch) => {
      set((s) => ({ tabs: updateTabInList(s.tabs, tabId, patch) }))
      if (get().activeTabId === tabId) {
        const tab = get().tabs.find((t) => t.id === tabId)
        /* v8 ignore next -- unreachable by unit tests: set() above guarantees the active id is in tabs; retained for IPC safety and covered by tab-bar interaction tests */
        if (tab) mirrorActiveTab(tab)
      }
    },

    reset: () => {
      set({
        tabs: [],
        activeTabId: null,
        unpinnedTabId: null,
        editorPositions: {},
        editorScrollPositions: {},
      })
      mirrorActiveTab(undefined)
    },
  }
})

// e2e/dev hook: expose the tab store alongside __uiStore / __navHistory.
/* v8 ignore next 3 */
if (import.meta.env.DEV) {
  ;(window as unknown as { __tabs?: typeof useTabsStore }).__tabs = useTabsStore
}
