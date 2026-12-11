import type { Document } from '../types'
import type { t as translate } from '../i18n'
import { selectFileLocked, useUIStore, settleWorkspaceRootTeardown } from '../store/ui'
import { useTabsStore } from '../store/tabs'
import { useNavigationHistory } from '../store/navigationHistory'
import { pushTabHistory } from '../store/tabHistory'
import { confirmAndDiscardDirtyTabs, discardSettled } from './discardDirtyTabs'
import { runWorkspaceOperation } from './workspaceTransaction'

type TFunction = typeof translate

/**
 * The mechanical part of every root swap: ask main to clear/rebuild its store and watcher, then
 * mirror the authoritative root into the renderer. Depends only on stores, so both open and switch
 * can share it without a `documentNavigation` -> `workspaceSession` cycle.
 */
export async function applyWorkspaceRoot(root: string): Promise<void> {
  await window.api.documents.setWorkspaceRoot(root)
  useUIStore.getState().setWorkspaceRoot(root)
}

/** Wait until no native dialog is open AND no discard transaction is mid-cleanup. */
export async function waitForDialogIdle(): Promise<void> {
  if (useUIStore.getState().dialogOpen) {
    await new Promise<void>((resolve) => {
      // The listener may fire while `subscribe` is still returning (a state change racing the
      // subscription), so keep the handle in a holder instead of a TDZ binding.
      const handle: { unsubscribe?: () => void } = {}
      handle.unsubscribe = useUIStore.subscribe((next) => {
        if (!next.dialogOpen) {
          handle.unsubscribe?.()
          resolve()
        }
      })
      // A dialog may have released between the check above and the subscription.
      if (!useUIStore.getState().dialogOpen) {
        handle.unsubscribe?.()
        resolve()
      }
    })
  }
  await discardSettled()
}

export interface OpenWorkspaceInput {
  root: string
  /** Every Markdown file under the root — imported for the sidebar. */
  files: string[]
  /**
   * The Markdown files the USER named (ADR-0041 decision 8). They become editor tabs; the other
   * imported files stay sidebar-only. The main handler reports them separately because a named file
   * always contributes its parent directory, so the directory list cannot tell the two apart.
   */
  explicitFiles: string[]
  importFiles: (files: string[]) => Promise<Document[]>
  t: TFunction
}

/** Reset the tab set and the per-window history together: they are one workspace session. */
function resetTabsAndHistory(): void {
  useTabsStore.getState().reset()
  useNavigationHistory.getState().reset()
}

/**
 * Open (replace) the workspace after the caller has resolved paths. The caller — not this core —
 * owns `runWorkspaceOperation`, so parameter preparation and this action share one transaction and
 * nested calls cannot self-lock.
 *
 * F16 / ADR-0041 decision 8: a DIRECTORY open only imports files into the sidebar. Only the files
 * the user explicitly named become tabs — every one of them is kept, all but the last pinned and the
 * last unpinned. "The first file of a new root" is never opened: that rule silently emptied the
 * editor when a single file was opened, which the plan explicitly forbids.
 */
export async function openWorkspaceCore(
  input: OpenWorkspaceInput,
): Promise<{ folder: string } | null> {
  await waitForDialogIdle()
  if (!(await confirmAndDiscardDirtyTabs(input.t))) return null

  await applyWorkspaceRoot(input.root)
  let imported: Document[] = []
  try {
    imported = await input.importFiles(input.files)
  } catch {
    imported = []
  }
  // The root has already been swapped. Never leave tabs/history from the old root behind,
  // including the empty-import and import-failure paths.
  resetTabsAndHistory()
  useUIStore.getState().bumpDocumentState()
  if (imported.length === 0) return null

  // Only the named files open. `documents:import-many` may skip a file (unreadable, or outside the
  // root), so a named file without an imported document must not leave a phantom tab behind.
  const explicit = input.explicitFiles
    .map((filePath) => imported.find((doc) => isSameFile(doc.filePath, filePath)))
    .filter((doc): doc is Document => !!doc)
  explicit.forEach((doc, index) => {
    const tabId = useTabsStore.getState().openTab(doc.id, {
      title: doc.title,
      unpinned: index === explicit.length - 1,
    })
    pushTabHistory(tabId, doc.filePath, { title: doc.title })
  })
  return { folder: input.root }
}

