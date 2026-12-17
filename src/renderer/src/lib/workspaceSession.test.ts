import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryObserver } from '@tanstack/react-query'
import type { Document } from '../types'
import { t } from '../i18n'
import { useUIStore } from '../store/ui'
import { useTabsStore } from '../store/tabs'
import { useNavigationHistory } from '../store/navigationHistory'
import {
  setMainWorkspaceRoot,
  closeWorkspaceSession,
  isCloseSessionPending,
  isWindowQuitting,
  openWorkspaceCore,
  waitForDialogIdle,
  __resetCloseSessionForTests,
} from './workspaceSession'
import { confirmAndDiscardDirtyTabs, discardSettled } from './discardDirtyTabs'
import {
  __resetWorkspaceTransactionForTests,
  isWorkspaceOperationPending,
} from './workspaceTransaction'
import { DOCS_KEY, queryClient } from './queryClient'

vi.mock('./discardDirtyTabs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./discardDirtyTabs')>()
  return {
    ...actual,
    confirmAndDiscardDirtyTabs: vi.fn(actual.confirmAndDiscardDirtyTabs),
    discardSettled: vi.fn(actual.discardSettled),
  }
})

const confirm = vi.fn(async () => true)
let teardownDeferred: { promise: Promise<void>; resolve: () => void } | null = null

