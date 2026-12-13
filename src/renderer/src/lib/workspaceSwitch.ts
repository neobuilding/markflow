import {
  freezeWorkspaceRootQueries,
  invalidateWorkspaceQueries,
  prefetchWorkspaceRoot,
} from './queryClient'
import { arePathsSame, isDirInFolder, isInFolder } from '../../../../shared/fileUtils'
import { pathCaseSensitive } from './utils'
import { isMemoryOnly } from './sidebarDrafts'
import { useUIStore, selectFileLocked } from '../store/ui'
import {
  useNavigationHistory,
  withoutHistoryRecording,
  type OpenMode,
} from '../store/navigationHistory'
import { getHistory } from '../store/tabHistory'
import { useTabsStore } from '../store/tabs'
import { t } from '../i18n'
import { showCloseAllTabsDialog } from './closeTabDialog'
import { neighbourAfterRemove } from './tabList'
import { runWorkspaceOperation } from './workspaceTransaction'
import { setMainWorkspaceRoot, waitForDialogIdle } from './workspaceSession'

export interface SwitchWorkspaceOptions {
  /** How the resulting navigation was opened; replayed verbatim by Back/Forward. */
  openMode?: OpenMode
  /**
   * Open this file as the active document right after the swap. It is the "switch workspace"
   * exit of the four-way external-file dialog: the user picked a file OUTSIDE the current
   * workspace and asked for it to be opened HERE with the workspace moved to its folder.
   * With tabs, an explicit `replayTabId` means this target replaces that tab's document.
   */
  openPath?: string
  /** Title stored in the history entry (shown in the history menu). */
  title?: string
  /**
   * Record the resulting navigation in the history. False while REPLAYING an existing entry
   * (Back/Forward move the cursor, they never append).
   */
  record?: boolean
  /** Replaying an external-switch entry reuses and ACTIVATES this tab (ADR-0042 §3). */
  replayTabId?: string | null
  /** Root to restore when the resulting entry is replayed (ADR-0042 §3). */
  replayRoot?: string
}

interface KeptTab {
  tabId: string
  documentId: string
  path: string
  title: string
  buffer?: { content: string; title?: string; revision: number }
}

/**
 * Switch the entire workspace to `nextRoot` (double-click a subfolder, ↑, breadcrumb, or the
 * "switch workspace" choice of the external-link dialog). One service owns the whole transaction:
 * capability lock, conditional unsaved guard, the store/watcher swap, keeping/closing EVERY tab,
 * and one history entry for the resulting navigation.
 *
 * ADR-0040 §3 decision 4: when a tab's document is still inside `nextRoot` it is re-imported (the store is
 * cleared by the swap) and its unsaved buffer is migrated to the new id. Out-of-root tabs are
 * closed after ONE aggregate prompt if any of them is dirty. The legacy no-tab path keeps the
 * existing single-document contract for older callers/tests.
 */
export async function switchWorkspace(
  nextRoot: string,
  options: SwitchWorkspaceOptions = {},
): Promise<boolean> {
  // Keep the synchronous capability-lock refusal of the original entry point, then serialize the
  // whole swap (F14): open/close/handoff cannot interleave with any of its IPC awaits.
  if (selectFileLocked(useUIStore.getState())) return false
  return runWorkspaceOperation(async () => {
    await waitForDialogIdle()
    // A save/export may have started while an unrelated dialog was up.
    if (selectFileLocked(useUIStore.getState())) return false
    return switchWorkspaceBody(nextRoot, options)
  })
}

