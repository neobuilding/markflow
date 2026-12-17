import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acceptTabHandoff, consumePendingTabHandoff, removeTransferredTab } from './tabTransfer'
import { useTabsStore } from '../store/tabs'
import { useUIStore } from '../store/ui'
import { getHistory } from '../store/tabHistory'
import type { TabHandoff } from '../../../../shared/tabTypes'
import { DOCS_KEY, queryClient } from '../lib/queryClient'
import {
  isWorkspaceOperationPending,
  __resetWorkspaceTransactionForTests,
} from './workspaceTransaction'
import {
  closeWorkspaceSession,
  __resetCloseSessionForTests,
  isWindowQuitting,
} from './workspaceSession'
import { t } from '../i18n'

const handoff = (overrides: Partial<TabHandoff> = {}): TabHandoff => ({
  tabId: 'remote-tab',
  documentId: 'remote-doc',
  filePath: '/remote/a.md',
  workspaceRoot: '/remote',
  content: 'draft body',
  title: 'a*.md',
  external: false,
  isNewUnsaved: false,
  eol: '\n',
  history: [{ path: '/remote/a.md', openMode: 'in-place' }],
  cursor: 0,
  ...overrides,
})

function setupApi(opts: { importResult?: unknown; createResult?: unknown } = {}) {
  const importResult = 'importResult' in opts ? opts.importResult : { id: 'new-doc', title: 'a.md' }
  const createResult =
    'createResult' in opts ? opts.createResult : { id: 'new-draft', title: 'Untitled' }
  ;(window as unknown as { api: unknown }).api = {
    documents: {
      import: vi.fn(async () => importResult),
      importMany: vi.fn(async () => []),
      create: vi.fn(async () => createResult),
      delete: vi.fn(async () => undefined),
      getWorkspaceRoot: vi.fn(async () => null),
    },
    files: {
      resolvePaths: vi.fn(async () => ({
        directories: ['/dest/root'],
        markdownFiles: ['/dest/root/a.md', '/dest/root/sub/b.md'],
      })),
    },
  }
}