/**
 * Path comparison for the explicit-file lookup. The bridge and the import result spell the same
 * file with the same separators, but the comparison stays case-insensitive like the rest of the
 * renderer's path handling (shared/fileUtils) so a case difference cannot drop a named file.
 */
function isSameFile(a: string, b: string): boolean {
  return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
}

export interface CloseSessionOptions {
  t: TFunction
  /** Called on every refusal/deferral: in the quit adapter this disarms main's 5s watchdog. */
  onDeferred?: () => void
  /** Called exactly once after a real close: in the quit adapter this is `allowQuit`. */
  onClosed?: () => void
}

interface ActiveClose {
  promise: Promise<boolean>
  onClosed: Set<() => void>
  closed: boolean
}

let activeClose: ActiveClose | null = null

/** True while a close request is in flight (including one waiting on the workspace queue). */
export function isCloseSessionPending(): boolean {
  return activeClose !== null
}

/** Test-only reset so each suite starts with no in-flight close request. */
export function __resetCloseSessionForTests(): void {
  activeClose = null
}

function callSafely(callback?: () => void): void {
  try {
    callback?.()
  } catch {
    // One bad adapter callback must not suppress the other `allowQuit` callbacks.
  }
}

/**
 * The ONE close-workspace implementation behind the X button, File > Close Workspace and the
 * sidebar controls. Concurrent requests merge: one confirmation, one close, one `allowQuit` per
 * registered callback. `onDeferred` runs for every refusal so the main-process watchdog is always
 * disarmed while the renderer is still alive.
 */
export async function closeWorkspaceSession(opts: CloseSessionOptions): Promise<boolean> {
  if (activeClose) {
    // N9: a repeated request joins the in-flight close instead of opening a second prompt. Its
    // adapter is deferred immediately, but its onClosed is only fired by the OWNER after a real
    // close. If the shared prompt is cancelled, the joined request shares that veto: no re-prompt
    // and no allowQuit. Otherwise a second X click could independently close a workspace that the
    // user just chose to keep.
    callSafely(opts.onDeferred)
    if (activeClose.closed) callSafely(opts.onClosed)
    else if (opts.onClosed) activeClose.onClosed.add(opts.onClosed)
    return activeClose.promise
  }

  const entry: ActiveClose = {
    promise: Promise.resolve(false),
    onClosed: new Set(opts.onClosed ? [opts.onClosed] : []),
    closed: false,
  }
  activeClose = entry
  entry.promise = (async () => {
    try {
      if (selectFileLocked(useUIStore.getState())) {
        callSafely(opts.onDeferred)
        return false
      }
      // Disarm main's 5s safety net BEFORE waiting on another workspace operation.
      callSafely(opts.onDeferred)
      return await runWorkspaceOperation(async () => {
        await waitForDialogIdle()
        // The lock may have flipped while waiting for an unrelated dialog.
        if (selectFileLocked(useUIStore.getState())) {
          callSafely(opts.onDeferred)
          return false
        }
        const ok = await confirmAndDiscardDirtyTabs(
          opts.t,
          () => !selectFileLocked(useUIStore.getState()),
        )
        if (!ok) {
          callSafely(opts.onDeferred)
          return false
        }
        const closed = useUIStore.getState().closeWorkspace()
        if (!closed) {
          callSafely(opts.onDeferred)
          return false
        }
        // `closeWorkspace` fires the teardown IPC fire-and-forget; the queue must not release and
        // `allowQuit` must not run before main has actually dropped the root.
        await settleWorkspaceRootTeardown()
        entry.closed = true
        for (const callback of entry.onClosed) callSafely(callback)
        return true
      })
    } catch {
      callSafely(opts.onDeferred)
      return false
    } finally {
      if (activeClose === entry) activeClose = null
    }
  })()
  return entry.promise
}
