import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Document } from '../types'
import {
  useDocuments,
  useDocument,
  useCreateDocument,
  useUpdateDocument,
  useDeleteDocument,
  useSaveDocumentAs,
  useReloadDocument,
  useSetEncoding,
  useFileStat,
  useImportDocument,
  useImportDocuments,
  useOpenPaths,
  useOpenFolder,
  useHasMemoryOnlyDraft,
  createDraft,
} from './useDocuments'
import { useUIStore } from '../store/ui'
import { useTabsStore } from '../store/tabs'
import { useNavigationHistory } from '../store/navigationHistory'
import {
  isWorkspaceOperationPending,
  __resetWorkspaceTransactionForTests,
} from '../lib/workspaceTransaction'

// Initialise i18next: without it `t()` (used by the open-path dialogs) returns undefined.
import '../i18n'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function wrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  )
}

const doc = (id: string): Document => ({
  id,
  title: `Doc ${id}`,
  folderPath: '/docs',
  filePath: `/docs/${id}.md`,
  content: 'body',
  wordCount: 1,
  encoding: 'utf-8',
  encodingConfidence: 1,
  createdAt: 1,
  updatedAt: 1,
})

// A document that really lives at `filePath`: the imported document's path is the path that was
// imported, which is what the open core matches a named file against.
const docAt = (filePath: string): Document => ({
  ...doc(filePath),
  id: `doc:${filePath}`,
  filePath,
  title: filePath,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const api = {
  documents: {
    list: vi.fn(async () => [doc('1')]),
    get: vi.fn(async (id: string) => doc(id)),
    create: vi.fn(async (args: unknown) => ({ id: 'new', ...(args as object) })),
    update: vi.fn(async (_id: string, _u: unknown): Promise<Document | null> => doc('1')),
    delete: vi.fn(async () => undefined),
    saveAs: vi.fn(async (_id: string, _p: string, _u: unknown): Promise<Document | null> =>
      doc('1'),
    ),
    reload: vi.fn(async (_id: string): Promise<Document | null> => doc('1')),
    setEncoding: vi.fn(async (_id: string, _e: string): Promise<Document | null> => doc('1')),
    stat: vi.fn(async () => ({ size: 1, created: 1, modified: 1 })),
    import: vi.fn(async (_p: string): Promise<Document | null> => doc('imp')),
    importMany: vi.fn(async (paths: string[]) => paths.map((p) => docAt(p))),
    // Opening REPLACES the workspace (ADR-0023): one root, set in one call.
    setWorkspaceRoot: vi.fn(async (_root: string | null) => undefined),
  },
  files: {
    // The handler also reports the files the user NAMED (`explicitFiles`); the default stub names
    // none, so a test that opens a directory must not get a tab by accident.
    resolvePaths: vi.fn(async (paths: string[]) => ({
      directories: paths,
      markdownFiles: paths,
      explicitFiles: [] as string[],
    })),
  },
  dialog: {
    // Used when several unrelated directories cannot converge on one root (D15), and to name
    // the new root when they DO converge. Wide mock type so tests can inspect the arguments.
    confirm: vi.fn(async () => true) as unknown as ReturnType<typeof vi.fn>,
  },
}

// Most open tests exercise directory handling: they name no file, so the real handler returns an
// empty `explicitFiles`. Defaulting it here keeps each stub focused on the data it varies while
// preserving the full bridge response shape (the F16 cases pass their own `explicitFiles`).
const resolvePathsOnce = (value: {
  directories: string[]
  markdownFiles: string[]
  explicitFiles?: string[]
}) =>
  api.files.resolvePaths.mockResolvedValueOnce({
    ...value,
    explicitFiles: value.explicitFiles ?? [],
  })

beforeEach(() => {
  vi.clearAllMocks()
  ;(window as unknown as { api: unknown }).api = api
  useUIStore.getState().setWorkspaceRoot(null)
  useUIStore.getState().setActiveDocumentId(null)
  useTabsStore.getState().reset()
  __resetWorkspaceTransactionForTests()
})

describe('useDocuments — list query', () => {
  it('lists documents for an explicit folder', async () => {
    const { result } = renderHook(() => useDocuments('/docs'), { wrapper: wrapper() })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(api.documents.list).toHaveBeenCalledWith('/docs')
  })

  it('lists documents for the default (empty) folder when none is given', async () => {
    const { result } = renderHook(() => useDocuments(), { wrapper: wrapper() })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(api.documents.list).toHaveBeenCalledWith(undefined)
  })
})

describe('useDocument — detail query', () => {
  it('does not query when id is null (enabled false)', async () => {
    const { result } = renderHook(() => useDocument(null), { wrapper: wrapper() })
    expect(result.current.fetchStatus).toBe('idle')
    expect(api.documents.get).not.toHaveBeenCalled()
  })

  it('queries the detail when id is provided', async () => {
    const { result } = renderHook(() => useDocument('7'), { wrapper: wrapper() })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(api.documents.get).toHaveBeenCalledWith('7')
  })
})

describe('useCreateDocument — folder fallback', () => {
  it('falls back to undefined folderPath when workspaceRoot is null and no folderPath is given', async () => {
    const { result } = renderHook(() => useCreateDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync({ title: 'X' })
    })
    const call = api.documents.create.mock.calls[0][0] as {
      folderPath?: string
      memoryOnly?: boolean
    }
    expect(call.folderPath).toBeUndefined()
    expect(call.memoryOnly).toBe(true) // default draft is memory-only
  })

  it('uses workspaceRoot (absolute) when no folderPath is supplied and a folder is open', async () => {
    useUIStore.getState().setWorkspaceRoot('/opened/folder')
    const { result } = renderHook(() => useCreateDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync({ title: 'X' })
    })
    expect((api.documents.create.mock.calls[0][0] as { folderPath?: string }).folderPath).toBe(
      '/opened/folder',
    )
  })

  it('prefers an explicit folderPath over workspaceRoot', async () => {
    useUIStore.getState().setWorkspaceRoot('/opened/folder')
    const { result } = renderHook(() => useCreateDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync({ title: 'X', folderPath: '/explicit/path' })
    })
    expect((api.documents.create.mock.calls[0][0] as { folderPath?: string }).folderPath).toBe(
      '/explicit/path',
    )
  })

  it('honors an explicit memoryOnly: false (not coerced to true)', async () => {
    const { result } = renderHook(() => useCreateDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync({ title: 'X', memoryOnly: false })
    })
    expect((api.documents.create.mock.calls[0][0] as { memoryOnly?: boolean }).memoryOnly).toBe(
      false,
    )
  })
})

