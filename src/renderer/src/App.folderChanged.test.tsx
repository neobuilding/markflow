// Integration test for App.tsx's `app:folder-changed` handler.
//
// Units under test: the useEffect in App.tsx that subscribes to
// `window.api.onFolderChanged`. It must (a) scope the resulting query
// invalidation to the active folder (events under an unrelated subtree are
// dropped) and (b) coalesce a burst of folder-changed broadcasts into a single
// invalidation. The handler composes three pieces changed during the chokidar
// lag fix: the workspaceRoot filter (isDirInFolder), the renderer-side 300ms
// coalesce, and the React Query invalidation none of which were exercised
// together by the per-unit tests (utils.test.tsx covers isDirInFolder alone).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import type { TabHandoff } from '../../../shared/tabTypes'
import App from './App'
import { useUIStore } from './store/ui'
import { useTabsStore } from './store/tabs'
import { confirmAndDiscardDirtyTabs, __resetDiscardForTests } from './lib/discardDirtyTabs'
import { __resetCloseSessionForTests } from './lib/workspaceSession'
import {
  __resetWorkspaceTransactionForTests,
  runWorkspaceOperation,
} from './lib/workspaceTransaction'
import { t } from './i18n'
import { queryClient, DOCS_KEY } from './lib/queryClient'

// Each callback registered via window.api.onFolderChanged. Tests fire events
// by invoking the captured callback with a synthetic payload, exactly like a
// real `app:folder-changed` IPC delivery would.
type FolderCb = (data: { dirPath: string }) => void
let folderCbs: FolderCb[] = []

// Each callback registered via window.api.onDocumentRefresh (the narrow, id-scoped
// refresh used when a document's file is deleted/renamed outside the app).
type RefreshCb = (data: { id: string }) => void
let refreshCbs: RefreshCb[] = []

// Each callback registered via window.api.onFileChanged (external content changes for
// ALL documents in the workspace, not just the active one).
type FileChangedCb = (data: { id: string; filePath: string }) => void
let fileChangedCbs: FileChangedCb[] = []

// The shared New Draft action calls these directly (it is not a hook), so the fake bridge must
// expose them or a Ctrl+N key press rejects with "not a function".
const createSpy = vi.fn(async () => ({
  id: 'draft-1',
  title: 'Untitled',
  filePath: '',
  content: '',
  wordCount: 0,
  createdAt: 0,
  updatedAt: 0,
  memoryOnly: true,
}))
const menuApi = {
  setEditable: vi.fn(),
  setHasDocument: vi.fn(),
  setHasFolder: vi.fn(),
  setHasDraft: vi.fn(),
  setFileLocked: vi.fn(),
}

// The document list App derives "an unsaved draft exists" from. Kept as a named spy so a test can
// serve a memory-only draft for exactly one read.
const listSpy = vi.fn(async (): Promise<unknown[]> => [])

// Quit handshakes and the native dirty dialog are shared with the deferred-close retry test
// below. Exposing them at module scope lets that test drive the real App subscription.
const appApi = {
  notifyQuitPending: vi.fn(),
  allowQuit: vi.fn(),
  setLanguage: vi.fn(),
}
// Named spy so the clean double-close test can assert the merge through its bridge side effect:
// one closeWorkspace = one setWorkspaceRoot IPC (a clean workspace shows no dialog to count).
const setWorkspaceRootSpy = vi.fn(async () => undefined)
let finishFirstConfirm: (ok: boolean) => void = () => {}
const dialogConfirm = vi.fn(
  async () => new Promise<boolean>((resolve) => (finishFirstConfirm = resolve)),
)
let quitCbs: Array<() => void> = []

