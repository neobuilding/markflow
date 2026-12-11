import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Document } from '../types'
import { t } from '../i18n'
import { useUIStore } from '../store/ui'
import { useTabsStore } from '../store/tabs'
import { useNavigationHistory } from '../store/navigationHistory'
import {
  applyWorkspaceRoot,
  closeWorkspaceSession,
  isCloseSessionPending,
  openWorkspaceCore,
  waitForDialogIdle,
  __resetCloseSessionForTests,
} from './workspaceSession'
import { confirmAndDiscardDirtyTabs, discardSettled } from './discardDirtyTabs'
import {
  __resetWorkspaceTransactionForTests,
  isWorkspaceOperationPending,
} from './workspaceTransaction'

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
  confirm.mockResolvedValue(true as never)
  __resetCloseSessionForTests()
  __resetWorkspaceTransactionForTests()
  ;(window as unknown as { api: unknown }).api = {
    dialog: { confirm },
    documents: {
      delete: vi.fn(async () => undefined),
      setWorkspaceRoot: vi.fn(() => teardownDeferred?.promise ?? Promise.resolve()),
    },
  }
  teardownDeferred = null
  useTabsStore.getState().reset()
  useNavigationHistory.getState().reset()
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
  it('applies the root to main and mirrors it into the renderer', async () => {
    await applyWorkspaceRoot('/new')
    expect(window.api.documents.setWorkspaceRoot).toHaveBeenCalledWith('/new')
    expect(useUIStore.getState().workspaceRoot).toBe('/new')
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
    await Promise.resolve()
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
    confirm.mockResolvedValueOnce(false as never)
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
    finishConfirm.resolve(false as never)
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
    confirm.mockResolvedValueOnce(false as never)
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
})