describe('useUpdateDocument', () => {
  it('updates and refreshes the detail + list caches on success', async () => {
    const spy = vi.spyOn(QueryClient.prototype, 'invalidateQueries')
    const { result } = renderHook(() => useUpdateDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync({ id: '1', updates: { content: 'x' } })
    })
    expect(api.documents.update).toHaveBeenCalledWith('1', { content: 'x' })
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })

  it('does not crash when the update returns no document', async () => {
    api.documents.update.mockResolvedValueOnce(null)
    const { result } = renderHook(() => useUpdateDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync({ id: '1', updates: { content: 'x' } })
    })
    expect(api.documents.update).toHaveBeenCalled()
  })
})

describe('useDeleteDocument', () => {
  it('deletes and invalidates the document list on success', async () => {
    const { result } = renderHook(() => useDeleteDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync('1')
    })
    expect(api.documents.delete).toHaveBeenCalledWith('1')
  })
})

describe('useSaveDocumentAs', () => {
  it('saves to a new path and refreshes caches on success', async () => {
    const { result } = renderHook(() => useSaveDocumentAs(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync({ id: '1', filePath: '/new.md', updates: { content: 'x' } })
    })
    expect(api.documents.saveAs).toHaveBeenCalledWith('1', '/new.md', { content: 'x' })
  })

  it('does not crash when the save returns no document', async () => {
    api.documents.saveAs.mockResolvedValueOnce(null)
    const { result } = renderHook(() => useSaveDocumentAs(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync({ id: '1', filePath: '/new.md', updates: { content: 'x' } })
    })
    expect(api.documents.saveAs).toHaveBeenCalled()
  })
})