// Cross-window handoff delivery (ADR-0040 §3 decision 5). The destination ACKs only when it
// really took the tab: the ACK is what makes the SOURCE dispose of its tab and its draft, so a
// declined handoff (this window is closing) must stay unacknowledged.
type TabAcceptCb = (data: { token: string; handoff: TabHandoff }) => void
let tabAcceptCbs: TabAcceptCb[] = []
const acceptAck = vi.fn(async () => {})
const importDoc = vi.fn(async (path: string) => ({
  id: 'imported-doc',
  filePath: path,
  title: 'a.md',
  content: '',
  wordCount: 0,
  encoding: 'utf-8',
  encodingConfidence: 1,
  createdAt: 0,
  updatedAt: 0,
}))

function handoff(): TabHandoff {
  return {
    tabId: 'tab-1',
    documentId: 'doc-1',
    filePath: '/notes/a.md',
    workspaceRoot: '/notes',
    content: '# draft',
    title: 'a.md',
    external: false,
    isNewUnsaved: false,
    eol: '\n',
    history: [],
    cursor: -1,
  }
}

// App.tsx imports the `queryClient` singleton from ./lib/queryClient and calls
// `queryClient.invalidateQueries` directly (NOT via useQueryClient). So the spy
// must be attached to that same singleton, and the provider below must wrap it
// so the hook-driven subtrees (Sidebar etc.) share the same cache.
function mountApp() {
  const noop = () => () => {}
  const api = {
    onFolderChanged: (cb: FolderCb) => {
      folderCbs.push(cb)
      return () => {
        folderCbs = folderCbs.filter((c) => c !== cb)
      }
    },
    onDocumentRefresh: (cb: RefreshCb) => {
      refreshCbs.push(cb)
      return () => {
        refreshCbs = refreshCbs.filter((c) => c !== cb)
      }
    },
    onFileChanged: (cb: FileChangedCb) => {
      fileChangedCbs.push(cb)
      return () => {
        fileChangedCbs = fileChangedCbs.filter((c) => c !== cb)
      }
    },
    onOpenPaths: noop,
    onMenuEvent: noop,
    onAppRequestQuit: (cb: () => void) => {
      quitCbs.push(cb)
      return () => {
        quitCbs = quitCbs.filter((item) => item !== cb)
      }
    },
    app: appApi,
    documents: {
      list: listSpy,
      get: vi.fn().mockResolvedValue(null),
      create: createSpy,
      import: importDoc,
      eol: vi.fn(async () => '\n'),
    },
    onTabAccept: (cb: TabAcceptCb) => {
      tabAcceptCbs.push(cb)
      return () => {
        tabAcceptCbs = tabAcceptCbs.filter((c) => c !== cb)
      }
    },
    tabs: {
      acceptAck,
      takeHandoff: vi.fn(async () => null),
    },
    dialog: {
      confirm: dialogConfirm,
      saveFile: vi.fn(),
      openFiles: vi.fn(),
      openFolderPath: vi.fn(),
    },
    menu: menuApi,
  }
  ;(window as unknown as { api: unknown }).api = api
  return render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  )
}

