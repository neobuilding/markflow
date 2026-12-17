import { beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmAndDiscardDirtyTabs, discardSettled, isDiscardPending } from './discardDirtyTabs'
import { useUIStore } from '../store/ui'
import { useTabsStore } from '../store/tabs'
import { t } from '../i18n'

const confirm = vi.fn(
  async (_options: { message: string; okText?: string; cancelText?: string }) => true,
)
const deleteDocument = vi.fn(async () => undefined)

function seedTab(id: string, documentId: string, title: string) {
  return useTabsStore.getState().openTab(documentId, { tabId: id, title, activate: false })
}

describe('confirmAndDiscardDirtyTabs (ADR-0040)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as unknown as { api: unknown }).api = {
      dialog: { confirm },
      documents: { delete: deleteDocument },
    }
    useTabsStore.getState().reset()
    useUIStore.setState({ unsavedBuffers: {}, dirty: false, dialogOpen: false })
    confirm.mockResolvedValue(true as never)
  })

  it('lists every dirty tab and discards all drafts on Discard', async () => {
    seedTab('tab-a', 'doc-a', 'a.md')
    seedTab('tab-b', 'doc-b', 'b.md')
    useUIStore.getState().reportUnsavedBuffer('doc-a', '# A', 'a.md')
    useUIStore.getState().reportUnsavedBuffer('doc-b', '# B', 'b.md')

    expect(await confirmAndDiscardDirtyTabs(t)).toBe(true)

    const message = confirm.mock.calls[0]?.[0]?.message as string
    expect(message).toContain('a.md')
    expect(message).toContain('b.md')
    expect(useUIStore.getState().unsavedBuffers).toEqual({})
    expect(useUIStore.getState().dirty).toBe(false)
  })

  it('deletes a memory-only draft row for its own tab, not the active tab', async () => {
    const fileTab = seedTab('tab-file', 'doc-file', 'file.md')
    useTabsStore.getState().activateTab(fileTab)
    seedTab('tab-draft', 'doc-draft', 'Untitled')
    useTabsStore.getState().updateTab('tab-draft', { isNewUnsaved: true })
    useUIStore.getState().reportUnsavedBuffer('doc-draft', '# draft', 'Untitled')

    expect(await confirmAndDiscardDirtyTabs(t)).toBe(true)

    expect(deleteDocument).toHaveBeenCalledWith('doc-draft')
    expect(deleteDocument).not.toHaveBeenCalledWith('doc-file')
  })

  it('keeps every draft when the user cancels', async () => {
    confirm.mockResolvedValueOnce(false as never)
    seedTab('tab-a', 'doc-a', 'a.md')
    useUIStore.getState().reportUnsavedBuffer('doc-a', '# kept', 'a.md')

    expect(await confirmAndDiscardDirtyTabs(t)).toBe(false)

    expect(useUIStore.getState().unsavedBuffers['doc-a']?.content).toBe('# kept')
    expect(useTabsStore.getState().tabs).toHaveLength(1)
  })

  it('clears orphan buffers even when nothing is dirty', async () => {
    useUIStore.setState({ unsavedBuffers: { orphan: { content: '# old', revision: 1 } } })

    expect(await confirmAndDiscardDirtyTabs(t)).toBe(true)

    expect(confirm).not.toHaveBeenCalled()
    expect(useUIStore.getState().unsavedBuffers).toEqual({})
  })

  it('marks the discard transaction pending until every dirty tab is cleaned up', async () => {
    // The dialog lock is released BEFORE the per-tab cleanup finishes. A quit request arriving
    // in that window must see the transaction as pending, or the close core's deferred retry
    // stacks a second native prompt while the tabs are still dirty.
    let finishConfirm!: (ok: boolean) => void
    confirm.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (finishConfirm = resolve)),
    )
    seedTab('tab-draft', 'doc-draft', 'Untitled')
    useTabsStore.getState().updateTab('tab-draft', { isNewUnsaved: true })
    useUIStore.getState().reportUnsavedBuffer('doc-draft', '# draft', 'Untitled')

    // The close core (workspaceSession.ts:waitForDialogIdle) subscribes to dialogOpen and awaits
    // discardSettled() before retrying, so the retry runs AFTER cleanup. Observe the lock-release
    // instant itself here.
    const seenAtLockRelease: boolean[] = []
    const unsubscribe = useUIStore.subscribe((next) => {
      if (!next.dialogOpen) seenAtLockRelease.push(isDiscardPending())
    })

    const pending = confirmAndDiscardDirtyTabs(t)
    await vi.waitFor(() => expect(useUIStore.getState().dialogOpen).toBe(true))
    expect(isDiscardPending()).toBe(true)

    let settled = false
    void discardSettled().then(() => (settled = true))
    expect(settled).toBe(false)

    finishConfirm(true)
    expect(await pending).toBe(true)
    expect(isDiscardPending()).toBe(false)
    await vi.waitFor(() => expect(settled).toBe(true))
    unsubscribe()

    // The lock-release observer must have seen the transaction still pending, so the close
    // core's retry waits for cleanup rather than stacking a second prompt on dirty tabs.
    expect(seenAtLockRelease).toContain(true)
  })

  it('releases waiters on cancel so a deferred close retry cannot hang', async () => {
    // The close core defers a second close request through discardSettled(). That waiter must be
    // released on Cancel too — otherwise the retry hangs forever while the draft is kept.
    let finishConfirm!: (ok: boolean) => void
    confirm.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (finishConfirm = resolve)),
    )
    seedTab('tab-a', 'doc-a', 'a.md')
    useUIStore.getState().reportUnsavedBuffer('doc-a', '# kept', 'a.md')

    const pending = confirmAndDiscardDirtyTabs(t)
    await vi.waitFor(() => expect(useUIStore.getState().dialogOpen).toBe(true))

    let settled = false
    void discardSettled().then(() => (settled = true))
    expect(settled).toBe(false)

    finishConfirm(false)
    expect(await pending).toBe(false)
    await vi.waitFor(() => expect(settled).toBe(true))

    expect(isDiscardPending()).toBe(false)
    expect(useUIStore.getState().unsavedBuffers['doc-a']?.content).toBe('# kept')
  })

  it('resolves discardSettled immediately when no discard is in flight', async () => {
    expect(isDiscardPending()).toBe(false)

    await expect(discardSettled()).resolves.toBeUndefined()
  })

  it('keeps waiters pending until the last overlapping discard finishes cleanup', async () => {
    // pendingDiscards is a counter for nested/concurrent transactions. The first transaction's
    // finally must NOT flush waiters while the second is still between prompt and cleanup.
    let finishFirst!: (ok: boolean) => void
    let finishSecond!: (ok: boolean) => void
    confirm
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => (finishFirst = resolve)))
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => (finishSecond = resolve)))
    seedTab('tab-a', 'doc-a', 'a.md')
    useUIStore.getState().reportUnsavedBuffer('doc-a', '# A', 'a.md')

    const first = confirmAndDiscardDirtyTabs(t)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    const second = confirmAndDiscardDirtyTabs(t)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    expect(isDiscardPending()).toBe(true)

    let settled = false
    void discardSettled().then(() => (settled = true))

    finishFirst(true)
    expect(await first).toBe(true)
    expect(isDiscardPending()).toBe(true)
    expect(settled).toBe(false)

    finishSecond(true)
    expect(await second).toBe(true)
    expect(isDiscardPending()).toBe(false)
    await vi.waitFor(() => expect(settled).toBe(true))
  })

  it('flushes every waiter only when the last overlapping discard settles', async () => {
    // A counter that flushed just the first resolver would strand the second caller's retry.
    let finishFirst!: (ok: boolean) => void
    let finishSecond!: (ok: boolean) => void
    confirm
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => (finishFirst = resolve)))
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => (finishSecond = resolve)))
    seedTab('tab-a', 'doc-a', 'a.md')
    useUIStore.getState().reportUnsavedBuffer('doc-a', '# A', 'a.md')

    const first = confirmAndDiscardDirtyTabs(t)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    const second = confirmAndDiscardDirtyTabs(t)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))

    const firstWaiter = vi.fn()
    const secondWaiter = vi.fn()
    void discardSettled().then(firstWaiter)
    void discardSettled().then(secondWaiter)

    finishFirst(true)
    expect(await first).toBe(true)
    expect(firstWaiter).not.toHaveBeenCalled()
    expect(secondWaiter).not.toHaveBeenCalled()

    finishSecond(true)
    expect(await second).toBe(true)
    await vi.waitFor(() => {
      expect(firstWaiter).toHaveBeenCalledTimes(1)
      expect(secondWaiter).toHaveBeenCalledTimes(1)
    })
  })
})