describe('useReloadDocument', () => {
  it('reloads from disk and refreshes caches on success', async () => {
    const { result } = renderHook(() => useReloadDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync('1')
    })
    expect(api.documents.reload).toHaveBeenCalledWith('1')
  })

  it('does not crash when the reload returns no document', async () => {
    api.documents.reload.mockResolvedValueOnce(null)
    const { result } = renderHook(() => useReloadDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync('1')
    })
    expect(api.documents.reload).toHaveBeenCalled()
  })
})

describe('useSetEncoding', () => {
  it('re-decodes with a chosen encoding and refreshes caches on success', async () => {
    const { result } = renderHook(() => useSetEncoding(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync({ id: '1', encoding: 'gbk' })
    })
    expect(api.documents.setEncoding).toHaveBeenCalledWith('1', 'gbk')
  })

  it('does not crash when setEncoding returns no document', async () => {
    api.documents.setEncoding.mockResolvedValueOnce(null)
    const { result } = renderHook(() => useSetEncoding(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync({ id: '1', encoding: 'gbk' })
    })
    expect(api.documents.setEncoding).toHaveBeenCalled()
  })
})

describe('useFileStat', () => {
  it('does not query when filePath is empty (enabled false)', async () => {
    const { result } = renderHook(() => useFileStat(''), { wrapper: wrapper() })
    expect(result.current.fetchStatus).toBe('idle')
    expect(api.documents.stat).not.toHaveBeenCalled()
  })

  it('does not query when filePath is null/undefined (enabled false)', async () => {
    const { result } = renderHook(() => useFileStat(null), { wrapper: wrapper() })
    expect(result.current.fetchStatus).toBe('idle')
    expect(api.documents.stat).not.toHaveBeenCalled()
  })

  it('queries stat when filePath is provided', async () => {
    renderHook(() => useFileStat('/docs/a.md'), { wrapper: wrapper() })
    await waitFor(() => expect(api.documents.stat).toHaveBeenCalledWith('/docs/a.md'))
  })
})

describe('useImportDocument', () => {
  it('imports a single file and refreshes caches on success', async () => {
    const { result } = renderHook(() => useImportDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync('/docs/a.md')
    })
    expect(api.documents.import).toHaveBeenCalledWith('/docs/a.md')
  })

  it('does not crash when the import returns no document', async () => {
    api.documents.import.mockResolvedValueOnce(null)
    const { result } = renderHook(() => useImportDocument(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync('/docs/a.md')
    })
    expect(api.documents.import).toHaveBeenCalled()
  })
})

describe('useImportDocuments', () => {
  it('batch-imports and invalidates the list when results are returned', async () => {
    const { result } = renderHook(() => useImportDocuments(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/a.md', '/b.md'])
    })
    expect(api.documents.importMany).toHaveBeenCalledWith(['/a.md', '/b.md'])
  })

  it('does nothing when the batch import returns zero documents', async () => {
    api.documents.importMany.mockImplementationOnce(async () => [])
    const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries')
    const { result } = renderHook(() => useImportDocuments(), { wrapper: wrapper() })
    result.current.mutate(['/a.md'])
    await waitFor(() => expect(api.documents.importMany).toHaveBeenCalled())
    // No list invalidation because the result array was empty.
    expect(invalidateSpy).not.toHaveBeenCalled()
    invalidateSpy.mockRestore()
  })
})