describe('App — app:folder-changed handler (integration)', () => {
  beforeEach(() => {
    folderCbs = []
    refreshCbs = []
    fileChangedCbs = []
    useUIStore.getState().setWorkspaceRoot(null)
    useUIStore.getState().setActiveDocumentId(null)
    useUIStore.getState().setExternalChange(null)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('scopes the invalidation to the active folder: an unrelated subtree is dropped', async () => {
    useUIStore.getState().setWorkspaceRoot('/notes')
    mountApp()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    expect(folderCbs).toHaveLength(1)

    // Event under an unrelated folder must NOT invalidate
    folderCbs[0]({ dirPath: '/unrelated' })
    // Let any stray microtask settle so a false invalidate would surface.
    await Promise.resolve()
    expect(invalidateSpy).not.toHaveBeenCalled()
  })

  it('invalidates for an event under the active folder subtree', async () => {
    useUIStore.getState().setWorkspaceRoot('/notes')
    mountApp()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    folderCbs[0]({ dirPath: '/notes/sub/a.md'.replace(/\/[^/]+$/, '') }) // '/notes/sub'
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalled())
  })

  it('coalesces a burst of broadcasts into a single invalidation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    useUIStore.getState().setWorkspaceRoot('/notes')
    mountApp()
    // Let the initial mount-time refetch/invalidate settle so it does not
    // pollute the burst count below.
    await vi.runOnlyPendingTimersAsync()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    invalidateSpy.mockClear()
    expect(folderCbs).toHaveLength(1)

    // Fire three broadcasts for the same folder well inside the 300ms window.
    for (let i = 0; i < 3; i++) folderCbs[0]({ dirPath: '/notes' })
    // Not yet the coalesce window has not elapsed
    expect(invalidateSpy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(350)
    expect(invalidateSpy).toHaveBeenCalledTimes(1)
  })

  it('falls back to refreshing when no folder is open (workspaceRoot is null)', async () => {
    mountApp()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    // No active folder set: early events are not filtered out.
    folderCbs[0]({ dirPath: '/anywhere' })
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalled())
  })

  it('invalidates only the one document detail on app:document-refresh', async () => {
    mountApp()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    expect(refreshCbs).toHaveLength(1)

    refreshCbs[0]({ id: 'd1' })
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: [...DOCS_KEY, 'detail', 'd1'] }),
    )

    // A refresh with no id must not invalidate anything further (covers the `if (!id) return` guard).
    invalidateSpy.mockClear()
    refreshCbs[0]({} as { id: string })
    await Promise.resolve()
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})

// "At most one unsaved draft" is a cross-process rule: the renderer owns the predicate, the native
// menu owns the item. Without this mirror the File > New Draft item stayed enabled while a draft
// existed — the one entry that still invited a second draft.
describe('App — native menu draft gating', () => {
  beforeEach(() => {
    menuApi.setHasDraft.mockClear()
    listSpy.mockClear()
    // Keep a previous test's document list out of this cache: App reads it through React Query.
    queryClient.clear()
  })

  it('reports no draft so File > New Draft stays enabled', async () => {
    mountApp()
    await waitFor(() => expect(menuApi.setHasDraft).toHaveBeenCalledWith(false))
  })

  it('reports an existing memory-only draft so File > New Draft greys out', async () => {
    listSpy.mockResolvedValueOnce([{ id: 'draft-1', filePath: '' }])
    mountApp()
    await waitFor(() => expect(menuApi.setHasDraft).toHaveBeenCalledWith(true))
  })
})

