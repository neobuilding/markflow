import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryObserver } from '@tanstack/react-query'
import { switchWorkspace } from './workspaceSwitch'
import { useUIStore } from '../store/ui'
import { useNavigationHistory } from '../store/navigationHistory'
import { useTabsStore } from '../store/tabs'
import { getHistory, seedHistory } from '../store/tabHistory'
import { isWorkspaceOperationPending } from './workspaceTransaction'
import { DOCS_KEY, queryClient } from './queryClient'
import '../i18n'

// The workspace switch is a TRANSACTION owned by one service: lock check → conditional unsaved
// guard → store/watcher swap → keep or close the active document → exactly one history entry.
// Every case below asserts the resulting STATE (active document, dirty flag, history) rather
// than "which method was called", so the test pins behaviour, not choreography.

// The document shape the store works with. `import` can legitimately resolve to null (the file
// vanished between picking it and importing it), so the mock's return type says so explicitly —
// otherwise TypeScript infers a non-nullable return and rejects the "import failed" cases.
type Doc = { id: string; filePath: string; title: string; memoryOnly: boolean }

const doc = (id: string, filePath: string, title = 'a'): Doc => ({
  id,
  filePath,
  title,
  memoryOnly: false,
})

const api = {
  documents: {
    get: vi.fn(async (id: string): Promise<Doc | null> => doc(id, 'C:/notes/sub/a.md')),
    setWorkspaceRoot: vi.fn(async (_root: string | null) => undefined),
    import: vi.fn(async (path: string): Promise<Doc | null> =>
      doc('imported', path, path.split('/').pop() ?? 'a'),
    ),
    importMany: vi.fn(async (_paths: string[]): Promise<Doc[]> => []),
    list: vi.fn(async (_root?: string): Promise<Doc[]> => []),
    listFolders: vi.fn(async (_root: string): Promise<string[]> => []),
    delete: vi.fn(async () => undefined),
  },
  files: {
    resolvePaths: vi.fn(
      async (_paths: string[]): Promise<{ directories: string[]; markdownFiles: string[] }> => ({
        directories: [],
        markdownFiles: [],
      }),
    ),
  },
  dialog: { confirm: vi.fn(async (_opts: { message: string }) => true) },
}

const history = () => useNavigationHistory.getState().entries
const paths = () => history().map((e) => e.path)

function captureFocusRequests(): { calls: () => number; stop: () => void } {
  const listener = vi.fn()
  document.addEventListener('editor:focus-request', listener)
  return {
    calls: () => listener.mock.calls.length,
    stop: () => document.removeEventListener('editor:focus-request', listener),
  }
}