function doc(id: string, filePath: string): Document {
  return {
    id,
    folderPath: filePath.slice(0, filePath.lastIndexOf('/')),
    filePath,
    title: filePath.split('/').pop() ?? filePath,
    content: '',
    wordCount: 0,
    encoding: 'utf-8',
    encodingConfidence: 1,
    createdAt: 0,
    updatedAt: 0,
  }
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

beforeEach(async () => {
  vi.clearAllMocks()
  confirm.mockReset()
  confirm.mockResolvedValue(true)
  __resetCloseSessionForTests()
  __resetWorkspaceTransactionForTests()
  ;(window as unknown as { api: unknown }).api = {
    dialog: { confirm },
    documents: {
      delete: vi.fn(async () => undefined),
      list: vi.fn(async (): Promise<Document[]> => []),
      listFolders: vi.fn(async (): Promise<string[]> => []),
      setWorkspaceRoot: vi.fn(() => teardownDeferred?.promise ?? Promise.resolve()),
    },
  }
  teardownDeferred = null
  useTabsStore.getState().reset()
  useNavigationHistory.getState().reset()
  // Sidebar queries live in the shared cache; a seeded/frozen key from one case must not decide
  // another case's assertion. Defaults survive clear(), so the code under test still has to
  // pair every freeze with restore().
  queryClient.clear()
  useUIStore.setState({
    unsavedBuffers: {},
    dirty: false,
    dialogOpen: false,
    saving: false,
    printing: false,
    exporting: false,
    exportOpen: false,
    documentStateRevision: 0,
    activeDocumentId: null,
    activeDocumentTitle: null,
    workspaceRoot: null,
  })
  const actual = await vi.importActual<typeof import('./discardDirtyTabs')>('./discardDirtyTabs')
  vi.mocked(confirmAndDiscardDirtyTabs).mockReset()
  vi.mocked(confirmAndDiscardDirtyTabs).mockImplementation(actual.confirmAndDiscardDirtyTabs)
  vi.mocked(discardSettled).mockReset()
  vi.mocked(discardSettled).mockImplementation(actual.discardSettled)
})

describe('workspaceSession — mechanical root swap and open core', () => {
  it('sets the authoritative root in main without mirroring it into the renderer', async () => {
    await setMainWorkspaceRoot('/new')
    expect(window.api.documents.setWorkspaceRoot).toHaveBeenCalledWith('/new')
    // The UI mirror belongs to the caller, after the new root's content has landed.
    expect(useUIStore.getState().workspaceRoot).toBeNull()
  })

  it('waits for an open dialog and for any in-flight discard transaction', async () => {
    const gate = deferred()
    useUIStore.getState().setDialogOpen(true)
    let idle = false
    void waitForDialogIdle().then(() => {
      idle = true
    })
    await Promise.resolve()
    expect(idle).toBe(false)
    useUIStore.getState().setDialogOpen(false)
    vi.mocked(discardSettled).mockReturnValueOnce(gate.promise)
    // The in-flight discard transaction must hold the workspace open: the close/open core waits
    // for it before it touches tabs (ADR-0040 §3.7). Assert the wait itself, not only the
    // timing — a timing-only assertion passes even when the wait is missing.
    await vi.waitFor(() => expect(vi.mocked(discardSettled)).toHaveBeenCalled())
    expect(idle).toBe(false)
    gate.resolve()
    await vi.waitFor(() => expect(idle).toBe(true))
  })

  it('ignores dialog state updates while the dialog is still open', async () => {
    useUIStore.setState({ dialogOpen: true })
    let idle = false
    void waitForDialogIdle().then(() => {
      idle = true
    })
    await Promise.resolve()
    useUIStore.setState({ dirty: true })
    await Promise.resolve()
    expect(idle).toBe(false)
    useUIStore.setState({ dialogOpen: false })
    await vi.waitFor(() => expect(idle).toBe(true))
  })

  it('handles a dialog released between the check and the subscription', async () => {
    useUIStore.setState({ dialogOpen: true })
    const originalSubscribe = useUIStore.subscribe
    const spy = vi.spyOn(useUIStore, 'subscribe').mockImplementation((listener) => {
      const unsubscribe = originalSubscribe(listener)
      useUIStore.setState({ dialogOpen: false })
      return unsubscribe
    })
    try {
      await expect(waitForDialogIdle()).resolves.toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })

  it('does not wait when no dialog and no discard transaction is in flight', async () => {
    await expect(waitForDialogIdle()).resolves.toBeUndefined()
  })

  it('imports a directory into the sidebar without creating tabs or initial history', async () => {
    const importFiles = vi.fn(async () => [doc('a', '/new/a.md'), doc('b', '/new/b.md')])
    const result = await openWorkspaceCore({
      root: '/new',
      files: ['/new/a.md', '/new/b.md'],
      explicitFiles: [],
      importFiles,
      t,
    })
    expect(result).toEqual({ folder: '/new' })
    expect(importFiles).toHaveBeenCalledWith(['/new/a.md', '/new/b.md'])
    expect(useTabsStore.getState().tabs).toEqual([])
    expect(useNavigationHistory.getState().entries).toEqual([])
    expect(useUIStore.getState().workspaceRoot).toBe('/new')
  })

  it('opens every explicitly named document, keeping the last one unpinned', async () => {
    const docs = [
      doc('doc-a', '/only/a.md'),
      doc('doc-b', '/only/b.md'),
      doc('doc-c', '/only/c.md'),
    ]
    await openWorkspaceCore({
      root: '/only',
      files: docs.map((d) => d.filePath),
      explicitFiles: ['/only/a.md', '/only/b.md', '/only/c.md'],
      importFiles: async () => docs,
      t,
    })
    const tabs = useTabsStore.getState().tabs
    expect(tabs).toHaveLength(3)
    expect(useTabsStore.getState().unpinnedTabId).toBe(tabs[2].id)
    expect(useTabsStore.getState().activeTabId).toBe(tabs[2].id)
    expect(useNavigationHistory.getState().entries.map((e) => e.path)).toEqual(
      docs.map((d) => d.filePath),
    )
  })

  it('opens the NAMED file, not the first imported sibling', async () => {
    // ADR-0041 decision 8: only the files the user named become tabs. The handler expands a file
    // into its whole directory for the sidebar, so "first imported file" is the WRONG rule.
    const sibling = doc('doc-sibling', '/dir/sibling.md')
    const named = doc('doc-named', '/dir/named.md')
    await openWorkspaceCore({
      root: '/dir',
      files: ['/dir/sibling.md', '/dir/named.md'],
      explicitFiles: ['/dir/named.md'],
      importFiles: async () => [sibling, named],
      t,
    })
    const tabs = useTabsStore.getState().tabs
    expect(tabs).toHaveLength(1)
    expect(tabs[0].documentId).toBe('doc-named')
    expect(useTabsStore.getState().unpinnedTabId).toBe(tabs[0].id)
    expect(useNavigationHistory.getState().entries.map((e) => e.path)).toEqual(['/dir/named.md'])
  })

  it('matches explicitly named files by the platform case rule', async () => {
    // VS Code's rule (lib/utils): only Linux is case-sensitive. A named file whose case differs
    // from the imported path must match on Windows/macOS and must NOT match on Linux, otherwise a
    // file the user never named becomes a tab (or the named one silently stays closed).
    const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0'
    const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0'
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
    const setUa = (ua: string) =>
      Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true })
    const named = doc('doc-a', '/dir/a.md')
    const openWithMismatchedCase = () =>
      openWorkspaceCore({
        root: '/dir',
        files: ['/dir/a.md'],
        explicitFiles: ['/DIR/A.MD'],
        importFiles: async () => [named],
        t,
      })

    try {
      setUa(WIN_UA)
      await openWithMismatchedCase()
      expect(useTabsStore.getState().tabs).toHaveLength(1)

      useTabsStore.getState().reset()
      useNavigationHistory.getState().reset()
      setUa(LINUX_UA)
      await openWithMismatchedCase()
      expect(useTabsStore.getState().tabs).toEqual([])
    } finally {
      if (descriptor) Object.defineProperty(navigator, 'userAgent', descriptor)
      else delete (navigator as unknown as { userAgent?: string }).userAgent
    }
  })

  it('ignores an explicit file the import did not return', async () => {
    // A file outside the root is skipped by `documents:import-many` (D20). It must not leave a
    // phantom tab behind.
    await openWorkspaceCore({
      root: '/dir',
      files: ['/dir/a.md', '/outside/b.md'],
      explicitFiles: ['/outside/b.md'],
      importFiles: async () => [doc('doc-a', '/dir/a.md')],
      t,
    })
    expect(useTabsStore.getState().tabs).toEqual([])
  })

  it('resets tabs/history when the import is empty', async () => {
    useTabsStore.getState().openTab('old-doc', { title: 'old.md' })
    useNavigationHistory.getState().push('/old.md', {})
    const result = await openWorkspaceCore({
      root: '/empty',
      files: [],
      explicitFiles: [],
      importFiles: async () => [],
      t,
    })
    expect(result).toBeNull()
    expect(useTabsStore.getState().tabs).toEqual([])
    expect(useNavigationHistory.getState().entries).toEqual([])
    expect(useUIStore.getState().workspaceRoot).toBe('/empty')
    expect(useUIStore.getState().documentStateRevision).toBe(1)
  })

  it('resets tabs/history when importing throws', async () => {
    useTabsStore.getState().openTab('old-doc', { title: 'old.md' })
    const result = await openWorkspaceCore({
      root: '/broken',
      files: ['/broken/a.md'],
      explicitFiles: [],
      importFiles: async () => {
        throw new Error('IPC failed')
      },
      t,
    })
    expect(result).toBeNull()
    expect(useTabsStore.getState().tabs).toEqual([])
    expect(useNavigationHistory.getState().entries).toEqual([])
    expect(useUIStore.getState().workspaceRoot).toBe('/broken')
    expect(useUIStore.getState().documentStateRevision).toBe(1)
  })

  it('does not touch the workspace when the user cancels the dirty prompt', async () => {
    useTabsStore.getState().openTab('doc', { title: 'doc.md' })
    useUIStore.getState().reportUnsavedBuffer('doc', '# kept', 'doc.md')
    confirm.mockResolvedValueOnce(false)
    const importFiles = vi.fn(async () => [])
    const result = await openWorkspaceCore({
      root: '/new',
      files: [],
      explicitFiles: [],
      importFiles,
      t,
    })
    expect(result).toBeNull()
    expect(importFiles).not.toHaveBeenCalled()
    expect(window.api.documents.setWorkspaceRoot).not.toHaveBeenCalled()
    expect(useUIStore.getState().workspaceRoot).toBeNull()
  })

  it('keeps every draft when a capability lock flips while the open prompt is up', async () => {
    // ADR-0040 §3.7: a lock (save / export / printing) that flips while the native prompt is up
    // must keep every draft. Opening replaces the whole workspace, so the open core re-checks the
    // lock the same way the close core does — otherwise the edit would vanish silently.
    useTabsStore.getState().openTab('doc', { title: 'doc.md' })
    useUIStore.getState().reportUnsavedBuffer('doc', '# kept', 'doc.md')
    confirm.mockImplementationOnce(async () => {
      useUIStore.setState({ saving: true })
      return true
    })
    const importFiles = vi.fn(async () => [])
    const result = await openWorkspaceCore({
      root: '/new',
      files: [],
      explicitFiles: [],
      importFiles,
      t,
    })
    expect(result).toBeNull()
    expect(importFiles).not.toHaveBeenCalled()
    expect(useUIStore.getState().unsavedBuffers['doc']?.content).toBe('# kept')
    expect(useUIStore.getState().workspaceRoot).toBeNull()
  })

  it('does not mirror the new root into the renderer until the import finishes', async () => {
    // F33 / N14: a blank-start open must stay on the Welcome state while the incoming workspace is
    // being imported, instead of flashing "current folder bar + empty tree". Gate importFiles
    // (not the root IPC): in the buggy version the UI mirror runs before importFiles is called, in
    // the fixed version after it settles — both align with "import started, not finished".
    const gate = deferred<Document[]>()
    const importFiles = vi.fn(() => gate.promise)
    const opening = openWorkspaceCore({
      root: '/new',
      files: ['/new/a.md'],
      explicitFiles: ['/new/a.md'],
      importFiles,
      t,
    })
    await vi.waitFor(() => expect(importFiles).toHaveBeenCalled())
    // N14 also requires main's authoritative root to be set before import begins.
    expect(window.api.documents.setWorkspaceRoot).toHaveBeenCalledWith('/new')
    expect(useUIStore.getState().workspaceRoot).toBeNull()
    gate.resolve([doc('a', '/new/a.md')])
    await opening
    expect(useUIStore.getState().workspaceRoot).toBe('/new')
    expect(useTabsStore.getState().tabs).toHaveLength(1)
  })

  it('keeps the previous root on screen until a replacement import finishes', async () => {
    // F33 / N14 second scenario: replacing a workspace must not flash an empty new root. The
    // sidebar keeps showing the old tree until the new documents are ready to render.
    useUIStore.getState().setWorkspaceRoot('/old')
    const gate = deferred<Document[]>()
    const importFiles = vi.fn(() => gate.promise)
    const opening = openWorkspaceCore({
      root: '/new',
      files: ['/new/a.md'],
      explicitFiles: [],
      importFiles,
      t,
    })
    await vi.waitFor(() => expect(importFiles).toHaveBeenCalled())
    expect(window.api.documents.setWorkspaceRoot).toHaveBeenCalledWith('/new')
    expect(useUIStore.getState().workspaceRoot).toBe('/old')
    gate.resolve([doc('a', '/new/a.md')])
    await opening
    expect(useUIStore.getState().workspaceRoot).toBe('/new')
  })

  it('seeds the new root sidebar queries before mirroring the UI root', async () => {
    useUIStore.getState().setWorkspaceRoot('/old')
    const rootWhenListed: Array<string | null> = []
    const listed = doc('a', '/seeded/a.md')
    vi.mocked(window.api.documents.list).mockImplementation(async () => {
      rootWhenListed.push(useUIStore.getState().workspaceRoot)
      return [listed]
    })
    vi.mocked(window.api.documents.listFolders).mockResolvedValueOnce(['/seeded'])

    await openWorkspaceCore({
      root: '/seeded',
      files: ['/seeded/a.md'],
      explicitFiles: [],
      importFiles: async () => [listed],
      t,
    })

    // A new query key with no cached data renders "Loading" for a frame after the mirror.
    expect(rootWhenListed).toEqual(['/old'])
    expect(queryClient.getQueryData([...DOCS_KEY, 'list', '/seeded'])).toEqual([listed])
    expect(queryClient.getQueryData([...DOCS_KEY, 'dirs', '/seeded'])).toEqual(['/seeded'])
    expect(useUIStore.getState().workspaceRoot).toBe('/seeded')
  })

  it('restores the outgoing root mount refetch after the open mirror commits', async () => {
    useUIStore.getState().setWorkspaceRoot('/old')
    const oldKey = [...DOCS_KEY, 'list', '/old']
    queryClient.setQueryData(oldKey, [doc('old', '/old/a.md')])
    vi.mocked(window.api.documents.list).mockImplementation(async () => [])

    await openWorkspaceCore({
      root: '/new',
      files: ['/new/a.md'],
      explicitFiles: [],
      importFiles: async () => [doc('new', '/new/a.md')],
      t,
    })

    const queryFn = vi.fn(async () => [])
    const observer = new QueryObserver(queryClient, { queryKey: oldKey, queryFn, staleTime: 0 })
    const unsubscribe = observer.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(queryFn).toHaveBeenCalled())
    } finally {
      unsubscribe()
    }
  })

  it('keeps the outgoing root snapshot when the import invalidation lands before the mirror', async () => {
    useUIStore.getState().setWorkspaceRoot('/old')
    const oldKey = [...DOCS_KEY, 'list', '/old']
    const oldDocs = [doc('old', '/old/a.md')]
    queryClient.setQueryData(oldKey, oldDocs)
    vi.mocked(window.api.documents.list).mockResolvedValue([])
    // `staleTime: Infinity` keeps the observer from refetching on mount, so the only refetch in
    // this test is the one `invalidateQueries` triggers — the race this case is about.
    const observer = new QueryObserver(queryClient, {
      queryKey: oldKey,
      queryFn: () => window.api.documents.list('/old'),
      staleTime: Infinity,
    })
    const unsubscribe = observer.subscribe(() => {})
    try {
      await openWorkspaceCore({
        root: '/new',
        files: ['/new/b.md'],
        explicitFiles: [],
        importFiles: async () => {
          // Mirrors `useImportDocuments.onSuccess`: it invalidates EVERY document list query,
          // including the outgoing root whose observer is still mounted.
          void queryClient.invalidateQueries({ queryKey: DOCS_KEY })
          return [doc('new', '/new/b.md')]
        },
        t,
      })
      expect(queryClient.getQueryData(oldKey)).toEqual(oldDocs)
    } finally {
      unsubscribe()
    }
  })
})