describe('App — window-level shortcut guards (modal owns the keyboard)', () => {
  beforeEach(() => {
    useUIStore.getState().setNewDocOpen(false)
    useUIStore.getState().setDirty(false)
    useUIStore.setState({ sidebarOpen: false })
    createSpy.mockClear()
  })

  it('stands down while a modal surface owns the keyboard', () => {
    mountApp()
    const modal = document.createElement('div')
    modal.setAttribute('data-modal-surface', '')
    document.body.appendChild(modal)
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, cancelable: true }),
    )
    expect(createSpy).not.toHaveBeenCalled()
    modal.remove()
  })

  it('Ctrl+N creates an in-memory draft directly, with no dialog (VS Code parity)', async () => {
    mountApp()
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, cancelable: true }),
    )
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1))
    expect(createSpy).toHaveBeenCalledWith({ title: 'Untitled', memoryOnly: true })
    expect(useUIStore.getState().newDocOpen).toBe(false)
    expect(useUIStore.getState().isNewUnsaved).toBe(true)
    expect(useUIStore.getState().editable).toBe(true)
  })

  it('does not toggle the sidebar while a modal surface owns the keyboard', () => {
    mountApp()
    const before = useUIStore.getState().sidebarOpen
    const modal = document.createElement('div')
    modal.setAttribute('data-modal-surface', '')
    document.body.appendChild(modal)
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: '\\', ctrlKey: true, cancelable: true }),
    )
    expect(useUIStore.getState().sidebarOpen).toBe(before)
    modal.remove()
  })

  // Ctrl/Cmd+B was reassigned from the sidebar toggle to Bold. These lock the new owner: exactly
  // ONE handler (the editor's own `markdown:insert` dispatcher), and it stands down whenever the
  // user is typing somewhere else.
  describe('Ctrl/Cmd+B (Bold)', () => {
    it('dispatches the editor insert event with bold markup', () => {
      mountApp()
      const onInsert = vi.fn()
      document.addEventListener('markdown:insert', onInsert)
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true }),
      )
      expect(onInsert).toHaveBeenCalledTimes(1)
      const detail = (onInsert.mock.calls[0][0] as CustomEvent).detail
      expect(detail).toEqual({ before: '**', after: '**' })
      document.removeEventListener('markdown:insert', onInsert)
    })

    it('no longer toggles the sidebar', () => {
      mountApp()
      const before = useUIStore.getState().sidebarOpen
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true }),
      )
      expect(useUIStore.getState().sidebarOpen).toBe(before)
    })

    it('stands down while the user is typing in a text field', () => {
      mountApp()
      const onInsert = vi.fn()
      document.addEventListener('markdown:insert', onInsert)
      const input = document.createElement('input')
      document.body.appendChild(input)
      input.focus()
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true }),
      )
      expect(onInsert).not.toHaveBeenCalled()
      input.remove()
      document.removeEventListener('markdown:insert', onInsert)
    })

    it('stands down while the editor find widget holds focus', () => {
      // The find & replace widget's inputs are text fields too: a shortcut that MODIFIES the
      // document must not fire while the user is typing a search term there. (The panel exemption
      // belongs to the find / replace shortcuts only.)
      mountApp()
      const onInsert = vi.fn()
      document.addEventListener('markdown:insert', onInsert)
      const panel = document.createElement('div')
      panel.className = 'cm-panel'
      const input = document.createElement('input')
      panel.appendChild(input)
      document.body.appendChild(panel)
      input.focus()
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true }),
      )
      expect(onInsert).not.toHaveBeenCalled()
      panel.remove()
      document.removeEventListener('markdown:insert', onInsert)
    })

    it('stands down while a modal surface owns the keyboard', () => {
      mountApp()
      const onInsert = vi.fn()
      document.addEventListener('markdown:insert', onInsert)
      const modal = document.createElement('div')
      modal.setAttribute('data-modal-surface', '')
      document.body.appendChild(modal)
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true }),
      )
      expect(onInsert).not.toHaveBeenCalled()
      modal.remove()
      document.removeEventListener('markdown:insert', onInsert)
    })
  })

  // ADR-0032 completed the formatting cluster. Every binding dispatches the editor's
  // `markdown:insert` channel — the SAME channel the toolbar buttons use — so there is exactly one
  // implementation of each action. These lock the mapping, the guards, and the keys that moved.
  describe('Ctrl/Cmd+<key> — the formatting cluster (ADR-0032)', () => {
    // The whole cluster, as the keydown initializers the app sees them.
    const CASES: Array<[KeyboardEventInit, { before: string; after: string }]> = [
      [
        { key: 'b', ctrlKey: true },
        { before: '**', after: '**' },
      ],
      [
        { key: 'i', ctrlKey: true },
        { before: '_', after: '_' },
      ],
      [
        { key: 'k', ctrlKey: true },
        { before: '[', after: '](url)' },
      ],
      [
        { key: 'e', ctrlKey: true },
        { before: '`', after: '`' },
      ],
      [
        { key: 'l', ctrlKey: true, shiftKey: true },
        { before: '- ', after: '' },
      ],
      [
        { key: 't', ctrlKey: true, shiftKey: true },
        { before: '- [ ] ', after: '' },
      ],
      [
        { key: '1', code: 'Digit1', ctrlKey: true },
        { before: '# ', after: '' },
      ],
      [
        { key: '2', code: 'Digit2', ctrlKey: true },
        { before: '## ', after: '' },
      ],
      [
        { key: '6', code: 'Digit6', ctrlKey: true },
        { before: '###### ', after: '' },
      ],
    ]

    it('maps every binding to its markup, through the shared insert channel', () => {
      mountApp()
      const onInsert = vi.fn()
      document.addEventListener('markdown:insert', onInsert)
      let calls = 0
      for (const [init, expected] of CASES) {
        window.dispatchEvent(new KeyboardEvent('keydown', { cancelable: true, ...init }))
        calls += 1
        expect(onInsert, JSON.stringify(init)).toHaveBeenCalledTimes(calls)
        expect((onInsert.mock.calls[calls - 1][0] as CustomEvent).detail).toEqual(expected)
      }
      document.removeEventListener('markdown:insert', onInsert)
    })

    it('stands down for the whole cluster while the user is typing in a text field', () => {
      mountApp()
      const onInsert = vi.fn()
      document.addEventListener('markdown:insert', onInsert)
      const input = document.createElement('input')
      document.body.appendChild(input)
      input.focus()
      for (const [init] of CASES) {
        window.dispatchEvent(new KeyboardEvent('keydown', { cancelable: true, ...init }))
      }
      expect(onInsert).not.toHaveBeenCalled()
      input.remove()
      document.removeEventListener('markdown:insert', onInsert)
    })

    it('stands down for the whole cluster while a modal surface owns the keyboard', () => {
      mountApp()
      const onInsert = vi.fn()
      document.addEventListener('markdown:insert', onInsert)
      const modal = document.createElement('div')
      modal.setAttribute('data-modal-surface', '')
      document.body.appendChild(modal)
      for (const [init] of CASES) {
        window.dispatchEvent(new KeyboardEvent('keydown', { cancelable: true, ...init }))
      }
      expect(onInsert).not.toHaveBeenCalled()
      modal.remove()
      document.removeEventListener('markdown:insert', onInsert)
    })

    it('leaves the keys of the other commands alone', () => {
      mountApp()
      const onInsert = vi.fn()
      document.addEventListener('markdown:insert', onInsert)
      // ⌘N new document, ⌘\ fold the panel, ⌘⇧F search in files, ⌘⇧E files view.
      for (const init of [
        { key: 'n', ctrlKey: true },
        { key: '\\', ctrlKey: true },
        { key: 'f', ctrlKey: true, shiftKey: true },
        { key: 'e', ctrlKey: true, shiftKey: true },
      ] satisfies KeyboardEventInit[]) {
        window.dispatchEvent(new KeyboardEvent('keydown', { cancelable: true, ...init }))
      }
      expect(onInsert).not.toHaveBeenCalled()
      document.removeEventListener('markdown:insert', onInsert)
    })

    it('gives ⌘K to the Link action and moved Quick Open to ⌘⇧K', () => {
      mountApp()
      useUIStore.getState().setSearchOpen(false)
      const onInsert = vi.fn()
      document.addEventListener('markdown:insert', onInsert)

      // ⌘K is now the editor's Link action — it must NOT open the palette any more.
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }),
      )
      expect(useUIStore.getState().searchOpen).toBe(false)
      expect((onInsert.mock.calls[0][0] as CustomEvent).detail).toEqual({
        before: '[',
        after: '](url)',
      })

      // The palette's own chord opens it.
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'K',
          ctrlKey: true,
          shiftKey: true,
          cancelable: true,
        }),
      )
      expect(useUIStore.getState().searchOpen).toBe(true)
      document.removeEventListener('markdown:insert', onInsert)
    })
  })
})

