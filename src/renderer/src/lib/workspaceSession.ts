import type { Document } from '../types'
import type { t as translate } from '../i18n'
import { selectFileLocked, useUIStore, settleWorkspaceRootTeardown } from '../store/ui'
import { useTabsStore } from '../store/tabs'
import { useNavigationHistory } from '../store/navigationHistory'
import { pushTabHistory } from '../store/tabHistory'
import { confirmAndDiscardDirtyTabs, discardSettled } from './discardDirtyTabs'
import { runWorkspaceOperation } from './workspaceTransaction'
import { arePathsSame } from '../../../../shared/fileUtils'
import { pathCaseSensitive } from './utils'
import { freezeWorkspaceRootQueries, prefetchWorkspaceRoot } from './queryClient'

type TFunction = typeof translate

/**
 * Swap the authoritative root in main (store + watcher). This must happen BEFORE importing the
 * new root's files: `setWorkspaceRoot` clears the document store, so importing first would be
 * undone by the swap.
 *
 * The renderer's local mirror is deliberately NOT set here. Both open and switch mirror the UI
 * root only after the replacement content has landed; mirroring it early makes the sidebar
 * render the new root's empty state while its files are still being imported.
 */
export async function setMainWorkspaceRoot(root: string): Promise<void> {
  await window.api.documents.setWorkspaceRoot(root)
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
  // Deliberately NO entry capability-lock check here (unlike switch/close): Save As to a path
  // outside the root re-roots the workspace through this function WHILE `saving` is still set, so
  // an entry refusal would silently drop the re-root. Only a lock that flips after the prompt is
  // treated as a veto (see `beforeDiscard` below).
  // ADR-0040 §3.7: a capability lock (save / export / printing) that flips while the aggregate
  // prompt is up must keep EVERY draft. The close core already re-checks the lock before it
  // discards; opening replaces the whole workspace, so it needs the same guard — otherwise a
  // save in flight would be answered with silently discarded edits.
  if (!(await confirmAndDiscardDirtyTabs(input.t, () => !selectFileLocked(useUIStore.getState()))))
    return null

  // Main's setWorkspaceRoot clears and rebuilds its store/watcher, so the authoritative root must
  // be set before import writes into it. Keep the renderer on the old UI root until the import
  // settles, then reveal the new root with its content — mirroring earlier is exactly the empty
  // sidebar frame of N14.
  await setMainWorkspaceRoot(input.root)
  // Freeze the outgoing root BEFORE the import: the mutation used by `useOpenPaths` invalidates
  // every `documents/list` query on success, and the old root's observer is still mounted until
  // the mirror below. Pair it with `restore()` after the mirror — query defaults survive
  // `queryClient.clear()`, so an unpaired freeze would outlive the swap.
  const outgoingRootQueries = freezeWorkspaceRootQueries(useUIStore.getState().workspaceRoot)
  let imported: Document[] = []
  try {
    imported = await input.importFiles(input.files)
  } catch {
    // Treat an import failure as an empty import: the root has already been swapped, so
    // propagating would abort resetTabsAndHistory() and leave old-root tabs under the new root.
    // No ghost tab is created (explicitFiles resolve against `imported`, now empty) — the
    // consistent half-state is a sidebar with no tabs, not a stale tab bound to the new root.
    imported = []
  }
  // The import invalidation may already have refetched the outgoing root against main's new
  // store (→ `[]`); cancel it and put the pre-swap snapshot back so the old tree survives until
  // the mirror commits.
  await outgoingRootQueries.holdSnapshot()
  // Seed the new root's sidebar queries while the old root is still on screen: the mirror and
  // the tab/history reset below stay in ONE synchronous block, so no "Loading" frame appears
  // at the new query key. Never leave tabs/history from the old root behind, including the
  // empty-import and import-failure paths.
  await prefetchWorkspaceRoot(input.root)
  useUIStore.getState().setWorkspaceRoot(input.root)
  outgoingRootQueries.restore()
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
 * file with the same separators, but the comparison follows the platform's case rule
 * (`shared/fileUtils` + `pathCaseSensitive`): off Linux `A.md` and `a.md` are the same file, on
 * Linux they are two different files and must not be matched to each other.
 */
function isSameFile(a: string, b: string): boolean {
  const normalize = (value: string) => value.replace(/\\/g, '/')
  return arePathsSame(normalize(a), normalize(b), pathCaseSensitive())
}

export interface CloseSessionOptions {
  t: TFunction
  /** Called on every refusal/deferral: in the quit adapter this disarms main's 5s watchdog. */
  onDeferred?: () => void
  /** Called exactly once after a real close: in the quit adapter this is `allowQuit`. */
  onClosed?: () => void
  /**
   * The close ends the WINDOW (the window-close adapter), not just the workspace. A successful
   * quit-close latches {@link isWindowQuitting}: the window is about to be destroyed, so a
   * handoff that arrives afterwards must not rebuild tabs/root in it (N9).
   */
  quitsWindow?: boolean
}

interface ActiveClose {
  promise: Promise<boolean>
  onClosed: Set<() => void>
  closed: boolean
  quitsWindow: boolean
}

let activeClose: ActiveClose | null = null

/**
 * True once a quit-close has succeeded in this window. Sticky on purpose: the window is being
 * destroyed, and a handoff that arrives in the meantime must be declined instead of reviving
 * the workspace that was just torn down.
 */
let windowQuitting = false

/** True while a close request is in flight (including one waiting on the workspace queue). */
export function isCloseSessionPending(): boolean {
  return activeClose !== null
}

/**
 * True after a successful quit-close: this window must not accept any further handoff.
 *
 * Scope is deliberately narrow. Only handoffs are gated, because they are initiated by ANOTHER
 * window and would rebuild tabs/root in a window this one already closed. `openWorkspaceCore` and
 * `switchWorkspace` are NOT gated: they are this window's own actions, and if main never destroys
 * the window after `allowQuit` the user must still be able to work in it — a permanently dead
 * window is a worse failure than a few milliseconds of rebuilt state before destruction.
 */
export function isWindowQuitting(): boolean {
  return windowQuitting
}

/** Test-only reset so each suite starts with no in-flight close request. */
export function __resetCloseSessionForTests(): void {
  activeClose = null
  windowQuitting = false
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
    // A joined quit request still means "this window goes away": the latch must survive the
    // merge, otherwise a handoff arriving after the merged close could revive the workspace.
    if (opts.quitsWindow) {
      activeClose.quitsWindow = true
      // The owner already ran its success branch, so the sticky latch would otherwise never be
      // set here — yet `allowQuit` follows immediately below and the window is on its way out.
      if (activeClose.closed) windowQuitting = true
    }
    if (activeClose.closed) callSafely(opts.onClosed)
    else if (opts.onClosed) activeClose.onClosed.add(opts.onClosed)
    return activeClose.promise
  }

  const entry: ActiveClose = {
    promise: Promise.resolve(false),
    onClosed: new Set(opts.onClosed ? [opts.onClosed] : []),
    closed: false,
    quitsWindow: opts.quitsWindow ?? false,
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
        // The window is on its way out: latch it so a late handoff cannot rebuild tabs/root.
        if (entry.quitsWindow) windowQuitting = true
        for (const callback of entry.onClosed) callSafely(callback)
        return true
      })
    } catch {
      // Any failure before the teardown completes means the workspace is still here: defer the
      // quit so the main-process watchdog is disarmed and no onClosed/allowQuit is sent. The
      // teardown itself swallows its own IPC error (store/ui.ts), so reaching here after a real
      // close is not expected; if it did, keeping the window alive is the safe side of the bet.
      callSafely(opts.onDeferred)
      return false
    } finally {
      if (activeClose === entry) activeClose = null
    }
  })()
  return entry.promise
}