describe('switchWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as unknown as { api: unknown }).api = api
    useUIStore.setState({
      activeDocumentId: null,
      activeDocumentTitle: null,
      workspaceRoot: null,
      dirty: false,
      isNewUnsaved: false,
      printing: false,
      exporting: false,
      exportOpen: false,
      saving: false,
      unsavedBuffers: {},
    })
    useNavigationHistory.getState().reset()
    useTabsStore.getState().reset()
    // Cache data is module-global; clearing per test keeps one case's seeded sidebar from
    // satisfying another case's prefetch assertion. Query defaults are NOT cleared by this call,
    // so every freeze must still be paired with restore() in the code under test.
    queryClient.clear()
    // Cache data is module-global; clearing per test keeps one case's seeded sidebar from
    // satisfying another case's prefetch assertion. Query defaults are NOT cleared by this call,
    // so every freeze must still be paired with restore() in the code under test.
    // mockReset (not just clearAllMocks) so a queued one-shot value from a previous case cannot
    // leak into this one.
    api.documents.get.mockReset()
    api.documents.get.mockImplementation(async (id: string) => doc(id, 'C:/notes/sub/a.md'))
    api.documents.import.mockReset()
    api.documents.import.mockImplementation(async (path: string) =>
      doc('imported', path, path.split('/').pop() ?? 'a'),
    )
    api.documents.importMany.mockReset()
    api.documents.importMany.mockImplementation(async () => [])
    api.documents.list.mockReset()
    api.documents.list.mockImplementation(async () => [])
    api.documents.listFolders.mockReset()
    api.documents.listFolders.mockImplementation(async () => [])
    api.files.resolvePaths.mockReset()
    api.files.resolvePaths.mockImplementation(async () => ({ directories: [], markdownFiles: [] }))
    api.dialog.confirm.mockReset()
    api.dialog.confirm.mockResolvedValue(true)
  })

  it('refuses to switch while a file transaction is locked', async () => {
    useUIStore.setState({ printing: true })
    await expect(switchWorkspace('C:/other')).resolves.toBe(false)
    expect(api.documents.setWorkspaceRoot).not.toHaveBeenCalled()
  })

  it('keeps the current document when it lives inside the new root', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)
    expect(api.documents.setWorkspaceRoot).toHaveBeenCalledWith('C:/notes')
    expect(api.documents.import).toHaveBeenCalledWith('C:/notes/sub/a.md')
    expect(useUIStore.getState().activeDocumentId).toBe('imported')
    expect(paths()).toEqual(['C:/notes/sub/a.md'])
    expect(history()[0].openMode).toBe('in-place')
  })

  it('closes the document and opens nothing when it is outside the new root', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    await expect(switchWorkspace('D:/other')).resolves.toBe(true)
    expect(api.documents.import).not.toHaveBeenCalled()
    expect(useUIStore.getState().activeDocumentId).toBeNull()
    expect(paths()).toEqual([])
  })

  it('imports every Markdown file under the new root so the sidebar can list them', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    api.files.resolvePaths.mockResolvedValueOnce({
      directories: ['D:/other'],
      markdownFiles: ['D:/other/alpha.md', 'D:/other/beta.md'],
    })

    await expect(switchWorkspace('D:/other')).resolves.toBe(true)

    // The swap clears the store and the watcher uses ignoreInitial: without this batch import the
    // new root stays empty, so the sidebar lists no files — and no folders either, because
    // document-less branches are hidden by default (ADR-0010).
    expect(api.files.resolvePaths).toHaveBeenCalledWith(['D:/other'])
    expect(api.documents.importMany).toHaveBeenCalledWith(['D:/other/alpha.md', 'D:/other/beta.md'])
    // F16: backfill is sidebar-only. No tab and no initial history for the new root's first file.
    expect(useTabsStore.getState().tabs).toEqual([])
    expect(api.documents.import).not.toHaveBeenCalled()
    expect(history()).toEqual([])
  })

  it('keeps the previous root on screen until the switch finishes importing', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    let finishResolvePaths!: (value: { directories: string[]; markdownFiles: string[] }) => void
    api.files.resolvePaths.mockImplementationOnce(
      () =>
        new Promise<{ directories: string[]; markdownFiles: string[] }>((resolve) => {
          finishResolvePaths = resolve
        }),
    )

    const switching = switchWorkspace('D:/other')
    try {
      await vi.waitFor(() => expect(api.files.resolvePaths).toHaveBeenCalled())
      expect(api.documents.setWorkspaceRoot).toHaveBeenCalledWith('D:/other')
      // The main root must move first (import prerequisite), but the renderer root must stay on
      // the old workspace until the replacement content is ready: mirroring it early makes the
      // sidebar render the new root's empty state for a frame.
      expect(useUIStore.getState().workspaceRoot).toBe('C:/notes/sub')
    } finally {
      // Always drain the gated operation: an abandoned promise would hold the global
      // workspace transaction queue and poison every later case.
      finishResolvePaths({ directories: ['D:/other'], markdownFiles: ['D:/other/alpha.md'] })
      await expect(switching).resolves.toBe(true)
    }
    expect(useUIStore.getState().workspaceRoot).toBe('D:/other')
  })

  it('seeds the new root sidebar queries before mirroring the UI root', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    const rootWhenListed: Array<string | null> = []
    const listed = doc('alpha', 'D:/seeded/alpha.md')
    api.documents.list.mockImplementation(async () => {
      rootWhenListed.push(useUIStore.getState().workspaceRoot)
      return [listed]
    })
    api.documents.listFolders.mockResolvedValueOnce(['D:/seeded'])

    await expect(switchWorkspace('D:/seeded')).resolves.toBe(true)

    // A new query key without cached data renders the sidebar's "Loading" branch for a frame.
    // The seed must land while the old root is still on screen, then the mirror can be atomic.
    expect(rootWhenListed).toEqual(['C:/notes/sub'])
    expect(queryClient.getQueryData([...DOCS_KEY, 'list', 'D:/seeded'])).toEqual([listed])
    expect(queryClient.getQueryData([...DOCS_KEY, 'dirs', 'D:/seeded'])).toEqual(['D:/seeded'])
    expect(useUIStore.getState().workspaceRoot).toBe('D:/seeded')
  })

  it('does not refetch the outgoing root sidebar query after the swap', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    const oldKey = [...DOCS_KEY, 'list', 'C:/notes/sub']
    const oldDocs = [doc('a', 'C:/notes/sub/a.md')]
    queryClient.setQueryData(oldKey, oldDocs)
    api.documents.list.mockImplementation(async () => [])
    // React Query only refetches ACTIVE queries on invalidateQueries. Subscribe an observer
    // for the outgoing key so the unit seam exercises the same mechanism as the Sidebar.
    const observer = new QueryObserver(queryClient, {
      queryKey: oldKey,
      queryFn: () => window.api.documents.list('C:/notes/sub'),
    })
    const unsubscribe = observer.subscribe(() => {})
    try {
      await expect(switchWorkspace('D:/other')).resolves.toBe(true)

      // Main's store now holds the new root, so a refetch of the still-mounted old key would
      // return [] and render the empty state for one frame before the mirror commits.
      expect(api.documents.list).not.toHaveBeenCalledWith('C:/notes/sub')
      expect(queryClient.getQueryData(oldKey)).toEqual(oldDocs)
    } finally {
      unsubscribe()
    }
  })

  it('keeps the previous root on screen until a multi-tab switch finishes importing', async () => {
    useTabsStore.getState().openTab('a', { tabId: 'keep-tab', title: 'a.md' })
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    let finishResolvePaths!: (value: { directories: string[]; markdownFiles: string[] }) => void
    api.files.resolvePaths.mockImplementationOnce(
      () =>
        new Promise<{ directories: string[]; markdownFiles: string[] }>((resolve) => {
          finishResolvePaths = resolve
        }),
    )

    const switching = switchWorkspace('D:/other')
    try {
      await vi.waitFor(() => expect(api.files.resolvePaths).toHaveBeenCalled())
      expect(api.documents.setWorkspaceRoot).toHaveBeenCalledWith('D:/other')
      // The multi-tab branch must follow the same deferred mirror as the legacy branch.
      expect(useUIStore.getState().workspaceRoot).toBe('C:/notes/sub')
    } finally {
      finishResolvePaths({ directories: ['D:/other'], markdownFiles: [] })
      await expect(switching).resolves.toBe(true)
    }
    expect(useUIStore.getState().workspaceRoot).toBe('D:/other')
  })

  it('restores the outgoing root mount refetch after a multi-tab switch mirrors the new root', async () => {
    useTabsStore.getState().openTab('a', { tabId: 'keep-tab', title: 'a.md' })
    const oldKey = [...DOCS_KEY, 'list', 'C:/notes/sub']
    queryClient.setQueryData(oldKey, [doc('a', 'C:/notes/sub/a.md')])
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })

    await expect(switchWorkspace('D:/other')).resolves.toBe(true)

    const queryFn = vi.fn(async () => [])
    const observer = new QueryObserver(queryClient, { queryKey: oldKey, queryFn, staleTime: 0 })
    const unsubscribe = observer.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(queryFn).toHaveBeenCalled())
    } finally {
      unsubscribe()
      queryClient.setQueryDefaults(oldKey, {})
    }
  })

  it('does not freeze the outgoing root when the unsaved switch prompt is cancelled', async () => {
    const oldKey = [...DOCS_KEY, 'list', 'C:/notes/sub']
    queryClient.setQueryData(oldKey, [doc('a', 'C:/notes/sub/a.md')])
    useUIStore.setState({
      activeDocumentId: 'a',
      workspaceRoot: 'C:/notes/sub',
      dirty: true,
      activeDocumentTitle: 'a.md',
    })
    api.dialog.confirm.mockResolvedValueOnce(false)

    await expect(switchWorkspace('D:/other')).resolves.toBe(false)

    const queryFn = vi.fn(async () => [])
    const observer = new QueryObserver(queryClient, { queryKey: oldKey, queryFn, staleTime: 0 })
    const unsubscribe = observer.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(queryFn).toHaveBeenCalled())
    } finally {
      unsubscribe()
      queryClient.setQueryDefaults(oldKey, {})
    }
  })

  it('seeds the new root sidebar queries before mirroring the UI root with tabs open', async () => {
    useTabsStore.getState().openTab('a', { tabId: 'keep-tab', title: 'a.md' })
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    const rootWhenListed: Array<string | null> = []
    const listed = doc('beta', 'D:/seeded/beta.md')
    api.documents.list.mockImplementation(async () => {
      rootWhenListed.push(useUIStore.getState().workspaceRoot)
      return [listed]
    })
    api.documents.listFolders.mockResolvedValueOnce(['D:/seeded'])

    await expect(switchWorkspace('D:/seeded')).resolves.toBe(true)

    expect(rootWhenListed).toEqual(['C:/notes/sub'])
    expect(queryClient.getQueryData([...DOCS_KEY, 'list', 'D:/seeded'])).toEqual([listed])
    expect(queryClient.getQueryData([...DOCS_KEY, 'dirs', 'D:/seeded'])).toEqual(['D:/seeded'])
  })

  it('does not import the opened target twice while back-filling the new root', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    api.files.resolvePaths.mockResolvedValueOnce({
      directories: ['D:/other'],
      markdownFiles: ['D:/other/alpha.md', 'D:/other/picked.md'],
    })

    await expect(
      switchWorkspace('D:/other', { openMode: 'external-switch', openPath: 'D:/other/picked.md' }),
    ).resolves.toBe(true)

    expect(api.documents.importMany).toHaveBeenCalledWith(['D:/other/alpha.md'])
    expect(api.documents.import).toHaveBeenCalledWith('D:/other/picked.md')
  })

  it('does not import the kept document twice while back-filling the new root', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    api.files.resolvePaths.mockResolvedValueOnce({
      directories: ['C:/notes'],
      markdownFiles: ['C:/notes/sub/a.md', 'C:/notes/sub/b.md'],
    })

    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)

    // The kept file is re-imported separately below to migrate its id and buffer, so the batch
    // import must skip it — otherwise one path would end up as two document rows.
    expect(api.documents.importMany).toHaveBeenCalledWith(['C:/notes/sub/b.md'])
    expect(api.documents.import).toHaveBeenCalledTimes(1)
    expect(api.documents.import).toHaveBeenCalledWith('C:/notes/sub/a.md')
    expect(useUIStore.getState().activeDocumentId).toBe('imported')
  })

  it('ignores files outside the new root while back-filling the sidebar', async () => {
    // resolvePaths is a defensive boundary: it must not be able to pull an unrelated file into
    // the fresh workspace just because it appeared in the batch.
    api.files.resolvePaths.mockResolvedValueOnce({
      directories: ['C:/notes'],
      markdownFiles: ['C:/notes/sub/a.md', 'D:/stray/outside.md'],
    })

    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)

    expect(api.documents.importMany).toHaveBeenCalledWith(['C:/notes/sub/a.md'])
  })

  it('excludes the target even when disk and link paths use different separators', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    // files:resolve-paths returns node:path.join() results (backslashes on Windows) while the
    // four-way dialog hands us a forward-slashed link path. Both name the same file.
    api.files.resolvePaths.mockResolvedValueOnce({
      directories: ['D:\\other'],
      markdownFiles: ['D:\\other\\alpha.md', 'D:\\other\\picked.md'],
    })

    await expect(switchWorkspace('D:/other', { openPath: 'D:/other/picked.md' })).resolves.toBe(
      true,
    )

    expect(api.documents.importMany).toHaveBeenCalledWith(['D:\\other\\alpha.md'])
    expect(api.documents.import).toHaveBeenCalledWith('D:/other/picked.md')
  })

  it('migrates the unsaved buffer to the re-imported document', async () => {
    useUIStore.setState({
      activeDocumentId: 'a',
      workspaceRoot: 'C:/notes/sub',
      dirty: true,
      unsavedBuffers: { a: { content: 'edited', revision: 1 } },
    })
    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)
    expect(useUIStore.getState().unsavedBuffers.imported?.content).toBe('edited')
    expect(useUIStore.getState().dirty).toBe(true)
  })

  it('replay mode reuses a tab, prunes out-of-root history and migrates the title draft', async () => {
    useTabsStore.getState().reset()
    const tabId = useTabsStore.getState().openTab('a', { title: 'a.md', tabId: 'keep-tab' })
    seedHistory(tabId, [{ path: 'C:/notes/sub/a.md' }, { path: 'D:/outside/b.md' }], 1)
    useUIStore.setState({
      activeDocumentId: 'a',
      workspaceRoot: 'C:/notes/sub',
      dirty: true,
      unsavedBuffers: { a: { content: 'edited', title: 'a*.md', revision: 1 } },
    })
    await expect(
      switchWorkspace('C:/notes', { replayTabId: tabId, openPath: 'C:/notes/picked.md' }),
    ).resolves.toBe(true)
    // The replay tab's document was replaced, not duplicated.
    expect(useTabsStore.getState().tabs).toHaveLength(1)
    expect(useTabsStore.getState().tabs[0].documentId).toBe('imported')
  })

  it('replay without openPath reuses the initiating tab for the kept document', async () => {
    useTabsStore.getState().reset()
    const tabId = useTabsStore.getState().openTab('a', { title: 'a.md', tabId: 'keep-tab' })
    useUIStore.setState({
      activeDocumentId: 'a',
      workspaceRoot: 'C:/notes/sub',
      dirty: false,
      unsavedBuffers: {},
    })
    await expect(switchWorkspace('C:/notes', { replayTabId: tabId })).resolves.toBe(true)
    expect(useTabsStore.getState().tabs).toHaveLength(1)
  })

  it('keeps an edit made while the document lookup is in flight', async () => {
    // reportUnsavedBuffer replaces the whole `unsavedBuffers` object, so a snapshot taken
    // before the first await would migrate the pre-keystroke content and lose the last edit.
    useUIStore.setState({
      activeDocumentId: 'a',
      workspaceRoot: 'C:/notes/sub',
      dirty: true,
      unsavedBuffers: { a: { content: 'before', revision: 1 } },
    })
    let resolveGet: ((value: Doc) => void) | undefined
    api.documents.get.mockReturnValueOnce(
      new Promise<Doc>((resolve) => {
        resolveGet = resolve
      }),
    )
    const switching = switchWorkspace('C:/notes')
    useUIStore.getState().reportUnsavedBuffer('a', 'after')
    resolveGet!(doc('a', 'C:/notes/sub/a.md'))
    await expect(switching).resolves.toBe(true)

    expect(useUIStore.getState().unsavedBuffers.imported?.content).toBe('after')
  })

  it('does not prompt when the document is kept (nothing is lost)', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub', dirty: true })
    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)
    expect(api.dialog.confirm).not.toHaveBeenCalled()
  })

  it('prompts with the FILE guard and restores editor focus on Keep editing', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub', dirty: true })
    api.dialog.confirm.mockResolvedValueOnce(false)
    const focus = captureFocusRequests()
    try {
      await expect(switchWorkspace('D:/other')).resolves.toBe(false)
    } finally {
      focus.stop()
    }
    // ADR-0038 §3.2 decision 6 / ADR-0039 §3.2: one file guard, no second workspace prompt.
    const message = api.dialog.confirm.mock.calls[0][0].message
    expect(message).toContain('switch files?')
    expect(message).not.toContain('new workspace')
    expect(focus.calls()).toBe(1) // ADR-0023 decision 9: "keep editing" returns focus to the editor
    expect(api.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(api.documents.setWorkspaceRoot).not.toHaveBeenCalled()
    expect(useUIStore.getState().activeDocumentId).toBe('a')
  })

  it('closes the document before replacing the workspace', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    let activeIdAtSwap: string | null = 'not-yet-called'
    api.documents.setWorkspaceRoot.mockImplementationOnce(async () => {
      activeIdAtSwap = useUIStore.getState().activeDocumentId
    })
    await expect(switchWorkspace('D:/other')).resolves.toBe(true)
    expect(activeIdAtSwap).toBeNull() // ADR-0038 §3.2 decision 6: close document first
  })

  it('clears the dirty flag when the discarded document is closed', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub', dirty: true })
    api.dialog.confirm.mockResolvedValueOnce(true)
    await expect(switchWorkspace('D:/other')).resolves.toBe(true)
    // The edits were discarded with the document, so the next guard must not ask again.
    expect(useUIStore.getState().dirty).toBe(false)
  })

  it('opens the requested file when the caller names one (the switch-workspace exit)', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    await expect(
      switchWorkspace('D:/other', { openMode: 'external-switch', openPath: 'D:/other/picked.md' }),
    ).resolves.toBe(true)
    expect(api.documents.setWorkspaceRoot).toHaveBeenCalledWith('D:/other')
    expect(api.documents.import).toHaveBeenCalledWith('D:/other/picked.md')
    expect(useUIStore.getState().activeDocumentId).toBe('imported')
    // The history records the file the user picked, with the mode that replays it.
    expect(paths()).toEqual(['D:/other/picked.md'])
    expect(history()[0].openMode).toBe('external-switch')
    expect(history()[0].replayRoot).toBe('D:/other')
  })

  it('defaults the tab-path replayRoot to the new root for an external switch', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes' })
    useTabsStore.getState().openTab('a', { tabId: 'a', title: 'a' })
    await expect(
      switchWorkspace('D:/other', { openMode: 'external-switch', openPath: 'D:/other/picked.md' }),
    ).resolves.toBe(true)
    expect(history()[0]).toMatchObject({ openMode: 'external-switch', replayRoot: 'D:/other' })
  })

  it('records an explicit replayRoot when the caller supplies one', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes' })
    await expect(
      switchWorkspace('D:/other', {
        openMode: 'external-switch',
        openPath: 'D:/other/picked.md',
        replayRoot: 'D:/custom',
      }),
    ).resolves.toBe(true)
    expect(history()[0].replayRoot).toBe('D:/custom')
  })

  it('closes the previous document when a target file is named', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub', dirty: true })
    api.dialog.confirm.mockResolvedValueOnce(true)
    await expect(
      switchWorkspace('D:/other', { openMode: 'external-switch', openPath: 'D:/other/picked.md' }),
    ).resolves.toBe(true)
    // The current document IS being closed, so the unsaved guard must have run and the dirty
    // flag must not survive the swap.
    expect(api.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().dirty).toBe(false)
  })

  it('closes everything when the requested file cannot be imported', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    api.documents.import.mockResolvedValueOnce(null)
    await expect(
      switchWorkspace('D:/other', { openMode: 'external-switch', openPath: 'D:/other/picked.md' }),
    ).resolves.toBe(true)
    expect(useUIStore.getState().activeDocumentId).toBeNull()
    expect(paths()).toEqual([])
  })

  it('closes everything when the kept document cannot be re-imported', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    api.documents.import.mockResolvedValueOnce(null)
    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)
    expect(useUIStore.getState().activeDocumentId).toBeNull()
    expect(paths()).toEqual([])
  })

  it('records no history entry while replaying an existing one', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes/sub' })
    await expect(
      switchWorkspace('D:/other', {
        openMode: 'external-switch',
        openPath: 'D:/other/picked.md',
        record: false,
      }),
    ).resolves.toBe(true)
    expect(paths()).toEqual([])
    expect(useUIStore.getState().activeDocumentId).toBe('imported')
  })

  it('ignores a memory-only draft as the document to keep', async () => {
    // A draft has no file on disk, so it can never survive a workspace swap.
    api.documents.get.mockResolvedValueOnce({
      id: 'draft',
      filePath: '',
      title: 'draft',
      memoryOnly: true,
    })
    useUIStore.setState({ activeDocumentId: 'draft', workspaceRoot: 'C:/notes/sub' })
    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)
    expect(api.documents.import).not.toHaveBeenCalled()
    expect(useUIStore.getState().activeDocumentId).toBeNull()
  })

  it('switches with no active document at all', async () => {
    await expect(switchWorkspace('D:/other')).resolves.toBe(true)
    expect(api.documents.setWorkspaceRoot).toHaveBeenCalledWith('D:/other')
    expect(useUIStore.getState().activeDocumentId).toBeNull()
  })

  it('ADR-0040: migrates every kept tab, closes out-of-root tabs after ONE aggregate prompt', async () => {
    api.documents.get.mockImplementation(async (id: string) =>
      doc(id, id === 'c' ? 'D:/outside/c.md' : `C:/notes/${id}.md`, id),
    )
    api.documents.import.mockImplementation(async (path: string) => ({
      id: `new-${path}`,
      filePath: path,
      title: path,
      memoryOnly: false,
    }))
    api.files.resolvePaths.mockResolvedValueOnce({
      directories: [],
      markdownFiles: ['C:/notes/a.md', 'C:/notes/b.md', 'C:/notes/other.md'],
    })
    const tabs = useTabsStore.getState()
    const a = tabs.openTab('a', { tabId: 'a', title: 'a' })
    tabs.openTab('b', { tabId: 'b', title: 'b', activate: false })
    tabs.openTab('c', { tabId: 'c', title: 'c', activate: false })
    useUIStore.getState().reportUnsavedBuffer('a', 'draft-a', 'A edited')
    useUIStore.getState().reportUnsavedBuffer('c', 'draft-c', 'C edited')
    seedHistory(a, [{ path: 'C:/notes/a.md' }, { path: 'D:/outside/old.md' }], 1)

    await expect(switchWorkspace('C:/notes', { record: false })).resolves.toBe(true)

    expect(api.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().unsavedBuffers['new-C:/notes/a.md']?.content).toBe('draft-a')
    expect(useUIStore.getState().unsavedBuffers['new-C:/notes/a.md']?.title).toBe('A edited')
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(['a', 'b'])
    expect(useTabsStore.getState().tabs[0].documentId).toBe('new-C:/notes/a.md')
    expect(useTabsStore.getState().tabs[0].title).toBe('C:/notes/a.md')
    // The out-of-root in-place entry was pruned from the surviving tab's stack.
    expect(
      getHistory('a')
        ?.getState()
        .entries.map((e: { path: string }) => e.path),
    ).toEqual(['C:/notes/a.md'])
    expect(api.documents.importMany).toHaveBeenCalledWith(['C:/notes/other.md'])
  })

  it('records an ordinary root switch as in-place without a replayRoot', async () => {
    useUIStore.setState({ activeDocumentId: 'a', workspaceRoot: 'C:/notes' })
    useTabsStore.getState().openTab('a', { tabId: 'a', title: 'a' })
    await expect(
      switchWorkspace('C:/notes/sub', { openPath: 'C:/notes/sub/picked.md' }),
    ).resolves.toBe(true)
    expect(history()[0]).toMatchObject({ openMode: 'in-place', path: 'C:/notes/sub/picked.md' })
    expect(history()[0].replayRoot).toBeUndefined()
  })

  it('ADR-0040: vetoing the aggregate prompt leaves every tab and draft intact', async () => {
    api.documents.get.mockImplementation(async (id: string) => doc(id, `C:/notes/${id}.md`, id))
    api.dialog.confirm.mockResolvedValueOnce(false)
    const tabs = useTabsStore.getState()
    tabs.openTab('a', { tabId: 'a' })
    tabs.openTab('b', { tabId: 'b', activate: false, title: 'B' })
    useUIStore.getState().reportUnsavedBuffer('b', 'draft-b')

    await expect(switchWorkspace('D:/other')).resolves.toBe(false)
    expect(useTabsStore.getState().tabs).toHaveLength(2)
    expect(useUIStore.getState().unsavedBuffers['b']?.content).toBe('draft-b')
    expect(api.documents.setWorkspaceRoot).not.toHaveBeenCalled()
  })

  it('ADR-0040: refuses the switch when a capability lock flips while the aggregate prompt is up', async () => {
    // ADR-0040 §3.7: a lock (save / export / printing) that flips while the native prompt is up
    // must keep every draft. The switch closes the out-of-root tabs after that prompt, so it has
    // to re-check the lock — otherwise the edits would be discarded on top of a running save.
    api.documents.get.mockImplementation(async (id: string) =>
      doc(id, id === 'c' ? 'D:/outside/c.md' : `C:/notes/${id}.md`, id),
    )
    api.dialog.confirm.mockImplementationOnce(async () => {
      useUIStore.setState({ saving: true })
      return true
    })
    const tabs = useTabsStore.getState()
    tabs.openTab('a', { tabId: 'a', title: 'a' })
    tabs.openTab('b', { tabId: 'b', title: 'b', activate: false })
    tabs.openTab('c', { tabId: 'c', title: 'c', activate: false })
    useUIStore.getState().reportUnsavedBuffer('c', 'draft-c')

    await expect(switchWorkspace('C:/notes', { record: false })).resolves.toBe(false)

    expect(api.documents.setWorkspaceRoot).not.toHaveBeenCalled()
    expect(useTabsStore.getState().tabs).toHaveLength(3)
    expect(useUIStore.getState().unsavedBuffers['c']?.content).toBe('draft-c')
  })

  it('ADR-0040: a kept tab whose re-import fails is closed with its buffer', async () => {
    api.documents.get.mockImplementation(async (id: string) => doc(id, 'C:/notes/a.md', id))
    api.documents.import.mockResolvedValueOnce(null)
    useTabsStore.getState().openTab('a', { tabId: 'a' })
    useUIStore.getState().reportUnsavedBuffer('a', 'draft')

    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)
    expect(useTabsStore.getState().tabs).toHaveLength(0)
    expect(useUIStore.getState().unsavedBuffers['a']).toBeUndefined()
  })

  it('ADR-0040/0042: replay target replaces its tab; a failed target import keeps the tab as anchor', async () => {
    api.documents.get.mockImplementation(async (id: string) => doc(id, 'C:/notes/a.md', id))
    api.documents.import.mockResolvedValueOnce(null)
    useTabsStore.getState().openTab('a', { tabId: 'a' })

    await expect(
      switchWorkspace('D:/other', { openPath: 'D:/other/picked.md', replayTabId: 'a' }),
    ).resolves.toBe(true)
    // The replay tab remains as the Back/Forward anchor even when the target import fails.
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(['a'])
    // ADR-0042: the global stack records the still-open anchor document.
    expect(paths()).toEqual(['C:/notes/a.md'])
  })

  it('ADR-0040: memory-only tabs close, out-of-root backfill is skipped, and record:false suppresses history', async () => {
    api.documents.get.mockImplementation(async (id: string) =>
      id === 'draft'
        ? { id, filePath: '', title: 'draft', memoryOnly: true }
        : doc(id, 'C:/notes/a.md', id),
    )
    api.documents.import.mockImplementation(async (path: string) => ({
      id: `new-${path}`,
      filePath: path,
      title: path,
      memoryOnly: false,
    }))
    api.files.resolvePaths.mockResolvedValueOnce({
      directories: [],
      markdownFiles: ['C:/notes/a.md', 'D:/outside/extra.md'],
    })
    const tabs = useTabsStore.getState()
    tabs.openTab('draft', { tabId: 'draft', title: 'draft' })
    tabs.openTab('a', { tabId: 'a', title: 'a', activate: false })
    useUIStore.getState().reportUnsavedBuffer('a', 'draft-a')

    await expect(
      switchWorkspace('C:/notes', { openPath: 'C:/notes/target.md', record: false }),
    ).resolves.toBe(true)

    expect(api.documents.importMany).toHaveBeenCalledWith([])
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(['a', expect.any(String)])
    expect(paths()).toEqual([])
  })

  it('ADR-0040: replay target reuses its existing tab', async () => {
    api.documents.get.mockImplementation(async (id: string) => doc(id, 'C:/notes/a.md', id))
    api.documents.import.mockImplementation(async (path: string) => ({
      id: `new-${path}`,
      filePath: path,
      title: path,
      memoryOnly: false,
    }))
    useTabsStore.getState().openTab('a', { tabId: 'a' })
    seedHistory('a', [{ path: 'C:/notes/a.md', tabId: 'a' }], 0)
    // The link-driven decision marks the source entry before the swap (workspaceExternalDecision);
    // mirror that here so the source survives pruneOutOfRoot like it does in production.
    useNavigationHistory.getState().markCurrentEntryForSwitch('C:/notes', 'a')
    useUIStore.setState({ editorSelection: { start: 4, end: 9 } })

    await expect(
      switchWorkspace('D:/other', {
        openMode: 'external-switch',
        openPath: 'D:/other/picked.md',
        replayTabId: 'a',
      }),
    ).resolves.toBe(true)
    expect(useTabsStore.getState().tabs).toHaveLength(1)
    expect(useTabsStore.getState().tabs[0].id).toBe('a')
    expect(useTabsStore.getState().tabs[0].documentId).toBe('new-D:/other/picked.md')
    // ADR-0042 §2/§5: the switch captured the editor position into the SOURCE entry, and the
    // target entry names the tab that DISPLAYS it — the replay target, not the pre-swap snapshot.
    expect(history()[0]).toMatchObject({
      path: 'C:/notes/a.md',
      position: { start: 4, end: 9 },
    })
    expect(history()[1]).toMatchObject({
      path: 'D:/other/picked.md',
      replayRoot: 'D:/other',
      tabId: 'a',
    })
  })

  it('ADR-0042: replay activates the recorded tab even when it was in the background', async () => {
    // Both tabs survive the swap; only an EXPLICIT replay activation can move focus from b to a.
    api.documents.get.mockImplementation(async (id: string) => doc(id, `C:/notes/${id}.md`, id))
    api.documents.import.mockImplementation(async (path: string) => ({
      id: `new-${path}`,
      filePath: path,
      title: path,
      memoryOnly: false,
    }))
    useTabsStore.getState().openTab('a', { tabId: 'a', activate: false })
    useTabsStore.getState().openTab('b', { tabId: 'b' })

    await expect(
      switchWorkspace('C:/notes', {
        openMode: 'external-switch',
        openPath: 'C:/notes/picked.md',
        replayTabId: 'a',
        record: false,
      }),
    ).resolves.toBe(true)

    expect(useTabsStore.getState().activeTabId).toBe('a')
    expect(useUIStore.getState().activeDocumentId).toBe('new-C:/notes/picked.md')
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(['a', 'b'])
    expect(paths()).toEqual([])
  })

  it('activates a surviving tab when the active out-of-root tab is removed', async () => {
    api.documents.get.mockImplementation(async (id: string) =>
      doc(id, id === 'out' ? 'D:/old/out.md' : 'C:/notes/keep.md', id),
    )
    api.documents.import.mockImplementation(async (path: string) => ({
      id: `new-${path}`,
      filePath: path,
      title: path,
      memoryOnly: false,
    }))
    useTabsStore.getState().openTab('keep', { tabId: 'keep', activate: false })
    useTabsStore.getState().openTab('out', { tabId: 'out' })

    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)

    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(['keep'])
    expect(useTabsStore.getState().activeTabId).toBe('keep')
    expect(useUIStore.getState().activeDocumentId).toBe('new-C:/notes/keep.md')
  })

  it('activates the RIGHT neighbour when the removed active tab sits between two kept tabs', async () => {
    // Same fallback policy as closing a tab: right first, then left (tabList.neighbourAfterRemove).
    api.documents.get.mockImplementation(async (id: string) =>
      doc(id, id === 'out' ? 'D:/old/out.md' : `C:/notes/${id}.md`, id),
    )
    api.documents.import.mockImplementation(async (path: string) => ({
      id: `new-${path}`,
      filePath: path,
      title: path,
      memoryOnly: false,
    }))
    useTabsStore.getState().openTab('left', { tabId: 'left', activate: false })
    useTabsStore.getState().openTab('out', { tabId: 'out' })
    useTabsStore.getState().openTab('right', { tabId: 'right', activate: false })
    useTabsStore.getState().activateTab('out')

    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)

    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(['left', 'right'])
    expect(useTabsStore.getState().activeTabId).toBe('right')
  })

  it('activates the first SURVIVING neighbour when the immediate right neighbour is also removed', async () => {
    // [left(kept), active(out), right-also(out)] — the immediate right neighbour is removed too.
    // A stale neighbour id must never leave the tab strip with no active tab; fall through to
    // a surviving tab (right-first among survivors, then left).
    api.documents.get.mockImplementation(async (id: string) =>
      doc(id, id === 'left' ? 'C:/notes/keep.md' : 'D:/old/out.md', id),
    )
    api.documents.import.mockImplementation(async (path: string) => ({
      id: `new-${path}`,
      filePath: path,
      title: path,
      memoryOnly: false,
    }))
    useTabsStore.getState().openTab('left', { tabId: 'left', activate: false })
    useTabsStore.getState().openTab('out', { tabId: 'out' })
    useTabsStore.getState().openTab('right-also', { tabId: 'right-also', activate: false })
    useTabsStore.getState().activateTab('out')

    await expect(switchWorkspace('C:/notes')).resolves.toBe(true)

    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual(['left'])
    expect(useTabsStore.getState().activeTabId).toBe('left')
  })

  it('ADR-0040: a buffer without a title falls back to the tab title, then the imported title', async () => {
    api.documents.get.mockImplementation(async (id: string) => doc(id, 'C:/notes/a.md', id))
    api.documents.import.mockImplementation(async (path: string) => ({
      id: `new-${path}`,
      filePath: path,
      title: path,
      memoryOnly: false,
    }))
    useTabsStore.getState().openTab('a', { tabId: 'a', title: '' })
    useUIStore.getState().reportUnsavedBuffer('a', 'draft')

    await expect(switchWorkspace('C:/notes', { record: false })).resolves.toBe(true)
    expect(useUIStore.getState().unsavedBuffers['new-C:/notes/a.md']?.title).toBe('C:/notes/a.md')
  })

  it('F16: an explicit targetPath opens its tab even in an empty legacy workspace', async () => {
    api.documents.import.mockImplementation(async (path: string) => doc('imported', path))
    await expect(switchWorkspace('D:/other', { openPath: 'D:/other/picked.md' })).resolves.toBe(
      true,
    )
    const tabs = useTabsStore.getState().tabs
    expect(tabs).toHaveLength(1)
    expect(tabs[0].documentId).toBe('imported')
    expect(paths()).toEqual(['D:/other/picked.md'])
    // The explicit target is a document navigation, so its entry must carry a real tab id.
    expect(history()[0].tabId).toBe(tabs[0].id)
  })

  it('ADR-0040: target navigation with no active tab uses the default history stack', async () => {
    api.documents.get.mockImplementation(async (id: string) => doc(id, 'D:/outside/a.md', id))
    api.documents.import.mockImplementation(async (path: string) => doc('imported-target', path))
    useTabsStore.getState().openTab('a', { tabId: 'a', activate: false })

    await expect(switchWorkspace('D:/outside', { openPath: 'D:/outside/picked.md' })).resolves.toBe(
      true,
    )
    expect(paths()).toEqual(['D:/outside/picked.md'])
    expect(useNavigationHistory.getState().entries).toHaveLength(1)
  })

  it('ADR-0040: no active tab after migration produces no history entry', async () => {
    api.documents.get.mockImplementation(async (id: string) => doc(id, 'D:/outside/a.md', id))
    useTabsStore.getState().openTab('a', { tabId: 'a' })

    await expect(switchWorkspace('C:/notes', { openMode: 'external-switch' })).resolves.toBe(true)
    expect(paths()).toEqual([])
  })

  it('F14: holds the workspace transaction across every IPC await', async () => {
    useTabsStore.getState().openTab('a', { tabId: 'a' })
    let finishGet!: (value: Doc) => void
    api.documents.get.mockImplementationOnce(
      () => new Promise<Doc>((resolve) => (finishGet = resolve)),
    )
    const switching = switchWorkspace('C:/notes')
    expect(isWorkspaceOperationPending()).toBe(true)
    await vi.waitFor(() => expect(finishGet).toBeTypeOf('function'))
    finishGet(doc('a', 'C:/notes/sub/a.md'))
    await switching
    expect(isWorkspaceOperationPending()).toBe(false)
  })

  it('F14: refuses a switch whose lock flips while an unrelated dialog closes', async () => {
    useUIStore.setState({ dialogOpen: true })
    const switching = switchWorkspace('C:/notes')
    await Promise.resolve()
    useUIStore.setState({ saving: true, dialogOpen: false })
    await expect(switching).resolves.toBe(false)
    expect(api.documents.get).not.toHaveBeenCalled()
    useUIStore.setState({ saving: false })
  })

  it('F14: releases the transaction on Cancel, IPC failure and capability-lock refusal', async () => {
    useUIStore.setState({ printing: true })
    await expect(switchWorkspace('C:/notes')).resolves.toBe(false)
    expect(isWorkspaceOperationPending()).toBe(false)

    useUIStore.setState({ printing: false })
    useTabsStore.getState().openTab('a', { tabId: 'a' })
    useUIStore.getState().reportUnsavedBuffer('a', '# dirty', 'a.md')
    api.dialog.confirm.mockResolvedValueOnce(false)
    await expect(switchWorkspace('D:/outside')).resolves.toBe(false)
    expect(isWorkspaceOperationPending()).toBe(false)

    useTabsStore.getState().reset()
    api.documents.setWorkspaceRoot.mockRejectedValueOnce(new Error('ipc down'))
    await expect(switchWorkspace('C:/notes')).rejects.toThrow('ipc down')
    expect(isWorkspaceOperationPending()).toBe(false)
    api.documents.setWorkspaceRoot.mockReset()
    api.documents.setWorkspaceRoot.mockResolvedValue(undefined)
  })
})