describe('App — deferred close retry (quit adapter waits for dialog idle)', () => {
  beforeEach(() => {
    quitCbs = []
    dialogConfirm.mockClear()
    appApi.notifyQuitPending.mockClear()
    appApi.allowQuit.mockClear()
    setWorkspaceRootSpy.mockClear()
    useTabsStore.getState().reset()
    useUIStore.setState({ unsavedBuffers: {}, dirty: false, dialogOpen: false })
  })

  it('waits for the in-flight discard to settle, then treats Cancel as a second close request', async () => {
    // A window-close request arrives while the first dirty dialog is still pending. App delegates
    // to closeWorkspaceSession, which defers via waitForDialogIdle/discardSettled(); after Cancel
    // settles the transaction the retry legitimately asks again — a distinct request, not a
    // stacked duplicate of the first dialog.
    useTabsStore.getState().openTab('doc-a', { tabId: 'a', title: 'a.md' })
    useUIStore.getState().reportUnsavedBuffer('doc-a', '# kept', 'a.md')

    const firstDialog = confirmAndDiscardDirtyTabs(t)
    await vi.waitFor(() => expect(useUIStore.getState().dialogOpen).toBe(true))
    mountApp()
    expect(quitCbs).toHaveLength(1)

    quitCbs[0]()
    expect(appApi.notifyQuitPending).toHaveBeenCalled()
    expect(dialogConfirm).toHaveBeenCalledTimes(1)

    finishFirstConfirm(false)
    expect(await firstDialog).toBe(false)
    await vi.waitFor(() => expect(dialogConfirm).toHaveBeenCalledTimes(2))
    expect(appApi.allowQuit).not.toHaveBeenCalled()
    expect(useUIStore.getState().unsavedBuffers['doc-a']?.content).toBe('# kept')
  })
})