async function switchWorkspaceBody(
  nextRoot: string,
  options: SwitchWorkspaceOptions,
): Promise<boolean> {
  const tabs = useTabsStore.getState().tabs
  const activeId = useUIStore.getState().activeDocumentId
  // Captured before the deferred mirror: the outgoing root's sidebar queries must not be
  // refetched once main's authoritative root has moved (see invalidateWorkspaceQueries).
  const previousRoot = useUIStore.getState().workspaceRoot
  // Assigned only on paths that actually swap roots. Freezing before the unsaved guard or the
  // dirty-tab dialog would leave the outgoing root's mount refetches disabled forever when the
  // user cancels: queryClient.clear() does not clear query defaults. Each branch freezes just
  // before its first store mutation that can remount a useDocuments observer, and unfreezes in
  // the finally after the UI root mirror commits. Only the open path calls `holdSnapshot()`:
  // switch imports through bare IPC, bypassing `useImportDocuments`' blanket list invalidation.
  let outgoingRoot!: ReturnType<typeof freezeWorkspaceRootQueries>
  const targetPath = options.openPath ?? null
  const replayTabId = options.replayTabId ?? null

  // A no-tab renderer uses the pre-ADR-0040 single-document path; the new multi-tab path below
  // only runs when the window actually has tabs, so legacy callers keep their exact semantics.
  if (tabs.length === 0) {
    const current = activeId ? await window.api.documents.get(activeId) : null
    const currentPath = current?.filePath && !isMemoryOnly(current) ? current.filePath : null
    const willKeep = !!currentPath && isInFolder(currentPath, nextRoot)
    const keepCurrent = !targetPath && willKeep
    if (!keepCurrent && !(await useUIStore.getState().guardUnsavedSwitch())) return false
    const buffer =
      keepCurrent && currentPath && activeId
        ? useUIStore.getState().unsavedBuffers[activeId]
        : undefined
    // Freeze before closeDocument() can remount a `useDocuments` observer against main's
    // already-swapped store, which would render the outgoing root empty for one frame.
    outgoingRoot = freezeWorkspaceRootQueries(previousRoot)
    if (!keepCurrent) useUIStore.getState().closeDocument()
    const pathToKeep = keepCurrent ? currentPath : null
    const tabId: string | null = useTabsStore.getState().activeTabId
    // ADR-0042 §2: a workspace switch is a navigation point — capture where the editor was.
    if (options.record !== false) {
      useNavigationHistory.getState().updateCurrentPosition(useUIStore.getState().editorSelection)
    }
    // ADR-0042: ONE global stack. The legacy branch used to leave stale in-place entries from the
    // old root replayable after an empty switch; external-switch entries must survive the prune.
    useNavigationHistory.getState().pruneOutOfRoot(nextRoot)
    // The tab that will DISPLAY the pushed entry (a fresh openTab here, since none existed).
    let displayedTabId: string | null = null
    let opened!: { path: string; title: string } | null
    try {
      opened = await withoutHistoryRecording(async () => {
        await setMainWorkspaceRoot(nextRoot)
        const { markdownFiles } = await window.api.files.resolvePaths([nextRoot])
        const caseSensitive = pathCaseSensitive()
        const forwardSlashes = (path: string) => path.replace(/\\/g, '/')
        const backfill = markdownFiles.filter((file) => {
          if (!isDirInFolder(file, nextRoot)) return false
          const normalized = forwardSlashes(file)
          if (targetPath && arePathsSame(normalized, forwardSlashes(targetPath), caseSensitive)) {
            return false
          }
          if (pathToKeep && arePathsSame(normalized, forwardSlashes(pathToKeep), caseSensitive)) {
            return false
          }
          return true
        })
        await window.api.documents.importMany(backfill)
        if (targetPath) {
          const doc = await window.api.documents.import(targetPath)
          if (doc) {
            // An explicit targetPath (the four-way "switch workspace here" choice, or a replayed
            // external-switch entry) is NOT a "first file of a new root": the user named this file.
            // F16 removed the old `activeId` condition, which silently imported the file but opened
            // no tab when the workspace was empty and recorded a tab-less history entry.
            displayedTabId = useTabsStore.getState().openTab(doc.id, {
              title: doc.title,
              unpinned: true,
            })
            return { path: targetPath, title: doc.title }
          }
        }
        if (pathToKeep) {
          const doc = await window.api.documents.import(pathToKeep)
          if (doc) {
            displayedTabId = useTabsStore
              .getState()
              .openTab(doc.id, { title: doc.title, unpinned: true })
            if (buffer) {
              useUIStore
                .getState()
                .reportUnsavedBuffer(doc.id, buffer.content, buffer.title ?? doc.title)
              useUIStore.getState().setDirty(true)
            }
            return { path: pathToKeep, title: doc.title }
          }
          useUIStore.getState().closeDocument()
        }
        return null
      })
    } finally {
      // Mirror the UI root only after the replacement content has landed (same rule as
      // openWorkspaceCore): an early mirror makes the sidebar render the new root's empty
      // state while its files are still being imported. Seeding the new root's sidebar
      // queries first keeps the mirror itself atomic. The finally keeps main and the
      // renderer consistent if an import throws.
      await prefetchWorkspaceRoot(nextRoot)
      useUIStore.getState().setWorkspaceRoot(nextRoot)
      outgoingRoot.restore()
    }
    useUIStore.getState().bumpDocumentState()
    invalidateWorkspaceQueries(previousRoot)
    if (opened && options.record !== false) {
      const history = getHistory(tabId ?? '') ?? useNavigationHistory
      history.getState().push(opened.path, {
        openMode: options.openMode ?? 'in-place',
        replayRoot:
          options.replayRoot ?? (options.openMode === 'external-switch' ? nextRoot : undefined),
        title: opened.title,
        tabId: displayedTabId,
      })
    }
    return true
  }

  // Snapshot pre-swap buffer ids before any await: ids created for freshly imported documents
  // must not later be treated as orphans. Read buffer CONTENTS only after each documents.get
  // resolves — reportUnsavedBuffer replaces the registry on every keystroke, so an early content
  // snapshot would silently lose an edit made during the lookup.
  const oldBufferIds = Object.keys(useUIStore.getState().unsavedBuffers)
  const snapshots = await Promise.all(
    tabs.map(async (tab) => ({
      tab,
      doc: await window.api.documents.get(tab.documentId),
      buffer: useUIStore.getState().unsavedBuffers[tab.documentId],
    })),
  )
  const kept: KeptTab[] = []
  const closing: typeof tabs = []
  for (const { tab, doc, buffer } of snapshots) {
    const path = doc?.filePath && !isMemoryOnly(doc) ? doc.filePath : null
    const isReplayTarget = replayTabId === tab.id && !!targetPath
    if (isReplayTarget) {
      // The replay target is replaced by the explicit openPath below. Keep the stable tab id
      // alive; closing it here would force a NEW tab and break Back/Forward replay.
    } else if (path && isInFolder(path, nextRoot)) {
      kept.push({ tabId: tab.id, documentId: tab.documentId, path, title: tab.title, buffer })
    } else {
      closing.push(tab)
    }
  }
  const dirtyClosing = closing.filter((tab) => useUIStore.getState().isTabDirty(tab.documentId))
  if (dirtyClosing.length > 0) {
    if (
      !(await showCloseAllTabsDialog(
        dirtyClosing.map((tab) => tab.title),
        t,
      ))
    )
      return false
    // ADR-0040 §3.7: a capability lock (save / export / printing) that flipped while the prompt
    // was up must keep every draft. Closing the dirty tabs now would discard those edits on top
    // of a save that is still running, so the switch is refused instead.
    if (selectFileLocked(useUIStore.getState())) return false
  }

  // The prompts above may have been cancelled; only now is the swap committed. Freeze before
  // closeTabDocument/removeTabs remount sidebar observers against main's already-swapped store.
  outgoingRoot = freezeWorkspaceRootQueries(previousRoot)

  const activeTabId = useTabsStore.getState().activeTabId
  // When removeTabs drops the active tab it clears activeTabId; the fallback must follow the
  // same right-first policy as closing a single tab (tabList.neighbourAfterRemove), otherwise
  // switching roots activates a different neighbour than closing the same tab would.
  // Compute it BEFORE the removal while the original order is still available.
  const activeIndex = tabs.findIndex((tab) => tab.id === activeTabId)
  const neighbourId =
    activeIndex >= 0 && closing.some((tab) => tab.id === activeTabId)
      ? neighbourAfterRemove(tabs, activeIndex)
      : null
  // The immediate right/left neighbour may itself be closing. Only a SURVIVING tab can be
  // activated — otherwise the stale id suppresses the kept[0] fallback and leaves no active tab.
  const activeNeighbourId = kept.some((tab) => tab.tabId === neighbourId) ? neighbourId : null
  for (const tab of closing) {
    useUIStore.getState().closeTabDocument(tab.documentId, tab.isNewUnsaved)
  }
  useTabsStore.getState().removeTabs(closing.map((tab) => tab.id))

  // ADR-0042 §2: a workspace switch is a navigation point — capture where the editor was.
  if (options.record !== false) {
    useNavigationHistory.getState().updateCurrentPosition(useUIStore.getState().editorSelection)
  }
  // ADR-0042: ONE global stack — prune once, not once per tab.
  useNavigationHistory.getState().pruneOutOfRoot(nextRoot)
  // The tab that will DISPLAY the pushed entry: the replay target, a fresh unpinned tab,
  // or the kept active tab when no explicit target was named.
  // ADR-0042 §3: a replay must ACTIVATE the tab recorded in the entry; keeping whatever tab
  // happened to be active is not enough (it can even be null after `removeTabs`).
  let displayedTabId: string | null = null
  const ensureActiveTab = () => {
    if (useTabsStore.getState().activeTabId) return
    const fallback = displayedTabId ?? activeNeighbourId ?? kept[0]?.tabId
    if (fallback && useTabsStore.getState().tabs.some((tab) => tab.id === fallback)) {
      // Import has already run, so the mirrored document id/title are fresh.
      useTabsStore.getState().activateTab(fallback)
    }
  }
  let opened!: { path: string; title: string } | null
  try {
    opened = await withoutHistoryRecording(async () => {
      await setMainWorkspaceRoot(nextRoot)

      const { markdownFiles } = await window.api.files.resolvePaths([nextRoot])
      const caseSensitive = pathCaseSensitive()
      const forwardSlashes = (path: string) => path.replace(/\\/g, '/')
      const occupied = [...kept.map((tab) => tab.path), ...(targetPath ? [targetPath] : [])]
      const backfill = markdownFiles.filter((file) => {
        if (!isDirInFolder(file, nextRoot)) return false
        const normalized = forwardSlashes(file)
        return !occupied.some((path) =>
          arePathsSame(normalized, forwardSlashes(path), caseSensitive),
        )
      })
      await window.api.documents.importMany(backfill)

      // Re-import kept tabs one by one so each document id is fresh in the swapped store.
      for (const item of kept) {
        const doc = await window.api.documents.import(item.path)
        if (!doc) {
          useUIStore.getState().clearUnsavedBuffer(item.documentId)
          useTabsStore.getState().closeTab(item.tabId)
          continue
        }
        const tabsStore = useTabsStore.getState()
        tabsStore.replaceDocument(item.tabId, doc.id)
        tabsStore.updateTab(item.tabId, { title: doc.title, external: false })
        const buffer = useUIStore.getState().unsavedBuffers[item.documentId]
        useUIStore.getState().clearUnsavedBuffer(item.documentId)
        if (buffer) {
          useUIStore
            .getState()
            .reportUnsavedBuffer(doc.id, buffer.content, buffer.title || item.title || doc.title)
        }
      }

      // ADR-0040: ids replaced by the swap no longer belong to any tab. Clear them so dirty checks
      // and the document-state revision reflect only live drafts. Fresh ids are not in this array.
      for (const id of oldBufferIds) useUIStore.getState().clearUnsavedBuffer(id)

      if (targetPath) {
        const doc = await window.api.documents.import(targetPath)
        if (doc) {
          const tabsStore = useTabsStore.getState()
          if (replayTabId && tabsStore.tabs.some((tab) => tab.id === replayTabId)) {
            tabsStore.replaceDocument(replayTabId, doc.id)
            tabsStore.updateTab(replayTabId, { title: doc.title, external: false })
            displayedTabId = replayTabId
          } else {
            displayedTabId = tabsStore.openTab(doc.id, { title: doc.title, unpinned: true })
          }
          // Activate the replay target BEFORE ensureActiveTab(): that helper is only a
          // post-removal fallback and no-ops while any tab is active. Normal navigation must
          // keep the existing active tab; ADR-0042 replay must activate the entry's recorded tab.
          if (options.record === false) useTabsStore.getState().activateTab(displayedTabId)
          ensureActiveTab()
          return { path: targetPath, title: doc.title }
        }
      }

      const active = useTabsStore.getState().tabs.find((tab) => tab.id === activeTabId)
      const activeDoc = active ? await window.api.documents.get(active.documentId) : null
      ensureActiveTab()
      if (active && activeDoc?.filePath) return { path: activeDoc.filePath, title: active.title }
      return null
    })
  } finally {
    // Deferred root mirror: the sidebar keeps the previous tree until this root's content
    // is ready; seeding the sidebar queries first avoids one "Loading" frame at the new key.
    // The finally also keeps main and the renderer in sync on an IPC failure.
    await prefetchWorkspaceRoot(nextRoot)
    useUIStore.getState().setWorkspaceRoot(nextRoot)
    outgoingRoot.restore()
  }

  useUIStore.getState().bumpDocumentState()
  invalidateWorkspaceQueries(previousRoot)
  if (opened && options.record !== false) {
    const history = getHistory(activeTabId ?? '') ?? useNavigationHistory
    history.getState().push(opened.path, {
      openMode: options.openMode ?? 'in-place',
      replayRoot:
        options.replayRoot ?? (options.openMode === 'external-switch' ? nextRoot : undefined),
      title: opened.title,
      tabId: displayedTabId ?? activeTabId,
    })
  }
  return true
}