describe('useOpenPaths', () => {
  it('returns null when no paths are given', async () => {
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    let out: { folder: string; documentId?: string } | null = null
    await act(async () => {
      out = await result.current.mutateAsync([])
    })
    expect(out).toBeNull()
  })

  it('F14: holds the workspace transaction from resolvePaths through the open core', async () => {
    const gate = deferred<{
      directories: string[]
      markdownFiles: string[]
      explicitFiles: string[]
    }>()
    api.files.resolvePaths.mockImplementationOnce(() => gate.promise)
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    let opening!: Promise<unknown>
    act(() => {
      opening = result.current.mutateAsync(['/opened'])
    })
    await waitFor(() => expect(isWorkspaceOperationPending()).toBe(true))
    gate.resolve({
      directories: ['/opened'],
      markdownFiles: ['/opened/a.md'],
      explicitFiles: [],
    })
    await act(async () => {
      await opening
    })
    expect(isWorkspaceOperationPending()).toBe(false)
    expect(api.documents.importMany).toHaveBeenCalledWith(['/opened/a.md'])
  })

  it('returns null when no markdown files are found', async () => {
    resolvePathsOnce({ directories: ['/d'], markdownFiles: [] })
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    let out: { folder: string; documentId?: string } | null = null
    await act(async () => {
      out = await result.current.mutateAsync(['/d'])
    })
    expect(out).toBeNull()
    expect(isWorkspaceOperationPending()).toBe(false)
  })

  it('returns null when the batch import yields zero documents', async () => {
    resolvePathsOnce({
      directories: ['/d'],
      markdownFiles: ['/d/a.md'],
    })
    api.documents.importMany.mockResolvedValueOnce([])
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    let out: { folder: string; documentId?: string } | null = null
    await act(async () => {
      out = await result.current.mutateAsync(['/d'])
    })
    expect(out).toBeNull()
    expect(isWorkspaceOperationPending()).toBe(false)
  })

  // Opening a workspace replaces EVERY tab, so the discard guard must cover all dirty tabs
  // (ADR-0040) before the main-process store is cleared.
  it('asks before discarding unsaved edits, then opens when confirmed', async () => {
    resolvePathsOnce({
      directories: ['/opened'],
      markdownFiles: ['/opened/a.md'],
    })
    useUIStore.getState().setDirty(true)
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/opened'])
    })
    expect(api.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(api.documents.setWorkspaceRoot).toHaveBeenCalledWith('/opened')
    useUIStore.getState().setDirty(false)
  })

  it('asks once for a dirty BACKGROUND tab and clears its draft on Discard', async () => {
    resolvePathsOnce({
      directories: ['/opened'],
      markdownFiles: ['/opened/a.md'],
    })
    const background = useTabsStore.getState().openTab('background-doc', {
      title: 'background.md',
      activate: false,
    })
    useUIStore.getState().reportUnsavedBuffer('background-doc', '# background', 'background.md')
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/opened'])
    })
    expect(api.dialog.confirm).toHaveBeenCalledTimes(1)
    expect((api.dialog.confirm.mock.calls[0]?.[0] as { message: string }).message).toContain(
      'background.md',
    )
    expect(useUIStore.getState().unsavedBuffers['background-doc']).toBeUndefined()
    expect(useTabsStore.getState().tabs.some((tab) => tab.id === background)).toBe(false)
    useUIStore.getState().setDirty(false)
  })

  it('aborts the open when the user keeps their edits (nothing is imported)', async () => {
    api.dialog.confirm.mockResolvedValueOnce(false)
    resolvePathsOnce({
      directories: ['/opened'],
      markdownFiles: ['/opened/a.md'],
    })
    useUIStore.getState().setDirty(true)
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    let out: unknown = 'unset'
    await act(async () => {
      out = await result.current.mutateAsync(['/opened'])
    })
    expect(api.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(out).toBeNull()
    expect(api.documents.setWorkspaceRoot).not.toHaveBeenCalled()
    expect(api.documents.importMany).not.toHaveBeenCalled()
    useUIStore.getState().setDirty(false)
  })

  it('keeps a BACKGROUND dirty tab draft when the user cancels the workspace switch', async () => {
    api.dialog.confirm.mockResolvedValueOnce(false)
    resolvePathsOnce({
      directories: ['/opened'],
      markdownFiles: ['/opened/a.md'],
    })
    const background = useTabsStore.getState().openTab('background-doc', {
      title: 'background.md',
      activate: false,
    })
    useUIStore.getState().reportUnsavedBuffer('background-doc', '# background', 'background.md')
    // The global dirty mirror is FALSE — the background tab is the only dirty one, so the
    // aggregate prompt must be the thing that vetoes the workspace replacement.
    useUIStore.getState().setDirty(false)
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    let out: unknown = 'unset'
    await act(async () => {
      out = await result.current.mutateAsync(['/opened'])
    })
    expect(api.dialog.confirm).toHaveBeenCalledTimes(1)
    expect((api.dialog.confirm.mock.calls[0]?.[0] as { message: string }).message).toContain(
      'background.md',
    )
    expect(out).toBeNull()
    expect(isWorkspaceOperationPending()).toBe(false)
    expect(api.documents.setWorkspaceRoot).not.toHaveBeenCalled()
    expect(useUIStore.getState().unsavedBuffers['background-doc']?.content).toBe('# background')
    expect(useTabsStore.getState().tabs.some((tab) => tab.id === background)).toBe(true)
  })

  it('F16: imports every file into the sidebar but creates no tab for a directory open', async () => {
    resolvePathsOnce({
      directories: ['/opened'],
      markdownFiles: ['/opened/a.md', '/opened/b.md', '/opened/c.md'],
    })
    api.documents.importMany.mockResolvedValueOnce([
      { ...doc('/opened/a.md'), title: 'a.md' },
      { ...doc('/opened/b.md'), title: 'b.md' },
      { ...doc('/opened/c.md'), title: 'c.md' },
    ])
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/opened'])
    })
    expect(api.documents.importMany).toHaveBeenCalledTimes(1)
    expect(useTabsStore.getState().tabs).toEqual([])
    expect(useNavigationHistory.getState().entries).toEqual([])
  })

  it('F16: does NOT record an initial history entry for a directory open', async () => {
    useNavigationHistory.getState().reset()
    api.documents.importMany.mockResolvedValueOnce([
      { ...doc('/opened/first.md'), title: 'first.md' },
    ])
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/opened'])
    })
    expect(useNavigationHistory.getState().entries).toEqual([])
  })

  it('sets the root before import, returns folder/note and leaves no active document', async () => {
    resolvePathsOnce({
      directories: ['/opened'],
      markdownFiles: ['/opened/a.md', '/opened/b.md'],
    })
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    let out: { folder: string; note: string } | null = null
    await act(async () => {
      out = await result.current.mutateAsync(['/opened'])
    })
    expect(out).toEqual({ folder: '/opened', note: 'directory' })
    expect(useUIStore.getState().workspaceRoot).toBe('/opened')
    expect(useUIStore.getState().activeDocumentId).toBeNull()
    const rootOrder = api.documents.setWorkspaceRoot.mock.invocationCallOrder[0]
    const importOrder = api.documents.importMany.mock.invocationCallOrder[0]
    expect(rootOrder).toBeLessThan(importOrder)
  })

  it('F16: opens every explicitly named file, last one unpinned', async () => {
    // Production shape: the main handler expands a named file into its whole directory, so the
    // DIRECTORY is always part of the answer; `explicitFiles` is what says which document the user
    // named. Keying the tab rule on the directory instead is what emptied the editor before.
    resolvePathsOnce({
      directories: ['/only'],
      markdownFiles: ['/only/a.md', '/only/b.md'],
      explicitFiles: ['/only/a.md', '/only/b.md'],
    })
    api.documents.importMany.mockResolvedValueOnce([docAt('/only/a.md'), docAt('/only/b.md')])
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/only/a.md', '/only/b.md'])
    })
    const tabs = useTabsStore.getState().tabs
    expect(tabs).toHaveLength(2)
    expect(useTabsStore.getState().unpinnedTabId).toBe(tabs[1].id)
    expect(useTabsStore.getState().activeTabId).toBe(tabs[1].id)
    expect(useNavigationHistory.getState().entries).toHaveLength(2)
  })

  it('F16: opens the NAMED file, not the first imported sibling', async () => {
    resolvePathsOnce({
      directories: ['/dir'],
      markdownFiles: ['/dir/sibling.md', '/dir/named.md'],
      explicitFiles: ['/dir/named.md'],
    })
    api.documents.importMany.mockResolvedValueOnce([
      docAt('/dir/sibling.md'),
      docAt('/dir/named.md'),
    ])
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/dir/named.md'])
    })
    const tabs = useTabsStore.getState().tabs
    expect(tabs).toHaveLength(1)
    expect(tabs[0].documentId).toBe('doc:/dir/named.md')
    expect(useUIStore.getState().activeDocumentId).toBe('doc:/dir/named.md')
  })

  it('F16: a directory open still creates no tab', async () => {
    resolvePathsOnce({
      directories: ['/dir'],
      markdownFiles: ['/dir/a.md'],
      explicitFiles: [],
    })
    api.documents.importMany.mockResolvedValueOnce([docAt('/dir/a.md')])
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/dir'])
    })
    expect(useTabsStore.getState().tabs).toEqual([])
    expect(useNavigationHistory.getState().entries).toEqual([])
  })

  it('F16: an empty import still resets tabs/history under the new root', async () => {
    useTabsStore.getState().openTab('old-doc', { title: 'old.md' })
    useNavigationHistory.getState().push('/old.md', {})
    resolvePathsOnce({
      directories: ['/empty'],
      markdownFiles: ['/empty/a.md'],
    })
    api.documents.importMany.mockResolvedValueOnce([])
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    let out: unknown = 'unset'
    await act(async () => {
      out = await result.current.mutateAsync(['/empty'])
    })
    expect(out).toBeNull()
    expect(useUIStore.getState().workspaceRoot).toBe('/empty')
    expect(useTabsStore.getState().tabs).toEqual([])
    expect(useNavigationHistory.getState().entries).toEqual([])
  })

  it('uses the parent dir as the root when only a file is opened', async () => {
    resolvePathsOnce({
      directories: [],
      markdownFiles: ['/only/file.md'],
    })
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/only/file.md'])
    })
    expect(api.documents.setWorkspaceRoot).toHaveBeenCalledWith('/only')
  })

  // Several directories now converge on their common ancestor instead of silently adopting the
  // first one (D15 — the old `directories[0]` bug, F21).
  it('converges several directories on their common ancestor', async () => {
    resolvePathsOnce({
      directories: ['/ws/a', '/ws/b'],
      markdownFiles: ['/ws/a/1.md', '/ws/b/2.md'],
    })
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/ws/a', '/ws/b'])
    })
    expect(api.documents.setWorkspaceRoot).toHaveBeenCalledWith('/ws')
  })

  // Adopting the ancestor REPLACES the workspace (the old store is cleared), so the user must
  // be told what the new root is — the refusal sibling of this case lists its candidates.
  it('names the new root when several directories converge on their ancestor (D15)', async () => {
    useUIStore.getState().setDirty(false)
    resolvePathsOnce({
      directories: ['/ws/a', '/ws/b'],
      markdownFiles: ['/ws/a/1.md', '/ws/b/2.md'],
    })
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/ws/a', '/ws/b'])
    })
    expect(api.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(api.dialog.confirm.mock.calls[0][0].message).toContain('/ws')
    expect(api.documents.setWorkspaceRoot).toHaveBeenCalledWith('/ws')
  })

  // Unrelated roots cannot be one workspace: refuse and leave the current one untouched, rather
  // than picking one and watching only it.
  it('refuses unrelated directories instead of silently picking one', async () => {
    resolvePathsOnce({
      directories: ['/one', '/two'],
      markdownFiles: ['/one/a.md', '/two/b.md'],
    })
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    let out: unknown = undefined
    await act(async () => {
      out = await result.current.mutateAsync(['/one', '/two'])
    })
    expect(out).toBeNull()
    expect(api.documents.setWorkspaceRoot).not.toHaveBeenCalled()
    expect(api.documents.importMany).not.toHaveBeenCalled()
  })

  it('never imports a file that would sit outside the root (D20)', async () => {
    resolvePathsOnce({
      directories: ['/ws'],
      markdownFiles: ['/ws/in.md', '/elsewhere/out.md'],
    })
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await act(async () => {
      await result.current.mutateAsync(['/ws'])
    })
    expect(api.documents.importMany).toHaveBeenCalledWith(['/ws/in.md'])
  })

  // Unlike the old additive `setOpenFolder`, setting the root is NOT best-effort: it defines the
  // scope the whole Search view and replace pipeline reason about, so proceeding with an unknown
  // root would be worse than failing.
  it('propagates a failure to set the root instead of opening half a workspace', async () => {
    resolvePathsOnce({
      directories: ['/opened'],
      markdownFiles: ['/opened/a.md'],
    })
    api.documents.setWorkspaceRoot.mockRejectedValueOnce(new Error('ipc down'))
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    await expect(result.current.mutateAsync(['/opened'])).rejects.toThrow('ipc down')
    expect(api.documents.importMany).not.toHaveBeenCalled()
    expect(isWorkspaceOperationPending()).toBe(false)
  })

  it('falls back to the file parent dir when no directory is resolved', async () => {
    resolvePathsOnce({
      directories: [],
      markdownFiles: ['/only/file.md'],
    })
    const { result } = renderHook(() => useOpenPaths(), { wrapper: wrapper() })
    let out: { folder: string; documentId?: string } | null = null
    await act(async () => {
      out = (await result.current.mutateAsync(['/only/file.md'])) as {
        folder: string
        documentId?: string
      } | null
    })
    expect((out as unknown as { folder: string } | null)?.folder).toBe('/only')
  })
})