describe('App — F14/F15 unified close adapters', () => {
  let menuCbs: Record<string, Array<() => void>> = {}

  function mountWithCloseApis(): void {
    menuCbs = {}
    quitCbs = []
    const noop = () => () => {}
    ;(window as unknown as { api: unknown }).api = {
      onFolderChanged: noop,
      onDocumentRefresh: noop,
      onFileChanged: noop,
      onOpenPaths: noop,
      onMenuEvent: (name: string, cb: () => void) => {
        menuCbs[name] = [...(menuCbs[name] ?? []), cb]
        return () => {
          menuCbs[name] = (menuCbs[name] ?? []).filter((item) => item !== cb)
        }
      },
      onAppRequestQuit: (cb: () => void) => {
        quitCbs.push(cb)
        return () => {
          quitCbs = quitCbs.filter((item) => item !== cb)
        }
      },
      app: appApi,
      documents: {
        list: listSpy,
        get: vi.fn(async (id: string) => ({
          id,
          filePath: 'C:/old/a.md',
          title: 'a.md',
          content: '',
          memoryOnly: false,
        })),
        create: createSpy,
        delete: vi.fn(async () => undefined),
        setWorkspaceRoot: setWorkspaceRootSpy,
        eol: vi.fn(async () => '\n'),
        import: vi.fn(async (path: string) => ({
          id: `imported-${path}`,
          filePath: path,
          title: 'a.md',
          content: '',
          memoryOnly: false,
        })),
        importMany: vi.fn(async () => []),
      },
      files: {
        resolvePaths: vi.fn(async () => ({ directories: [], markdownFiles: [] })),
      },
      dialog: { confirm: dialogConfirm },
      menu: menuApi,
    }
    render(
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>,
    )
  }

  beforeEach(() => {
    __resetCloseSessionForTests()
    __resetWorkspaceTransactionForTests()
    __resetDiscardForTests()
    appApi.notifyQuitPending.mockClear()
    appApi.allowQuit.mockClear()
    dialogConfirm.mockClear()
    useTabsStore.getState().reset()
    useUIStore.setState({
      unsavedBuffers: {},
      dirty: false,
      dialogOpen: false,
      workspaceRoot: null,
      activeDocumentId: null,
      printing: false,
      exporting: false,
      exportOpen: false,
    })
  })

  it('quit waits for an in-flight workspace operation, then closes once without reviving the root', async () => {
    mountWithCloseApis()
    let release!: () => void
    const busy = runWorkspaceOperation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))

    quitCbs[0]()
    expect(appApi.notifyQuitPending).toHaveBeenCalled()
    expect(appApi.allowQuit).not.toHaveBeenCalled()

    release()
    await busy
    await vi.waitFor(() => expect(appApi.allowQuit).toHaveBeenCalledTimes(1))
    expect(useUIStore.getState().workspaceRoot).toBeNull()
    expect(useTabsStore.getState().tabs).toEqual([])
  })

  it('a clean-workspace double close still merges into one teardown and one allowQuit', async () => {
    // N9: merging is not conditional on dirty content. A clean workspace shows no prompt and only
    // the quit adapter owns allowQuit, so neither assertion can detect a de-merge: assert the
    // close core's observable side effect instead — one closeWorkspace = one setWorkspaceRoot IPC.
    // Gate the close through an in-flight workspace operation to make the two requests overlap.
    mountWithCloseApis()
    let release!: () => void
    const busy = runWorkspaceOperation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))

    menuCbs['close-workspace'][0]()
    quitCbs[0]()
    expect(appApi.notifyQuitPending).toHaveBeenCalled()

    release()
    await busy
    await vi.waitFor(() => expect(appApi.allowQuit).toHaveBeenCalledTimes(1))
    expect(setWorkspaceRootSpy).toHaveBeenCalledTimes(1)
    expect(dialogConfirm).not.toHaveBeenCalled()
    expect(useUIStore.getState().workspaceRoot).toBeNull()
    expect(useTabsStore.getState().tabs).toEqual([])
  })

  it('menu close-workspace and X merge into one confirmation and one allowQuit', async () => {
    mountWithCloseApis()
    useTabsStore.getState().openTab('a', { tabId: 'a' })
    useUIStore.getState().reportUnsavedBuffer('a', '# draft', 'a.md')
    expect(menuCbs['close-workspace']).toHaveLength(1)

    menuCbs['close-workspace'][0]()
    quitCbs[0]()
    await vi.waitFor(() => expect(dialogConfirm).toHaveBeenCalledTimes(1))

    finishFirstConfirm(true)
    await vi.waitFor(() => expect(appApi.allowQuit).toHaveBeenCalledTimes(1))
    expect(dialogConfirm).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().workspaceRoot).toBeNull()
  })
})

