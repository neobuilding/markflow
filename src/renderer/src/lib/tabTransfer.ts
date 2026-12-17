import type { TabHandoff } from '../../../../shared/tabTypes'
import { useTabsStore } from '../store/tabs'
import { useUIStore } from '../store/ui'
import { disposeHistory, seedHistory } from '../store/tabHistory'
import { DOCS_KEY, queryClient } from '../lib/queryClient'
import { runWorkspaceOperation } from './workspaceTransaction'
import { isCloseSessionPending, isWindowQuitting } from './workspaceSession'

// ADR-0040 §3 decision 5: seed a destination tab from a complete handoff. The destination
// re-imports the file to get its own document id, but keeps the stable tab id and
// the whole history/draft so a cross-window move is a move, not a copy.

/**
 * Accept a handoff into this window.
 *
 * Returns true only when the destination committed the tab (import + tab + history + draft mirror
 * all in place); any failure before that is a declined handoff, so this never rejects. A
 * post-commit refresh failure is logged but still returns true: the move already happened, and
 * withholding the ACK would leave a duplicate tab and draft in both windows. A declined handoff
 * (this window is closing, or the file could not be imported) MUST NOT be acknowledged: the ACK
 * is what makes the source dispose of its tab and its unsaved draft (ADR-0040 §3 decision 5), and
 * an unacknowledged session simply expires after the 5s TTL, leaving the source tab untouched.
 */
export async function acceptTabHandoff(handoff: TabHandoff): Promise<boolean> {
  // A handoff changes root/tabs/history in the destination window, so it must queue behind (and
  // ahead of) every open/switch/close; otherwise a late handoff can resurrect a workspace that a
  // close just tore down. A request that arrives while this window is closing — or after the
  // quit-close that is destroying it — is declined synchronously; queueing it would run it AFTER
  // the close and revive the torn-down workspace.
  if (isCloseSessionPending() || isWindowQuitting()) return false
  return runWorkspaceOperation(async () => {
    try {
      return await acceptTabHandoffBody(handoff)
    } catch (error) {
      // Every failure that reaches here means the destination did not commit the tab: a failure
      // before the tab exists needs no undo, and the body rolls a partial take back before
      // rethrowing. Declining keeps the source's tab and draft (it keeps them until the TTL
      // expires). Never reject — both call sites are fire-and-forget and only decide whether to
      // ACK. Normal declines (closing window, missing file) return false BEFORE this handler and
      // stay silent.
      console.error('Tab handoff declined after a failure', error)
      return false
    }
  })
}

async function acceptTabHandoffBody(handoff: TabHandoff): Promise<boolean> {
  // A detached window's main-process context already has the root (set by createWindow), but the
  // renderer store starts empty and only learns a root from an explicit folder-open. Mirror it
  // here so the destination shows the workspace, not just the tab (ADR-0040 §3 decision 5).
  const root = await window.api?.documents?.getWorkspaceRoot?.()
  if (root) {
    useUIStore.getState().setWorkspaceRoot(root)
    // createWindow() set the root but imported no files. Hydrate the sidebar from that root
    // WITHOUT going through useOpenPaths, which would reset tabs/history and clear the draft
    // this handoff is carrying (ADR-0040 §3 decision 5).
    //
    // This hydration runs BEFORE the decisive handoff import below ON PURPOSE: if that import
    // then fails, the destination is left with a hydrated sidebar but NO tab — the consistent
    // half-state for a declined handoff. The reverse order could seed a tab whose workspace
    // hydration then failed, and the decline would strand a tab without its context.
    const { markdownFiles } = await window.api.files.resolvePaths([root])
    if (markdownFiles.length > 0) await window.api.documents.importMany(markdownFiles)
  }
  let documentId: string
  if (handoff.filePath) {
    const doc = await window.api.documents.import(handoff.filePath, {
      external: handoff.external,
    })
    // The file vanished or could not be imported: the destination cannot take the tab, so the
    // handoff is declined and the source keeps its tab (and its draft) until the TTL expires.
    if (!doc) return false
    documentId = doc.id
  } else {
    const doc = await window.api.documents.create({
      title: handoff.title || 'Untitled',
      memoryOnly: true,
    })
    documentId = doc.id
  }

  const tabs = useTabsStore.getState()
  const tabId = tabs.openTabWithId(handoff.tabId, documentId, {
    title: handoff.title,
    editable: false,
    isNewUnsaved: handoff.isNewUnsaved,
    external: handoff.external,
    activate: true,
    // ADR-0041: a transferred tab is explicit and must never remain replaceable in the target.
    unpinned: false,
  })
  try {
    seedHistory(tabId, handoff.history, handoff.cursor)
    if (handoff.content !== null) {
      useUIStore.getState().reportUnsavedBuffer(documentId, handoff.content, handoff.title)
      useUIStore.getState().setDirty(true)
    }
  } catch (error) {
    // The tab is already visible, but its history/draft did not land completely. Acknowledging
    // now would let the source delete the only intact copy of the draft, so undo the partial take
    // and let the caller decline: the source keeps its tab and draft, and no duplicate survives.
    // `closeTabDocument` also drops a memory-only document created for this handoff. History
    // needs no undo here: the global stack is shared (ADR-0042) and `disposeHistory` is
    // intentionally empty — a stale entry simply replays as a new tab.
    useUIStore.getState().closeTabDocument(documentId, handoff.isNewUnsaved)
    useTabsStore.getState().closeTab(tabId)
    throw error
  }
  // The takeover point: the destination now owns a complete tab. Mirroring the root switched the
  // sidebar's query key, so a fetch for that key can start BEFORE this import lands and cache an
  // empty tree; refresh once the document is in the store. This is deliberately best-effort: the
  // move has already happened, so a failure here must not turn into a declined handoff — that
  // would leave the source holding a second copy of the same tab and draft (ADR-0040 §3 dec. 5).
  try {
    await queryClient.invalidateQueries({ queryKey: DOCS_KEY })
    useUIStore.getState().bumpDocumentState()
  } catch (error) {
    console.error('Tab handoff took the tab but a post-commit step failed', error)
  }
  return true
}

/**
 * ADR-0040: consume the one-shot handoff at startup. There is deliberately NO cancellation
 * guard here: React StrictMode double-invokes effects, and `tabs:take-handoff` consumes the
 * pending entry on the FIRST call. Cancelling that call would throw the handoff away and leave
 * the new window blank; the second call simply sees null and is a no-op.
 */
export async function consumePendingTabHandoff(): Promise<void> {
  // A window being closed must not rebuild tabs/root from a pending handoff. StrictMode's second
  // call is still safe: `takeHandoff` is one-shot and returns null there.
  if (isCloseSessionPending() || isWindowQuitting()) return
  const pending = await window.api?.tabs?.takeHandoff?.()
  if (!pending) return
  // Only acknowledge a handoff the destination really took: the ACK is what makes the SOURCE
  // dispose of its tab and draft, so a declined handoff must leave the source untouched.
  const accepted = await acceptTabHandoff(pending.handoff)
  if (!accepted) return
  await window.api.tabs.acceptAck(pending.token)
}

/** Remove a tab after the source received the destination ACK (main → renderer). */
export function removeTransferredTab(tabId: string): void {
  const store = useTabsStore.getState()
  const tab = store.tabs.find((item) => item.id === tabId)
  if (tab) useUIStore.getState().closeTabDocument(tab.documentId, tab.isNewUnsaved)
  store.closeTab(tabId)
  // ADR-0040 §3 decision 5: the destination has ACKed, so the source copy's history is safe to release.
  disposeHistory(tabId)
}
