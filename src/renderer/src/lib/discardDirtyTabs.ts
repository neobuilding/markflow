import { useUIStore } from '../store/ui'
import { useTabsStore } from '../store/tabs'
import { showCloseAllTabsDialog } from './closeTabDialog'
import type { t } from '../i18n'

type TFunction = typeof t

// A native dialog lock is released in `withDialogLock`'s finally, BEFORE the per-tab cleanup
// below finishes. A second close request arriving in that window must not stack a new prompt
// while the tabs are still dirty. The close core (`workspaceSession.ts:waitForDialogIdle`)
// subscribes to `dialogOpen` and, once it clears, awaits `discardSettled()` before retrying;
// App.tsx itself has no dialogOpen subscription (the quit adapter calls closeWorkspaceSession).
// A counter (not a boolean) keeps nested/concurrent transactions correct.
let pendingDiscards = 0
let pendingResolvers: Array<() => void> = []

/** True while a discard transaction is between its prompt and its final cleanup. */
export function isDiscardPending(): boolean {
  return pendingDiscards > 0
}

/** Resolves when every in-flight discard transaction has finished its cleanup. */
export function discardSettled(): Promise<void> {
  if (!isDiscardPending()) return Promise.resolve()
  return new Promise((resolve) => pendingResolvers.push(resolve))
}

/**
 * Ask once for every dirty tab in the window, then discard all of them.
 *
 * ADR-0040 keeps drafts per tab, so the active tab's global `dirty` mirror is not enough to decide
 * whether a workspace/window replacement would lose edits. The caller must await this BEFORE it
 * clears the main-process store or resets the tab set.
 */
export async function confirmAndDiscardDirtyTabs(
  t: TFunction,
  beforeDiscard?: () => boolean,
): Promise<boolean> {
  pendingDiscards++
  try {
    const ui = useUIStore.getState()
    const tabs = useTabsStore.getState().tabs
    const dirty = tabs.filter((tab) => ui.isTabDirty(tab.documentId))
    if (dirty.length === 0 && !ui.dirty) {
      clearOrphanBuffers()
      return true
    }
    // An empty title list makes the builder use the workspace-close wording, which covers the
    // legacy case where the dirty flag is set but no tab is open.
    if (!(await showCloseAllTabsDialog(dirty.map((tab) => tab.title).filter(Boolean), t)))
      return false
    // F14: a capability lock can flip while the native prompt is up. Aborting here keeps every
    // draft intact; discarding first and refusing to close afterwards would be silent data loss.
    if (beforeDiscard && !beforeDiscard()) return false
    const current = useUIStore.getState()
    for (const tab of dirty) current.closeTabDocument(tab.documentId, tab.isNewUnsaved)
    clearOrphanBuffers()
    current.setDirty(false)
    return true
  } finally {
    pendingDiscards--
    if (!isDiscardPending()) {
      const resolvers = pendingResolvers
      pendingResolvers = []
      for (const resolve of resolvers) resolve()
    }
  }
}

/** Test-only reset so a suite starting mid-transaction cannot block `discardSettled()` forever. */
export function __resetDiscardForTests(): void {
  pendingDiscards = 0
  pendingResolvers = []
}

/**
 * Called BEFORE the caller resets the tab set: by this point every dirty tab has been closed and
 * cleaned, so any remaining renderer buffer belongs to an id that is about to become orphaned.
 * Clear the whole registry rather than filtering by live tab ids — the callers have already
 * decided to discard every draft in the window. Keeping these entries would inflate
 * `documentStateRevision` and make later `isTabDirty` checks misleading, even though main can no
 * longer search those ids.
 */
function clearOrphanBuffers(): void {
  const ui = useUIStore.getState()
  for (const id of Object.keys(ui.unsavedBuffers)) ui.clearUnsavedBuffer(id)
}