describe('useOpenFolder', () => {
  it('opens a folder by delegating to useOpenPaths', async () => {
    resolvePathsOnce({
      directories: ['/folder'],
      markdownFiles: ['/folder/x.md'],
    })
    const { result } = renderHook(() => useOpenFolder(), { wrapper: wrapper() })
    let out: { folder: string; documentId?: string } | null = null
    await act(async () => {
      out = (await result.current.mutateAsync('/folder')) as {
        folder: string
        documentId?: string
      } | null
    })
    expect(api.files.resolvePaths).toHaveBeenCalledWith(['/folder'])
    expect(out).not.toBeNull()
  })
})

// §5.6.1: create/delete change the document SET, which is part of what the main process
// validates a replace plan against — so the success callbacks must bump the revision, or an
// in-flight plan could be applied against a stale set.
describe('useDocuments — documentStateRevision bumps', () => {
  it('bumps when a document is created and again when one is deleted', async () => {
    const before = useUIStore.getState().documentStateRevision

    const create = renderHook(() => useCreateDocument(), { wrapper: wrapper() })
    await act(async () => {
      await create.result.current.mutateAsync({ title: 'X' })
    })
    const afterCreate = useUIStore.getState().documentStateRevision
    expect(afterCreate).toBeGreaterThan(before)

    const del = renderHook(() => useDeleteDocument(), { wrapper: wrapper() })
    await act(async () => {
      await del.result.current.mutateAsync('1')
    })
    expect(useUIStore.getState().documentStateRevision).toBeGreaterThan(afterCreate)
  })
})