describe('tabTransfer (ADR-0040)', () => {
  beforeEach(() => {
    useTabsStore.getState().reset()
    useUIStore.setState({ unsavedBuffers: {}, dirty: false, workspaceRoot: null })
    __resetCloseSessionForTests()
    __resetWorkspaceTransactionForTests()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('F14: holds the transaction for the whole handoff, including root hydration', async () => {
    setupApi()
    ;(window.api.documents.getWorkspaceRoot as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      '/dest/root',
    )
    let finishResolve!: (value: unknown) => void
    ;(window.api.files.resolvePaths as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise((resolve) => (finishResolve = resolve)),
    )
    const accepting = acceptTabHandoff(handoff())
    expect(isWorkspaceOperationPending()).toBe(true)
    await vi.waitFor(() => expect(finishResolve).toBeTypeOf('function'))
    finishResolve({ directories: [], markdownFiles: [] })
    await accepting
    expect(isWorkspaceOperationPending()).toBe(false)
  })

  it('F14: consumes a pending handoff at startup and acknowledges it', async () => {
    // The detached-window startup path: main hands the payload over once, and the destination
    // acknowledges it so the source can release its tab (ADR-0040 §3 decision 5).
    setupApi()
    const acceptAck = vi.fn()
    ;(window.api as unknown as { tabs: unknown }).tabs = {
      takeHandoff: vi.fn(async () => ({ token: 'token-1', handoff: handoff() })),
      acceptAck,
    }

    await consumePendingTabHandoff()

    expect(acceptAck).toHaveBeenCalledWith('token-1')
    expect(useTabsStore.getState().tabs).toHaveLength(1)
  })

  it('F18: a pending handoff the destination cannot take stays unacknowledged', async () => {
    // The file could not be imported, so the destination took no tab. Acknowledging it would make
    // the SOURCE delete its tab and its unsaved draft for a move that never happened.
    setupApi({ importResult: null })
    const importDoc = window.api.documents.import as ReturnType<typeof vi.fn>
    const acceptAck = vi.fn()
    ;(window.api as unknown as { tabs: unknown }).tabs = {
      takeHandoff: vi.fn(async () => ({ token: 'token-2', handoff: handoff() })),
      acceptAck,
    }

    await consumePendingTabHandoff()

    // A no-op consumer would also pass the two negative assertions below; prove the import was
    // actually attempted and declined, not skipped.
    expect(importDoc).toHaveBeenCalledTimes(1)
    expect(acceptAck).not.toHaveBeenCalled()
    expect(useTabsStore.getState().tabs).toHaveLength(0)
  })

  it('F14: does not consume a pending handoff while the window is closing', async () => {
    setupApi()
    const takeHandoff = vi.fn()
    const acceptAck = vi.fn()
    ;(window.api as unknown as { tabs: unknown }).tabs = { takeHandoff, acceptAck }
    let finishConfirm!: (ok: boolean) => void
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => (finishConfirm = resolve)))
    ;(window.api as unknown as { dialog: unknown }).dialog = { confirm }
    useTabsStore.getState().openTab('doc', { title: 'doc.md' })
    useUIStore.getState().reportUnsavedBuffer('doc', '# dirty', 'doc.md')
    const closing = closeWorkspaceSession({ t })
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    await consumePendingTabHandoff()
    expect(takeHandoff).not.toHaveBeenCalled()
    expect(acceptAck).not.toHaveBeenCalled()
    finishConfirm(false)
    await closing
  })

  it('F14: a handoff accepted during close does not revive the torn-down workspace', async () => {
    setupApi()
    let finishConfirm!: (ok: boolean) => void
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => (finishConfirm = resolve)))
    ;(window.api as unknown as { dialog: unknown }).dialog = { confirm }
    useUIStore.getState().setWorkspaceRoot('/closing')
    useTabsStore.getState().openTab('doc', { title: 'doc.md' })
    useUIStore.getState().reportUnsavedBuffer('doc', '# dirty', 'doc.md')
    const closing = closeWorkspaceSession({ t })
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    const accepting = acceptTabHandoff(handoff())
    finishConfirm(true)
    await closing
    await expect(accepting).resolves.toBe(false)
    expect(useUIStore.getState().workspaceRoot).toBeNull()
    expect(useTabsStore.getState().tabs).toEqual([])
  })

  it('F18: a handoff whose import throws is declined instead of rejecting', async () => {
    // Acceptance is a yes/no contract: a crashing import must be answered with `false` so the
    // caller simply skips the ACK. A rejected promise would escape through the fire-and-forget
    // call sites while the source still keeps its tab.
    setupApi()
    ;(window.api.documents.import as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('ipc down'),
    )
    await expect(acceptTabHandoff(handoff())).resolves.toBe(false)
    expect(useTabsStore.getState().tabs).toHaveLength(0)
  })

  it('F25: acknowledges a handoff whose post-commit refresh throws', async () => {
    // The tab, history and draft are already in the destination when the sidebar refresh runs.
    // A failure there must still ACK; returning false would leave the source copy alive as a
    // duplicate. The error is logged (not rejected) and the normal error output is muted here.
    setupApi()
    const refresh = vi
      .spyOn(queryClient, 'invalidateQueries')
      .mockRejectedValueOnce(new Error('refresh failed'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(acceptTabHandoff(handoff())).resolves.toBe(true)

    expect(refresh).toHaveBeenCalledWith({ queryKey: DOCS_KEY })
    expect(useTabsStore.getState().tabs).toHaveLength(1)
    expect(useTabsStore.getState().tabs[0]?.id).toBe('remote-tab')
    // Pin the diagnostic distinction, not the exact sentence (a reworded message is not a bug).
    expect(log).toHaveBeenCalledWith(expect.stringContaining('post-commit'), expect.any(Error))
  })

  it('F25: rolls back a partial take when the draft cannot be mirrored', async () => {
    // A throw after the tab exists but before the draft mirror must not decline silently: the
    // tab would stay visible while the source keeps its copy. The body undoes the partial take,
    // so the decline leaves neither a duplicate tab nor a lost draft. The failure is injected
    // with a throwing property getter instead of spying on a store method: zustand replaces the
    // state object on every set (mirrorActiveTab fires during openTabWithId), so a spy captured
    // beforehand would be bypassed, while this getter fails exactly at the content-mirror step.
    setupApi()
    const failing = handoff()
    Object.defineProperty(failing, 'content', {
      get() {
        throw new Error('draft mirror unavailable')
      },
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(acceptTabHandoff(failing)).resolves.toBe(false)

    expect(useTabsStore.getState().tabs).toEqual([])
    expect(useUIStore.getState().unsavedBuffers).toEqual({})
    expect(log).toHaveBeenCalledWith('Tab handoff declined after a failure', expect.any(Error))
  })

  it('F25: rolls back a memory-only take and deletes the created draft document', async () => {
    // A memory-only handoff makes the destination create a store row before the mirror runs.
    // The rollback must delete that row too, or the at-most-one-draft rule stays latched on a
    // draft that no longer belongs to any tab.
    setupApi()
    const failing = handoff({
      filePath: '',
      content: 'body',
      title: 'Untitled',
      isNewUnsaved: true,
    })
    Object.defineProperty(failing, 'content', {
      get() {
        throw new Error('draft mirror unavailable')
      },
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(acceptTabHandoff(failing)).resolves.toBe(false)

    expect(useTabsStore.getState().tabs).toEqual([])
    expect(window.api.documents.delete).toHaveBeenCalledWith('new-draft')
    expect(log).toHaveBeenCalledWith('Tab handoff declined after a failure', expect.any(Error))
  })

  it('F25: a pending handoff is acknowledged even when its post-commit refresh throws', async () => {
    // The startup consumer has the same ACK gate; it must not skip the ACK once the tab landed.
    setupApi()
    vi.spyOn(queryClient, 'invalidateQueries').mockRejectedValueOnce(new Error('refresh failed'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const acceptAck = vi.fn()
    ;(window.api as unknown as { tabs: unknown }).tabs = {
      takeHandoff: vi.fn(async () => ({ token: 'token-f25', handoff: handoff() })),
      acceptAck,
    }

    await consumePendingTabHandoff()

    expect(acceptAck).toHaveBeenCalledWith('token-f25')
    expect(useTabsStore.getState().tabs).toHaveLength(1)
  })

  it('F18: a handoff that arrives after the quit-close is declined', async () => {
    // The window is being destroyed; a handoff that lands in the meantime must not rebuild
    // tabs/root in it (N9: no workspace revival after a close).
    setupApi()
    ;(window.api as unknown as { dialog: unknown }).dialog = { confirm: vi.fn(async () => true) }
    await expect(closeWorkspaceSession({ t, quitsWindow: true })).resolves.toBe(true)
    expect(isWindowQuitting()).toBe(true)
    await expect(acceptTabHandoff(handoff())).resolves.toBe(false)
    expect(useTabsStore.getState().tabs).toEqual([])
  })

  it('F18: a handoff whose file cannot be imported is declined instead of acknowledged', async () => {
    setupApi({ importResult: null })
    await expect(acceptTabHandoff(handoff())).resolves.toBe(false)
    expect(useTabsStore.getState().tabs).toHaveLength(0)
  })

  it('ADR-0040: accepting a handoff mirrors the destination workspace root', async () => {
    setupApi()
    ;(window.api.documents.getWorkspaceRoot as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      '/dest/root',
    )
    await acceptTabHandoff(handoff())
    expect(useUIStore.getState().workspaceRoot).toBe('/dest/root')
  })

  it('imports the whole source workspace so the destination sidebar is not empty', async () => {
    setupApi()
    ;(window.api.documents.getWorkspaceRoot as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      '/dest/root',
    )
    await acceptTabHandoff(handoff())
    expect(window.api.files.resolvePaths).toHaveBeenCalledWith(['/dest/root'])
    expect(window.api.documents.importMany).toHaveBeenCalledWith([
      '/dest/root/a.md',
      '/dest/root/sub/b.md',
    ])
  })

  it('skips the bulk import when the mirrored root has no Markdown files', async () => {
    setupApi()
    ;(window.api.documents.getWorkspaceRoot as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      '/dest/root',
    )
    ;(window.api.files.resolvePaths as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      directories: ['/dest/root'],
      markdownFiles: [],
    })
    await acceptTabHandoff(handoff())
    expect(window.api.files.resolvePaths).toHaveBeenCalledWith(['/dest/root'])
    expect(window.api.documents.importMany).not.toHaveBeenCalled()
    expect(useTabsStore.getState().tabs[0].documentId).toBe('new-doc')
  })

  it('refreshes the sidebar list after the handoff import under the mirrored root', async () => {
    setupApi()
    ;(window.api.documents.getWorkspaceRoot as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      '/dest/root',
    )
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    await acceptTabHandoff(handoff())
    expect(invalidate).toHaveBeenCalledWith({ queryKey: DOCS_KEY })
  })

  it('ADR-0040: StrictMode double startup consumes the one-shot handoff only once', async () => {
    setupApi()
    const takeHandoff = vi
      .fn()
      .mockResolvedValueOnce({ token: 'tok', handoff: handoff() })
      .mockResolvedValueOnce(null)
    const acceptAck = vi.fn(async () => {})
    ;(window.api as unknown as { tabs: unknown }).tabs = { takeHandoff, acceptAck }

    // Both effect invocations run; the first one owns the pending handoff and must not be
    // cancelled. The second sees null and is a no-op.
    await Promise.all([consumePendingTabHandoff(), consumePendingTabHandoff()])

    expect(useTabsStore.getState().tabs).toHaveLength(1)
    expect(acceptAck).toHaveBeenCalledTimes(1)
  })

  it('seeds a file-backed tab with same id, history and draft', async () => {
    setupApi()
    await acceptTabHandoff(handoff())
    const tabs = useTabsStore.getState().tabs
    expect(tabs).toHaveLength(1)
    expect(tabs[0].id).toBe('remote-tab')
    expect(tabs[0].documentId).toBe('new-doc')
    expect(getHistory('remote-tab')?.getState().entries[0].path).toBe('/remote/a.md')
    expect(useUIStore.getState().unsavedBuffers['new-doc']).toEqual({
      content: 'draft body',
      title: 'a*.md',
      revision: 1,
    })
    expect(useUIStore.getState().dirty).toBe(true)
  })

  it('marks external file-backed imports', async () => {
    setupApi()
    await acceptTabHandoff(handoff({ external: true }))
    expect(window.api.documents.import).toHaveBeenCalledWith('/remote/a.md', { external: true })
  })

  it('re-creates a memory-only draft when path is empty', async () => {
    setupApi()
    await acceptTabHandoff(handoff({ filePath: '', content: 'body', title: 'Untitled' }))
    expect(window.api.documents.create).toHaveBeenCalledWith({
      title: 'Untitled',
      memoryOnly: true,
    })
    expect(useTabsStore.getState().tabs[0].documentId).toBe('new-draft')
  })

  it('memory-only handoff with an empty title falls back to Untitled', async () => {
    setupApi()
    await acceptTabHandoff(handoff({ filePath: '', title: '' }))
    expect(window.api.documents.create).toHaveBeenCalledWith({
      title: 'Untitled',
      memoryOnly: true,
    })
  })

  it('leaves dirty untouched for a clean handoff', async () => {
    setupApi()
    await acceptTabHandoff(handoff({ content: null }))
    expect(useUIStore.getState().dirty).toBe(false)
  })

  it('removeTransferredTab drops the buffer and the tab', () => {
    setupApi()
    useTabsStore.getState().openTabWithId('remote-tab', 'doc-x', { title: 'x' })
    useUIStore.getState().reportUnsavedBuffer('doc-x', 'draft')
    removeTransferredTab('remote-tab')
    expect(useTabsStore.getState().tabs).toHaveLength(0)
    expect(useUIStore.getState().unsavedBuffers['doc-x']).toBeUndefined()
    // Unknown id is a no-op.
    removeTransferredTab('missing')
  })
})