describe('workspaceSession — close session', () => {
  it('defers without prompting while a capability lock is held', async () => {
    useUIStore.setState({ saving: true })
    const onDeferred = vi.fn()
    const onClosed = vi.fn()
    expect(await closeWorkspaceSession({ t, onDeferred, onClosed })).toBe(false)
    expect(onDeferred).toHaveBeenCalledTimes(1)
    expect(onClosed).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
    expect(useUIStore.getState().workspaceRoot).toBeNull()
  })

  it('waits for an unrelated dialog before prompting, without stacking a second one', async () => {
    useUIStore.setState({ dialogOpen: true })
    useTabsStore.getState().openTab('doc', { title: 'doc.md' })
    useUIStore.getState().reportUnsavedBuffer('doc', '# dirty', 'doc.md')
    const onDeferred = vi.fn()
    const closing = closeWorkspaceSession({ t, onDeferred })
    await Promise.resolve()
    expect(confirm).not.toHaveBeenCalled()
    expect(onDeferred).toHaveBeenCalledTimes(1)
    useUIStore.setState({ dialogOpen: false })
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    await closing
  })

  it('defers when a capability lock flips while waiting for an unrelated dialog', async () => {
    useUIStore.setState({ dialogOpen: true })
    const onDeferred = vi.fn()
    const closing = closeWorkspaceSession({ t, onDeferred })
    await Promise.resolve()
    useUIStore.setState({ saving: true, dialogOpen: false })
    expect(await closing).toBe(false)
    expect(onDeferred).toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
  })

  it('invokes a late onClosed registered after the close succeeded but before cleanup', async () => {
    let calls = 0
    await closeWorkspaceSession({
      t,
      onClosed: () => {
        void closeWorkspaceSession({
          t,
          onClosed: () => {
            calls++
          },
        })
      },
    })
    await vi.waitFor(() => expect(calls).toBe(1))
  })

  it('defers when the store refuses the close after the prompt', async () => {
    vi.mocked(confirmAndDiscardDirtyTabs).mockImplementationOnce(async () => {
      useUIStore.setState({ saving: true })
      return true
    })
    const closeSpy = vi.spyOn(useUIStore.getState(), 'closeWorkspace').mockReturnValueOnce(false)
    const onDeferred = vi.fn()
    try {
      expect(await closeWorkspaceSession({ t, onDeferred })).toBe(false)
    } finally {
      closeSpy.mockRestore()
    }
    expect(onDeferred).toHaveBeenCalled()
  })

  it('does not clear an externally reset close handle in finally', async () => {
    vi.mocked(confirmAndDiscardDirtyTabs).mockImplementationOnce(async () => {
      __resetCloseSessionForTests()
      return true
    })
    expect(await closeWorkspaceSession({ t })).toBe(true)
    expect(isCloseSessionPending()).toBe(false)
  })

  it('merges concurrent requests into one prompt and one allowQuit per callback', async () => {
    const finishConfirm = deferred<boolean>()
    confirm.mockImplementationOnce(() => finishConfirm.promise)
    useTabsStore.getState().openTab('doc', { title: 'doc.md' })
    useUIStore.getState().reportUnsavedBuffer('doc', '# dirty', 'doc.md')
    const firstDeferred = vi.fn()
    const secondDeferred = vi.fn()
    const secondClosed = vi.fn()
    const first = closeWorkspaceSession({ t, onDeferred: firstDeferred })
    const second = closeWorkspaceSession({
      t,
      onDeferred: secondDeferred,
      onClosed: secondClosed,
    })
    const third = closeWorkspaceSession({ t })
    expect(isCloseSessionPending()).toBe(true)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    finishConfirm.resolve(true)
    await Promise.all([first, second, third])
    expect(useTabsStore.getState().tabs).toEqual([])
    expect(secondClosed).toHaveBeenCalledTimes(1)
    expect(firstDeferred).toHaveBeenCalled()
    expect(secondDeferred).toHaveBeenCalled()
    expect(isCloseSessionPending()).toBe(false)
  })

  it('merges a clean-workspace double close into one prompt and one onClosed per adapter', async () => {
    // N9 requires merging even with no dirty content. A clean workspace never reaches the native
    // prompt, so gate confirmAndDiscardDirtyTabs itself to keep the first request in flight;
    // without the merge the second would run its own close and fire its own onClosed.
    const finishDiscard = deferred<boolean>()
    vi.mocked(confirmAndDiscardDirtyTabs).mockImplementationOnce(() => finishDiscard.promise)
    const firstDeferred = vi.fn()
    const secondDeferred = vi.fn()
    const firstClosed = vi.fn()
    const secondClosed = vi.fn()
    const first = closeWorkspaceSession({
      t,
      onDeferred: firstDeferred,
      onClosed: firstClosed,
      quitsWindow: true,
    })
    const second = closeWorkspaceSession({
      t,
      onDeferred: secondDeferred,
      onClosed: secondClosed,
      quitsWindow: true,
    })
    expect(isCloseSessionPending()).toBe(true)
    await vi.waitFor(() => expect(confirmAndDiscardDirtyTabs).toHaveBeenCalledTimes(1))
    finishDiscard.resolve(true)
    await Promise.all([first, second])

    expect(confirmAndDiscardDirtyTabs).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
    expect(firstClosed).toHaveBeenCalledTimes(1)
    expect(secondClosed).toHaveBeenCalledTimes(1)
    expect(firstDeferred).toHaveBeenCalled()
    expect(secondDeferred).toHaveBeenCalled()
    expect(isWindowQuitting()).toBe(true)
    expect(isCloseSessionPending()).toBe(false)
  })

  it('absorbs a second close request while the first prompt is still open', async () => {
    const finishConfirm = deferred<boolean>()
    confirm.mockImplementationOnce(() => finishConfirm.promise)
    useTabsStore.getState().openTab('doc', { title: 'doc.md' })
    useUIStore.getState().reportUnsavedBuffer('doc', '# kept', 'doc.md')
    const firstDeferred = vi.fn()
    const secondDeferred = vi.fn()
    const secondClosed = vi.fn()
    const first = closeWorkspaceSession({ t, onDeferred: firstDeferred })
    const second = closeWorkspaceSession({
      t,
      onDeferred: secondDeferred,
      onClosed: secondClosed,
    })
    expect(isCloseSessionPending()).toBe(true)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    finishConfirm.resolve(false)
    await Promise.all([first, second])
    // Merging means the second request joins the SAME prompt. Cancel vetoes the close, so it must
    // neither re-ask nor report a close to its adapter (the main-process `allowQuit`).
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(secondClosed).not.toHaveBeenCalled()
    expect(firstDeferred).toHaveBeenCalled()
    expect(secondDeferred).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().unsavedBuffers['doc']?.content).toBe('# kept')
    expect(isCloseSessionPending()).toBe(false)
  })

  it('runs a late onClosed immediately when the close already succeeded', async () => {
    await closeWorkspaceSession({ t })
    const late = vi.fn()
    expect(await closeWorkspaceSession({ t, onClosed: late })).toBe(true)
    expect(late).toHaveBeenCalledTimes(1)
  })

  it('does not allowQuit before the root teardown settles', async () => {
    teardownDeferred = deferred()
    const onClosed = vi.fn()
    const closing = closeWorkspaceSession({ t, onClosed })
    await vi.waitFor(() => expect(window.api.documents.setWorkspaceRoot).toHaveBeenCalledWith(null))
    await Promise.resolve()
    expect(onClosed).not.toHaveBeenCalled()
    expect(isWorkspaceOperationPending()).toBe(true)
    teardownDeferred?.resolve()
    await closing
    expect(onClosed).toHaveBeenCalledTimes(1)
    expect(isWorkspaceOperationPending()).toBe(false)
  })

  it('keeps every draft when the lock flips while the dialog is open', async () => {
    useTabsStore.getState().openTab('doc', { title: 'doc.md' })
    useUIStore.getState().reportUnsavedBuffer('doc', '# draft', 'doc.md')
    confirm.mockImplementationOnce(async () => {
      useUIStore.setState({ saving: true })
      return true
    })
    const onDeferred = vi.fn()
    const onClosed = vi.fn()
    expect(await closeWorkspaceSession({ t, onDeferred, onClosed })).toBe(false)
    expect(useUIStore.getState().unsavedBuffers['doc']?.content).toBe('# draft')
    expect(onDeferred).toHaveBeenCalled()
    expect(onClosed).not.toHaveBeenCalled()
  })

  it('defers without a crash when the close core throws', async () => {
    vi.mocked(confirmAndDiscardDirtyTabs).mockRejectedValueOnce(new Error('dialog down'))
    const onDeferred = vi.fn()
    const onClosed = vi.fn()
    expect(await closeWorkspaceSession({ t, onDeferred, onClosed })).toBe(false)
    expect(onDeferred).toHaveBeenCalled()
    expect(onClosed).not.toHaveBeenCalled()
  })

  it('does not run onClosed when the user cancels', async () => {
    useTabsStore.getState().openTab('doc', { title: 'doc.md' })
    useUIStore.getState().reportUnsavedBuffer('doc', '# kept', 'doc.md')
    confirm.mockResolvedValueOnce(false)
    const onClosed = vi.fn()
    expect(await closeWorkspaceSession({ t, onClosed })).toBe(false)
    expect(onClosed).not.toHaveBeenCalled()
  })

  it('swallows a throwing onClosed callback so other callbacks still run', async () => {
    const first = vi.fn(() => {
      throw new Error('bad adapter')
    })
    const second = vi.fn()
    await closeWorkspaceSession({ t, onClosed: first })
    await closeWorkspaceSession({ t, onClosed: second })
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('latches the quitting state after a successful quit-close', async () => {
    // The window is about to be destroyed. A handoff that arrives in the meantime must not
    // rebuild tabs/root in it (N9), so the quit-close latches a sticky flag.
    expect(isWindowQuitting()).toBe(false)
    expect(await closeWorkspaceSession({ t, quitsWindow: true })).toBe(true)
    expect(isWindowQuitting()).toBe(true)
  })

  it('does not latch the quitting state when the close only closes the workspace', async () => {
    // "Close workspace" keeps the window alive: a later handoff may still arrive and must be
    // accepted, so the sticky quitting flag must not be set.
    expect(await closeWorkspaceSession({ t })).toBe(true)
    expect(isWindowQuitting()).toBe(false)
  })

  it('does not latch the quitting state when the quit-close is refused', async () => {
    useTabsStore.getState().openTab('doc', { title: 'doc.md' })
    useUIStore.getState().reportUnsavedBuffer('doc', '# kept', 'doc.md')
    confirm.mockResolvedValueOnce(false)
    expect(await closeWorkspaceSession({ t, quitsWindow: true })).toBe(false)
    expect(isWindowQuitting()).toBe(false)
  })

  it('latches the quitting state when a quit request joins an already-closed entry', async () => {
    // The owner completed a plain "close workspace" and is inside its success callbacks, so its
    // own latch branch already ran. A quit request joining here still means the window goes away:
    // it must latch before it calls allowQuit, or a late handoff could rebuild the workspace.
    let latchedWhenJoined: boolean | null = null
    await closeWorkspaceSession({
      t,
      onClosed: () => {
        void closeWorkspaceSession({ t, quitsWindow: true, onClosed: () => {} })
        latchedWhenJoined = isWindowQuitting()
      },
    })
    expect(latchedWhenJoined).toBe(true)
    expect(isWindowQuitting()).toBe(true)
  })
})