describe('createDraft — the single New Draft action', () => {
  beforeEach(() => {
    useUIStore.getState().setDirty(false)
    useUIStore.getState().setWorkspaceRoot('/some/folder')
  })

  it('creates a memory-only Untitled draft and opens it editable', async () => {
    await act(async () => {
      await createDraft()
    })
    expect(api.documents.create).toHaveBeenCalledWith({ title: 'Untitled', memoryOnly: true })
    expect(useUIStore.getState().activeDocumentId).toBe('new')
    expect(useUIStore.getState().editable).toBe(true)
    expect(useUIStore.getState().isNewUnsaved).toBe(true)
  })

  it('never needs an active folder (welcome screen)', async () => {
    useUIStore.getState().setWorkspaceRoot(null)
    await act(async () => {
      await createDraft()
    })
    expect(api.documents.create).toHaveBeenCalledTimes(1)
  })

  it('keeps the outgoing document draft when creating a new draft', async () => {
    const tabId = useTabsStore.getState().openTab('current', { title: 'Doc current' })
    useTabsStore.getState().activateTab(tabId)
    useUIStore.getState().reportUnsavedBuffer('current', '# kept', 'Renamed.md')
    useUIStore.getState().setDirty(true)
    await act(async () => {
      await createDraft()
    })
    expect(api.dialog.confirm).not.toHaveBeenCalled()
    expect(api.documents.create).toHaveBeenCalledWith({ title: 'Untitled', memoryOnly: true })
    expect(useTabsStore.getState().activeTabId).not.toBe(tabId)
    expect(useTabsStore.getState().tabs.find((tab) => tab.id === tabId)?.documentId).toBe('current')
    expect(useUIStore.getState().unsavedBuffers.current).toMatchObject({
      content: '# kept',
      title: 'Renamed.md',
    })
  })

  it('tolerates a dirty flag with no active document', async () => {
    useUIStore.getState().setActiveDocumentId(null)
    useUIStore.getState().setDirty(true)
    await act(async () => {
      await createDraft()
    })
    expect(useUIStore.getState().activeDocumentId).toBe('new')
  })

  // The native menu accelerator AND the window keydown handler can fire for one key press.
  // Both call createDraft(); collapsing the in-flight promise prevents a second draft.
  it('collapses concurrent calls into a single draft', async () => {
    let first!: Promise<void>
    let second!: Promise<void>
    await act(async () => {
      first = createDraft()
      second = createDraft()
      await first
    })
    expect(second).toBe(first)
    expect(api.documents.create).toHaveBeenCalledTimes(1)
  })

  it('bumps documentStateRevision so in-flight replace plans are invalidated', async () => {
    const before = useUIStore.getState().documentStateRevision
    await act(async () => {
      await createDraft()
    })
    expect(useUIStore.getState().documentStateRevision).toBeGreaterThan(before)
  })

  // The IPC can reject (renderer/main bridge down). The `void createDraft()` call sites must NOT
  // turn that into an unhandled promise rejection — the action resolves and logs instead.
  it('resolves (never rejects) when the IPC call fails, and logs it', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    api.documents.create.mockRejectedValueOnce(new Error('ipc down'))
    await act(async () => {
      await createDraft()
    })
    expect(errorSpy).toHaveBeenCalled()
    expect(errorSpy.mock.calls[0][0]).toBe('New Draft failed')
    // No document was opened.
    expect(useUIStore.getState().activeDocumentId).not.toBe('new')
    errorSpy.mockRestore()
  })

  // "At most one unsaved draft": once a memory-only draft is present, a second New Draft is refused
  // outright (the visible controls are disabled in that state; this is the backstop for the keyboard
  // and native-menu entry points that bypass the disabled button). The check is asked of the
  // main-process document list, which always reports the drafts whatever folder is open.
  it('refuses to create a second draft when a memory-only draft already exists', async () => {
    api.documents.list.mockResolvedValueOnce([
      {
        id: 'draft-1',
        title: 'Untitled',
        folderPath: '',
        filePath: '',
        content: '',
        wordCount: 0,
        encoding: 'utf-8',
        encodingConfidence: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    vi.mocked(api.documents.create).mockClear()
    await act(async () => {
      await createDraft()
    })
    expect(api.documents.create).not.toHaveBeenCalled()
  })

  // R5 plan A: a draft becomes the active document, so creating one while the system print dialog
  // is up would make the queued print job describe a different document than the one on screen.
  // Guarded at the shared entry point, which covers Ctrl/Cmd+N, the native menu and both buttons.
  it('stands down while a print job is in flight', async () => {
    useUIStore.getState().setPrinting(true)
    vi.mocked(api.documents.create).mockClear()
    try {
      await act(async () => {
        await createDraft()
      })
      expect(api.documents.create).not.toHaveBeenCalled()
      expect(useUIStore.getState().activeDocumentId).not.toBe('new')
    } finally {
      useUIStore.getState().setPrinting(false)
    }
  })
})

// The UI-facing predicate behind every disabled New Draft entry point (toolbar, editor empty state
// and — through App's `menu:set-has-draft` sync — the native File menu item).
describe('useHasMemoryOnlyDraft — the at-most-one-draft predicate', () => {
  const draftDoc: Document = { ...doc('draft'), folderPath: '', filePath: '', title: 'Untitled' }

  it('is false when every listed document is backed by a file', async () => {
    api.documents.list.mockResolvedValueOnce([doc('1')])
    const { result } = renderHook(() => useHasMemoryOnlyDraft(), { wrapper: wrapper() })
    await waitFor(() => expect(api.documents.list).toHaveBeenCalledTimes(1))
    expect(result.current).toBe(false)
  })

  it('is true as soon as a memory-only draft is listed', async () => {
    api.documents.list.mockResolvedValueOnce([doc('1'), draftDoc])
    const { result } = renderHook(() => useHasMemoryOnlyDraft(), { wrapper: wrapper() })
    await waitFor(() => expect(result.current).toBe(true))
  })

  // The list query is folder-scoped: the hook must ask for the ACTIVE folder, and the main process
  // always includes drafts in that answer, so an open folder cannot hide a draft.
  it('asks the active folder for its documents', async () => {
    useUIStore.getState().setWorkspaceRoot('/docs')
    api.documents.list.mockResolvedValueOnce([draftDoc])
    const { result } = renderHook(() => useHasMemoryOnlyDraft(), { wrapper: wrapper() })
    await waitFor(() => expect(result.current).toBe(true))
    expect(api.documents.list).toHaveBeenCalledWith('/docs')
  })
})