describe('App — app:file-changed handler (integration)', () => {
  it('records active changes and non-active changes only when a draft exists', () => {
    useUIStore.getState().setActiveDocumentId('a')
    useUIStore.getState().reportUnsavedBuffer('b', 'unsaved draft', 'b.md')
    mountApp()
    expect(fileChangedCbs).toHaveLength(1)

    fileChangedCbs[0]({ id: 'c', filePath: '/c.md' }) // clean non-active: adopt silently
    fileChangedCbs[0]({ id: 'b', filePath: '/b.md' }) // dirty non-active: prompt on activation
    fileChangedCbs[0]({ id: 'a', filePath: '/a.md' }) // active: prompt immediately

    expect(useUIStore.getState().externalChanges).toEqual({
      b: { id: 'b', filePath: '/b.md', promptOnActive: false },
      a: { id: 'a', filePath: '/a.md', promptOnActive: true },
    })
  })
})

// The ACK is the contract between the two windows: the destination sends it once it really took
// the tab, and the SOURCE disposes of its tab and its unsaved draft only after the ACK arrives
// (ADR-0040 §3 decision 5). A declined handoff must therefore stay unacknowledged — otherwise
// the source loses a tab (and its draft) for a move that never happened.
describe('App — cross-window handoff acknowledgement', () => {
  function mountWithHandoffApis(): void {
    const noop = () => () => {}
    ;(window as unknown as { api: unknown }).api = {
      onFolderChanged: noop,
      onDocumentRefresh: noop,
      onFileChanged: noop,
      onOpenPaths: noop,
      onMenuEvent: noop,
      onAppRequestQuit: (cb: () => void) => {
        quitCbs.push(cb)
        return () => {
          quitCbs = quitCbs.filter((item) => item !== cb)
        }
      },
      onTabAccept: (cb: TabAcceptCb) => {
        tabAcceptCbs.push(cb)
        return () => {
          tabAcceptCbs = tabAcceptCbs.filter((c) => c !== cb)
        }
      },
      tabs: {
        acceptAck,
        takeHandoff: vi.fn(async () => null),
      },
      app: appApi,
      documents: {
        list: listSpy,
        get: vi.fn(async () => null),
        create: createSpy,
        import: importDoc,
        delete: vi.fn(async () => undefined),
        setWorkspaceRoot: vi.fn(async () => undefined),
        eol: vi.fn(async () => '\n'),
        importMany: vi.fn(async () => []),
      },
      files: {
        resolvePaths: vi.fn(async () => ({ directories: [], markdownFiles: [] })),
      },
      dialog: { confirm: dialogConfirm },
      menu: menuApi,
    }
    render(
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>,
    )
  }

  beforeEach(() => {
    __resetCloseSessionForTests()
    __resetWorkspaceTransactionForTests()
    __resetDiscardForTests()
    appApi.notifyQuitPending.mockClear()
    appApi.allowQuit.mockClear()
    dialogConfirm.mockClear()
    acceptAck.mockClear()
    importDoc.mockClear()
    tabAcceptCbs = []
    quitCbs = []
    useTabsStore.getState().reset()
    useUIStore.setState({
      unsavedBuffers: {},
      dirty: false,
      dialogOpen: false,
      workspaceRoot: null,
      activeDocumentId: null,
    })
  })

  it('acknowledges a handoff the destination really took', async () => {
    mountWithHandoffApis()
    expect(tabAcceptCbs).toHaveLength(1)

    tabAcceptCbs[0]({ token: 'token-1', handoff: handoff() })

    await vi.waitFor(() => expect(acceptAck).toHaveBeenCalledWith('token-1'))
    expect(useTabsStore.getState().tabs).toHaveLength(1)
  })

  it('does not acknowledge a handoff that arrives while the window is closing', async () => {
    mountWithHandoffApis()
    useTabsStore.getState().openTab('a', { tabId: 'a' })
    useUIStore.getState().reportUnsavedBuffer('a', '# draft', 'a.md')
    quitCbs[0]()
    await vi.waitFor(() => expect(dialogConfirm).toHaveBeenCalledTimes(1))

    tabAcceptCbs[0]({ token: 'token-2', handoff: handoff() })
    // Flush the handler's promise chain: a macrotask boundary is enough for the microtask chain
    // (accept → then → acceptAck) to settle.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(acceptAck).not.toHaveBeenCalled()
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(['a'])
    finishFirstConfirm(false)
  })

  it('does not acknowledge a handoff that arrives after the quit-close succeeded', async () => {
    // The quit adapter is the only caller that passes `quitsWindow: true`. Without that flag the
    // sticky latch is never set and a late handoff would rebuild the workspace in a dying window
    // (N9) — this test is what pins the adapter's wiring.
    mountWithHandoffApis()
    quitCbs[0]()
    await vi.waitFor(() => expect(appApi.allowQuit).toHaveBeenCalledTimes(1))

    tabAcceptCbs[0]({ token: 'token-3', handoff: handoff() })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(acceptAck).not.toHaveBeenCalled()
    expect(useTabsStore.getState().tabs).toEqual([])
    expect(useUIStore.getState().workspaceRoot).toBeNull()
  })
})
