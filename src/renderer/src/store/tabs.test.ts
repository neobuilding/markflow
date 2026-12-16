import { beforeEach, describe, expect, it } from 'vitest'
import { __resetTabIdsForTests } from '../lib/tabList'
import { useTabsStore } from './tabs'
import { useUIStore } from './ui'

describe('tabs store (ADR-0040)', () => {
  beforeEach(() => {
    __resetTabIdsForTests()
    useTabsStore.getState().reset()
    useUIStore.setState({
      activeDocumentId: null,
      activeDocumentTitle: null,
      editable: false,
      isNewUnsaved: false,
      dirty: false,
      editorSelection: null,
      pendingMatch: null,
      editorScrollTop: null,
      editorScrollTopReader: null,
      pendingScrollTop: null,
      unsavedBuffers: {},
    })
  })

  it('opens a tab and mirrors the active document into the UI store', () => {
    const id = useTabsStore.getState().openTab('doc-1', { title: 'one.md', editable: true })
    expect(useTabsStore.getState().tabs).toEqual([
      {
        id,
        documentId: 'doc-1',
        title: 'one.md',
        editable: true,
        isNewUnsaved: false,
        external: false,
      },
    ])
    expect(useTabsStore.getState().activeTabId).toBe(id)
    expect(useUIStore.getState().activeDocumentId).toBe('doc-1')
    expect(useUIStore.getState().activeDocumentTitle).toBe('one.md')
    expect(useUIStore.getState().editable).toBe(true)
    expect(useUIStore.getState().dirty).toBe(false)
  })

  it('reuses an existing tab for the same document and can open without activating', () => {
    const first = useTabsStore.getState().openTab('doc-1')
    const again = useTabsStore.getState().openTab('doc-1')
    expect(again).toBe(first)
    expect(useTabsStore.getState().tabs).toHaveLength(1)
    const second = useTabsStore.getState().openTab('doc-2', {
      activate: false,
      tabId: 'handoff-tab',
    })
    expect(second).toBe('handoff-tab')
    expect(useTabsStore.getState().activeTabId).toBe(first)
  })

  it('openTabWithId reuses by document and patches an existing tab', () => {
    const first = useTabsStore.getState().openTabWithId('fixed', 'doc-1', { title: 'A.md' })
    expect(first).toBe('fixed')
    expect(useTabsStore.getState().openTabWithId('other', 'doc-1', { title: 'renamed.md' })).toBe(
      'fixed',
    )
    expect(useTabsStore.getState().tabs[0].title).toBe('renamed.md')
  })

  it('activateTab ignores unknown ids and restores dirty from the buffer registry', () => {
    useTabsStore.getState().openTab('doc-1', { title: 'A.md', tabId: 'a' })
    useTabsStore.getState().openTab('doc-2', { title: 'B.md', tabId: 'b' })
    useUIStore.getState().reportUnsavedBuffer('doc-2', 'draft', 'B*.md')
    useTabsStore.getState().activateTab('b')
    expect(useUIStore.getState().dirty).toBe(true)
    expect(useUIStore.getState().activeDocumentTitle).toBe('B.md')
    useTabsStore.getState().activateTab('missing')
    expect(useTabsStore.getState().activeTabId).toBe('b')
  })

  it('activateTab mirrors dirty from an existing buffer into a tab created later', () => {
    useUIStore.getState().reportUnsavedBuffer('doc-1', 'draft', 'A*.md')
    const id = useTabsStore.getState().openTab('doc-1')
    expect(useUIStore.getState().dirty).toBe(true)
    expect(id).toBeTruthy()
  })

  it('closeTab activates the right neighbour, then the left, then clears mirrors', () => {
    const a = useTabsStore.getState().openTabWithId('a', 'doc-a')
    useTabsStore.getState().openTabWithId('b', 'doc-b')
    useTabsStore.getState().openTabWithId('c', 'doc-c')
    useTabsStore.getState().activateTab(a)
    useTabsStore.getState().closeTab('a')
    expect(useTabsStore.getState().activeTabId).toBe('b')
    expect(useUIStore.getState().activeDocumentId).toBe('doc-b')
    useTabsStore.getState().closeTab('c')
    expect(useTabsStore.getState().activeTabId).toBe('b')
    useTabsStore.getState().closeTab('b')
    expect(useTabsStore.getState().activeTabId).toBeNull()
    expect(useUIStore.getState().activeDocumentId).toBeNull()
    expect(useUIStore.getState().dirty).toBe(false)
    // Closing an unknown tab is a no-op.
    useTabsStore.getState().closeTab('b')
    expect(useTabsStore.getState().tabs).toEqual([])
  })

  it('openTabWithId can open without activating', () => {
    const id = useTabsStore.getState().openTabWithId('fixed', 'doc-a', { activate: false })
    expect(id).toBe('fixed')
    expect(useTabsStore.getState().activeTabId).toBeNull()
  })

  it('closeTab of a background tab keeps the active tab unchanged', () => {
    useTabsStore.getState().openTabWithId('a', 'doc-a')
    useTabsStore.getState().openTabWithId('b', 'doc-b')
    useTabsStore.getState().activateTab('b')
    useTabsStore.getState().closeTab('a')
    expect(useTabsStore.getState().activeTabId).toBe('b')
    expect(useUIStore.getState().activeDocumentId).toBe('doc-b')
  })

  it('replaceDocument keeps the tab id and refreshes the active mirror', () => {
    useTabsStore.getState().openTabWithId('a', 'doc-a')
    useTabsStore.getState().replaceDocument('a', 'doc-new')
    expect(useTabsStore.getState().tabs[0].documentId).toBe('doc-new')
    expect(useUIStore.getState().activeDocumentId).toBe('doc-new')
    useTabsStore.getState().replaceDocument('missing', 'doc-x')
    expect(useUIStore.getState().activeDocumentId).toBe('doc-new')
  })

  it('moveTab reorders and removeTabs clears the active tab when included', () => {
    useTabsStore.getState().openTabWithId('a', 'doc-a')
    useTabsStore.getState().openTabWithId('b', 'doc-b')
    useTabsStore.getState().activateTab('a')
    useTabsStore.getState().moveTab('b', 0)
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['b', 'a'])
    useTabsStore.getState().removeTabs(['a'])
    expect(useTabsStore.getState().activeTabId).toBeNull()
    expect(useUIStore.getState().activeDocumentId).toBeNull()
  })

  it('removeTabs without the active tab preserves activation', () => {
    useTabsStore.getState().openTabWithId('a', 'doc-a')
    useTabsStore.getState().openTabWithId('b', 'doc-b')
    useTabsStore.getState().activateTab('b')
    useTabsStore.getState().removeTabs([])
    useTabsStore.getState().removeTabs(['a'])
    expect(useTabsStore.getState().activeTabId).toBe('b')
  })

  it('updateTab patches a tab and refreshes the active mirror', () => {
    const id = useTabsStore.getState().openTab('doc-1')
    useTabsStore.getState().updateTab(id, { title: 'renamed.md', editable: true })
    expect(useUIStore.getState().activeDocumentTitle).toBe('renamed.md')
    expect(useUIStore.getState().editable).toBe(true)
    useTabsStore.getState().updateTab('missing', { title: 'X' })
    expect(useUIStore.getState().activeDocumentTitle).toBe('renamed.md')
  })

  describe('per-tab edit mode', () => {
    it('keeps a tab editable across a switch away and back', async () => {
      const store = useTabsStore.getState()
      store.openTabWithId('a', 'doc-a', { title: 'A.md' })
      store.openTabWithId('b', 'doc-b', { title: 'B.md', activate: false })

      await useUIStore.getState().toggleEditable()
      expect(useUIStore.getState().editable, 'A entered edit mode').toBe(true)

      store.activateTab('b')
      expect(useUIStore.getState().editable, 'a fresh tab stays read-only').toBe(false)

      store.activateTab('a')
      expect(
        useUIStore.getState().editable,
        'reactivating A restores its edit mode instead of silently resetting to read-only',
      ).toBe(true)
    })

    it('records the toggle on the active tab in both directions', async () => {
      const store = useTabsStore.getState()
      const tabId = store.openTabWithId('a', 'doc-a', { title: 'A.md' })

      await useUIStore.getState().toggleEditable()
      expect(useTabsStore.getState().tabs.find((t) => t.id === tabId)?.editable).toBe(true)

      await useUIStore.getState().toggleEditable()
      expect(useTabsStore.getState().tabs.find((t) => t.id === tabId)?.editable).toBe(false)
    })
  })

  describe('per-tab editing position', () => {
    it('remembers the caret on leaving a tab and restores it when that tab opens again', () => {
      const store = useTabsStore.getState()
      store.openTabWithId('a', 'doc-a', { activate: false })
      store.openTabWithId('b', 'doc-b', { activate: false })

      store.activateTab('a')
      expect(useTabsStore.getState().editorPositions).toEqual({})
      expect(useUIStore.getState().pendingMatch).toBeNull()

      useUIStore.setState({ editorSelection: { start: 9, end: 9 } })
      store.activateTab('a')
      // Re-activating the already-active tab must not consume the caret it just mirrored.
      expect(useUIStore.getState().pendingMatch).toBeNull()

      store.activateTab('b')
      expect(useTabsStore.getState().editorPositions).toEqual({ a: { start: 9, end: 9 } })
      expect(useUIStore.getState().pendingMatch).toBeNull()

      useUIStore.setState({ editorSelection: { start: 3, end: 4 } })
      store.activateTab('a')
      expect(useTabsStore.getState().editorPositions).toEqual({
        a: { start: 9, end: 9 },
        b: { start: 3, end: 4 },
      })
      expect(useUIStore.getState().pendingMatch).toEqual({ id: 'doc-a', start: 9, end: 9 })
    })

    it('remembers the viewport per tab and restores it on activation', () => {
      const store = useTabsStore.getState()
      store.openTabWithId('a', 'doc-a', { activate: false })
      store.openTabWithId('b', 'doc-b', { activate: false })
      store.activateTab('a')
      // The live reader wins over the async scroll mirror, which can be one gesture behind.
      useUIStore.setState({ editorScrollTop: 100, editorScrollTopReader: () => 3659 })

      store.activateTab('b')
      expect(useTabsStore.getState().editorScrollPositions).toEqual({ a: 3659 })
      expect(useUIStore.getState().pendingScrollTop).toBeNull()

      useUIStore.setState({ editorScrollTop: 0, editorScrollTopReader: null })
      store.activateTab('a')
      expect(useUIStore.getState().pendingScrollTop).toEqual({ id: 'doc-a', top: 3659 })
    })

    it('does not overwrite an explicit jump waiting for the target document', () => {
      const store = useTabsStore.getState()
      store.openTabWithId('a', 'doc-a', { activate: false })
      store.openTabWithId('b', 'doc-b', { activate: false })
      store.activateTab('b')
      useUIStore.setState({
        editorSelection: null,
        pendingMatch: { id: 'doc-a', start: 12, end: 12 },
        pendingScrollTop: { id: 'doc-a', top: 88 },
      })
      useTabsStore.setState({
        editorPositions: { a: { start: 2, end: 2 } },
        editorScrollPositions: { a: 44 },
      })

      store.activateTab('a')
      expect(useUIStore.getState().pendingMatch).toEqual({ id: 'doc-a', start: 12, end: 12 })
      expect(useUIStore.getState().pendingScrollTop).toEqual({ id: 'doc-a', top: 88 })
    })

    it('drops a pending jump owned by another document when activating a tab', () => {
      const store = useTabsStore.getState()
      store.openTabWithId('a', 'doc-a', { activate: false })
      store.openTabWithId('b', 'doc-b', { activate: false })
      store.activateTab('b')
      useUIStore.setState({
        editorSelection: null,
        pendingMatch: { id: 'doc-closed', start: 12, end: 12 },
        pendingScrollTop: { id: 'doc-closed', top: 999 },
      })
      useTabsStore.setState({
        editorPositions: { a: { start: 5, end: 5 } },
        editorScrollPositions: { a: 33 },
      })

      store.activateTab('a')
      expect(useUIStore.getState().pendingMatch).toEqual({ id: 'doc-a', start: 5, end: 5 })
      expect(useUIStore.getState().pendingScrollTop).toEqual({ id: 'doc-a', top: 33 })
    })

    it('drops remembered positions when tabs close, change document or reset', () => {
      const store = useTabsStore.getState()
      store.openTabWithId('a', 'doc-a')
      store.openTabWithId('b', 'doc-b', { activate: false })
      useTabsStore.setState({
        editorPositions: { a: { start: 1, end: 1 }, b: { start: 2, end: 2 } },
      })

      store.closeTab('a')
      expect(useTabsStore.getState().editorPositions).toEqual({ b: { start: 2, end: 2 } })
      store.replaceDocument('b', 'doc-new')
      expect(useTabsStore.getState().editorPositions).toEqual({})

      store.openTabWithId('a', 'doc-a', { activate: false })
      useTabsStore.setState({
        editorPositions: { a: { start: 1, end: 1 }, b: { start: 2, end: 2 } },
      })
      store.removeTabs(['a'])
      expect(useTabsStore.getState().editorPositions).toEqual({ b: { start: 2, end: 2 } })
      store.reset()
      expect(useTabsStore.getState().editorPositions).toEqual({})
    })

    it('does not restore a remembered position when the active tab is re-activated', () => {
      const store = useTabsStore.getState()
      store.openTabWithId('a', 'doc-a', { activate: false })
      store.openTabWithId('b', 'doc-b', { activate: false })
      store.activateTab('a')
      useUIStore.setState({ editorSelection: { start: 20, end: 20 } })
      store.activateTab('b')
      store.activateTab('a')
      expect(useUIStore.getState().pendingMatch).toEqual({ id: 'doc-a', start: 20, end: 20 })

      // The user keeps editing in A; clicking A again must not yank the caret back to 20.
      // The editor consumed the pending match in the meantime, so nothing may be restored now.
      useUIStore.setState({ pendingMatch: null, editorSelection: { start: 7, end: 7 } })
      store.activateTab('a')
      expect(useUIStore.getState().pendingMatch).toBeNull()
    })

    it('leaves the viewport to an explicit jump instead of the remembered offset', () => {
      const store = useTabsStore.getState()
      store.openTabWithId('a', 'doc-a', { activate: false })
      store.openTabWithId('b', 'doc-b', { activate: false })
      store.activateTab('a')
      useUIStore.setState({ editorScrollTop: 500, editorScrollTopReader: () => 500 })
      store.activateTab('b')
      expect(useTabsStore.getState().editorScrollPositions).toEqual({ a: 500 })

      // A search hit owns the caret AND the viewport: its scrollIntoView must show the hit, so
      // the offset the user left in that tab must not be restored on top of it (ADR-0042 §2).
      useUIStore.setState({ pendingMatch: { id: 'doc-a', start: 3, end: 3 } })
      store.activateTab('a')
      expect(useUIStore.getState().pendingMatch).toEqual({ id: 'doc-a', start: 3, end: 3 })
      expect(useUIStore.getState().pendingScrollTop).toBeNull()
    })

    it('restores the neighbour position when the active tab is closed', () => {
      const store = useTabsStore.getState()
      store.openTabWithId('a', 'doc-a', { activate: false })
      store.openTabWithId('b', 'doc-b', { activate: false })
      store.activateTab('a')
      useUIStore.setState({ editorSelection: { start: 9, end: 9 } })
      store.activateTab('b')
      useUIStore.setState({ editorSelection: { start: 4, end: 4 } })
      store.activateTab('a')
      expect(useUIStore.getState().pendingMatch).toEqual({ id: 'doc-a', start: 9, end: 9 })

      store.closeTab('a')
      expect(useUIStore.getState().activeDocumentId).toBe('doc-b')
      expect(useUIStore.getState().pendingMatch).toEqual({ id: 'doc-b', start: 4, end: 4 })
    })

    it('drops the view state of a replaced unpinned tab', () => {
      const store = useTabsStore.getState()
      const unpinnedId = store.openTab('doc-a', { unpinned: true })
      useTabsStore.setState({
        editorPositions: { [unpinnedId]: { start: 6, end: 6 } },
        editorScrollPositions: { [unpinnedId]: 120 },
      })

      store.openTab('doc-b', { unpinned: true })
      expect(useTabsStore.getState().editorPositions).toEqual({})
      expect(useTabsStore.getState().editorScrollPositions).toEqual({})
    })
  })

  describe('ADR-0041 unpinned slot', () => {
    it('replaces a clean unpinned and disposes its draft and history', async () => {
      const { createHistory, getHistory, __resetTabHistoriesForTests } =
        await import('./tabHistory')
      __resetTabHistoriesForTests()
      const store = useTabsStore.getState()
      const first = store.openTab('doc-a', { tabId: 'a', unpinned: true })
      createHistory('a').getState().push('/a.md')
      // Install then clear a buffer without the dirty pin trigger, simulating a save that left
      // the entry behind; replacement must still clean it up.
      useUIStore.setState({ unsavedBuffers: { 'doc-a': { content: '', title: '', revision: 1 } } })
      useUIStore.setState({ unsavedBuffers: {} })
      const second = store.openTab('doc-b', { tabId: 'b', unpinned: true })
      expect(useTabsStore.getState().unpinnedTabId).toBe(second)
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([second])
      // ADR-0042: no per-tab stack to dispose; both ids resolve to the same global stack.
      expect(getHistory(first)).toBe(getHistory(second))
    })

    it('pins an unexpectedly dirty unpinned instead of discarding it', () => {
      const store = useTabsStore.getState()
      store.openTab('doc-a', { tabId: 'a', unpinned: true })
      // Bypass reportUnsavedBuffer so the pin trigger is not exercised: this is the safety path.
      useUIStore.setState({ unsavedBuffers: { 'doc-a': { content: 'd', title: '', revision: 1 } } })
      const second = store.openTab('doc-b', { tabId: 'b', unpinned: true })
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(['a', second])
      expect(useTabsStore.getState().unpinnedTabId).toBe(second)
      expect(useUIStore.getState().unsavedBuffers['doc-a']?.content).toBe('d')
    })

    it('pins an unpinned tab on the first dirty report and ignores later reports', () => {
      const store = useTabsStore.getState()
      const id = store.openTab('doc-a', { tabId: 'a', unpinned: true })
      expect(useTabsStore.getState().unpinnedTabId).toBe(id)
      useUIStore.getState().reportUnsavedBuffer('doc-a', 'draft', 'A.md')
      expect(useTabsStore.getState().unpinnedTabId).toBeNull()
      useUIStore.getState().reportUnsavedBuffer('doc-a', 'draft 2', 'A.md')
      expect(useTabsStore.getState().unpinnedTabId).toBeNull()
    })

    it('activates existing tabs without moving the unpinned slot', () => {
      const store = useTabsStore.getState()
      const unpinned = store.openTab('doc-a', { tabId: 'a', unpinned: true })
      const pinned = store.openTab('doc-b', { tabId: 'b' })
      store.openTab('doc-a', { unpinned: true })
      expect(useTabsStore.getState().unpinnedTabId).toBe(unpinned)
      store.openTab('doc-b', { unpinned: true })
      expect(useTabsStore.getState().unpinnedTabId).toBe(unpinned)
      expect(useTabsStore.getState().activeTabId).toBe(pinned)
      store.openTab('doc-a', { unpinned: false })
      expect(useTabsStore.getState().unpinnedTabId).toBeNull()
    })

    it('pins the moved tab and clears the slot on close/remove/reset', () => {
      const store = useTabsStore.getState()
      const a = store.openTab('doc-a', { tabId: 'a', unpinned: true })
      const b = store.openTab('doc-b', { tabId: 'b' })
      store.moveTab(a, 1)
      expect(useTabsStore.getState().unpinnedTabId).toBeNull()
      useTabsStore.setState({ unpinnedTabId: b })
      store.closeTab(b)
      expect(useTabsStore.getState().unpinnedTabId).toBeNull()
      useTabsStore.setState({ unpinnedTabId: a })
      store.removeTabs([a])
      expect(useTabsStore.getState().unpinnedTabId).toBeNull()
      useTabsStore.setState({ unpinnedTabId: a })
      store.reset()
      expect(useTabsStore.getState().unpinnedTabId).toBeNull()
    })

    it('keeps a handoff tab pinned even when its tab id already exists', () => {
      const store = useTabsStore.getState()
      const id = store.openTab('doc-a', { tabId: 'a', unpinned: true })
      store.openTabWithId('a', 'doc-a', { title: 'A.md', unpinned: false })
      expect(useTabsStore.getState().unpinnedTabId).toBeNull()
      expect(useTabsStore.getState().tabs[0].title).toBe('A.md')
      expect(useTabsStore.getState().tabs[0].id).toBe(id)
    })

    it('pins the current unpinned on setDirty(true)', () => {
      const id = useTabsStore.getState().openTab('doc-a', { tabId: 'a', unpinned: true })
      useUIStore.setState({ activeDocumentId: 'doc-a' })
      useUIStore.getState().setDirty(true)
      expect(useTabsStore.getState().unpinnedTabId).not.toBe(id)
    })

    it('does not activate an existing tab when activate is false', () => {
      const store = useTabsStore.getState()
      const first = store.openTab('doc-a', { tabId: 'a' })
      const second = store.openTab('doc-b', { tabId: 'b' })
      expect(useTabsStore.getState().activeTabId).toBe(second)
      expect(store.openTab('doc-a', { activate: false })).toBe(first)
      expect(useTabsStore.getState().activeTabId).toBe(second)
    })

    it('tolerates a stale unpinned slot without discarding any tab', () => {
      const store = useTabsStore.getState()
      const pinned = store.openTab('doc-a', { tabId: 'a' })
      useTabsStore.setState({ unpinnedTabId: 'missing' })
      const unpinned = store.openTab('doc-b', { tabId: 'b', unpinned: true })
      expect(useTabsStore.getState().unpinnedTabId).toBe(unpinned)
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([pinned, unpinned])
    })

    it('never opens a tab with an existing dirty buffer as unpinned', () => {
      useUIStore.setState({
        unsavedBuffers: { 'doc-dirty': { content: 'draft', title: '', revision: 1 } },
      })
      const id = useTabsStore.getState().openTab('doc-dirty', { tabId: 'dirty', unpinned: true })
      expect(useTabsStore.getState().unpinnedTabId).toBeNull()
      expect(useTabsStore.getState().tabs[0].id).toBe(id)
    })

    it('pinTabByDocumentId ignores a different document', () => {
      const id = useTabsStore.getState().openTab('doc-a', { tabId: 'a', unpinned: true })
      useTabsStore.getState().pinTabByDocumentId('other')
      expect(useTabsStore.getState().unpinnedTabId).toBe(id)
    })
  })
})
