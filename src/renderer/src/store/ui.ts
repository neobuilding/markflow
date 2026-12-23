import { create } from 'zustand'
import { VIEW_MODE_ORDER, type ViewMode, type ThemeMode } from '../types'
import { resolveInitialLanguage, setStoredLanguage, type Locale } from '../i18n/storage'
import { t } from '../i18n/translate'
import { queryClient, DOCS_KEY } from '../lib/queryClient'
import { isMemoryOnly } from '../lib/sidebarDrafts'
import { getHistory, pushTabHistory } from './tabHistory'
import { useNavigationHistory } from './navigationHistory'
import { useTabsStore } from './tabs'

// Cross-component bridge for file actions requested from a different component than the
// one that performs them . Today only `rename` is used: the sidebar's
// "Rename" menu item (which lives in `Sidebar`) asks the editor (`EditorPane`) to enter
// its title-edit state. M2/M3 will extend this union with `save` / `saveAs` / `reload`
// the consumer effect already narrows on `type: 'rename'`
export type FileAction = { type: 'rename'; id: string } | { type: 'save' | 'saveAs' | 'reload' }

// Remove a memory-only draft (never saved to disk) and refresh the document list so the
// sidebar no longer shows the orphan draft
function deleteUnsavedDraft(id: string) {
  /* v8 ignore next -- no-bridge path only occurs in unit tests and must be a no-op */
  if (!window.api?.documents?.delete) return Promise.resolve()
  return window.api.documents.delete(id).finally(() => {
    queryClient.invalidateQueries({ queryKey: DOCS_KEY })
  })
}

// Drop the main process's workspace root (document store cleared + watcher stopped). The IPC is
// best-effort (errors are swallowed) but F14 keeps the promise so the close transaction can wait
// for the main store/watcher to be torn down before allowing the window to quit.
let rootTeardown: Promise<void> = Promise.resolve()

/** Resolves when the LAST requested root teardown has settled (success or failure). */
export function settleWorkspaceRootTeardown(): Promise<void> {
  return rootTeardown
}

function clearWorkspaceRoot() {
  try {
    rootTeardown = Promise.resolve(window.api.documents.setWorkspaceRoot(null)).then(
      () => undefined,
      () => undefined,
    )
  } catch {
    // Nothing to tear down; the watcher is stopped on window close / process exit anyway.
    rootTeardown = Promise.resolve()
  }
  // The mirror is local state: clear it even when the IPC is unavailable (unit tests).
  useUIStore.getState().setWorkspaceRoot(null)
}

// Ask the user whether the pending unsaved edits may be thrown away. `message` names the exact
// action (switch file / switch to read-only) so the two guards cannot share misleading wording.
// Resolves true = discard and continue, false = keep editing (cancel the action).
// ADR-0040: the dialogOpen lock marks EVERY renderer native confirm so a main-process
// `app:request-quit` arriving while a dialog is up cannot stack a second one.
export async function withDialogLock<T>(action: () => Promise<T>): Promise<T> {
  useUIStore.getState().setDialogOpen(true)
  try {
    return await action()
  } finally {
    useUIStore.getState().setDialogOpen(false)
  }
}

type ConfirmOptions = Parameters<typeof window.api.dialog.confirm>[0]

/**
 * Every renderer native confirm goes through this helper. Keep the `try/finally` so a dismissed
 * or failed dialog always releases the lock; otherwise a subsequent window-close request would
 * be refused forever and the main process would still be holding the window open.
 */
export function confirmWithLock(options: ConfirmOptions): Promise<boolean> {
  return withDialogLock(async () => {
    try {
      return (await window.api.dialog.confirm(options)) === true
    } catch {
      // No dialog available (unit test / preload missing): never discard silently.
      return false
    }
  })
}

function confirmDiscard(message: string): Promise<boolean> {
  return confirmWithLock({
    message,
    okText: t('app.confirmDiscard'),
    cancelText: t('app.confirmKeep'),
  })
}

// "Keep editing" must put the cursor back where the unsaved text is, not leave it on the search
// row or tree item the user just clicked — otherwise the edit they chose to keep is off-screen and
// looks lost.
function focusEditorPane(): void {
  document.dispatchEvent(new CustomEvent('editor:focus-request'))
}

interface UnsavedBuffer {
  content: string
  /** Display-form title draft (extension included), so it survives tab switches/handoff. */
  title?: string
  revision: number
  /** Saved baseline frozen when this draft first became dirty. External disk changes update
   *  Document.content in the main store, but a dirty draft keeps comparing against the
   *  baseline the user actually edited against: silently rebasing would hide the external
   *  change and could even flip dirty to clean if the draft happens to match the new disk
   *  bytes. Reload / Save / discard clears the buffer and resets the baseline. */
  baselineContent?: string
  baselineTitle?: string
}

interface ExternalChange {
  id: string
  filePath: string
  /** True when the event arrived while this document was active. Active documents keep the
   *  reload prompt even when clean (existing contract); a non-active document only prompts
   *  on activation when it has a dirty draft, otherwise it silently adopts the fresh store. */
  promptOnActive: boolean
}

interface UIState {
  // Sidebar
  sidebarOpen: boolean
  toggleSidebar: () => void
  setSidebarOpen: (open: boolean) => void

  // Which surface the sidebar shows. The two are mutually exclusive (ADR-0023): the Search view
  // needs the whole panel for its query / replace / scope rows and its hit list, which a 240px
  // sidebar cannot also give to the file tree.
  sidebarView: 'files' | 'search'
  setSidebarView: (view: 'files' | 'search') => void

  // Sidebar folder filtering. OFF (the default) shows only folders that transitively hold a
  // Markdown document; ON seeds the tree from the on-disk directory listing so folders
  // without Markdown appear too. In-memory only: no setting is ever persisted, so the app
  // always restarts on the clean default.
  showAllFolders: boolean
  setShowAllFolders: (v: boolean) => void
  toggleShowAllFolders: () => void

  // Folders created during this session. A brand-new folder is empty, so the filter above
  // would hide it the instant it is made; these are pinned visible until the folder gains
  // its first Markdown document (or until the app restarts).
  recentlyCreatedFolders: ReadonlySet<string>
  markFolderCreated: (path: string) => void
  clearCreatedFolder: (path: string) => void

  // Active document
  activeDocumentId: string | null
  // RAW switch, no guard. Callers MUST have already obtained the user's discard confirmation (or
  // be performing a flow where discarding is the point, e.g. close / close-workspace).
  setActiveDocumentId: (id: string | null) => void
  // Title of the active document, mirrored so the unsaved-switch prompt can NAME the document
  // being left (`app.unsavedSwitch` carries `{{title}}`).
  activeDocumentTitle: string | null
  setActiveDocumentTitle: (title: string | null) => void

  /**
   * Ask before any action that would throw away the active document's unsaved edits. Resolves
   * true when the action may proceed, false when the user chose to keep editing (in which case
   * the caller must do nothing at all).
   *
   * Split out of `selectDocument` because some flows must be guarded BEFORE the thing they are
   * about to create exists — a new document has no id yet, so there is nothing to "switch to"
   * and `selectDocument` cannot be called (ADR-0023 §5.9). Those flows call this, and only then
   * produce their side effect.
   */
  guardUnsavedSwitch: () => Promise<boolean>

  /**
   * Switch documents, guarding unsaved edits. Resolves true when the switch happened, false when
   * the user chose to keep editing (in which case nothing changes).
   *
   * This is the ONLY sanctioned entry point for user-initiated switches (ADR-0023). MarkFlow is
   * single-active-document: unsaved text lives in the editor's CodeMirror instance, so switching
   * away is unrecoverable. VS Code can skip the prompt because it keeps a dirty working copy per
   * document; MarkFlow has no such buffer, so the guard has to live here — one place, covering
   * every entry point, rather than a wrapper each call site may forget.
   */
  /**
   * @param options.unpinned ADR-0041: open in the window's replaceable unpinned slot. A rendered
   * Markdown preview link opens unpinned without pinning the source tab.
   */
  selectDocument: (id: string, options?: { unpinned?: boolean }) => Promise<boolean>
  /** Switch and jump to a hit. Only writes `pendingMatch` once the guard has passed. */
  openDocumentAt: (
    id: string,
    start: number,
    end: number,
    options?: { unpinned?: boolean },
  ) => Promise<boolean>

  // The workspace root — a local mirror of the main process's authoritative value. There is no
  // separate "active folder": the sidebar always shows this root. Written only after the IPC that
  // actually swaps the main store/watcher succeeds (see switchWorkspace / openPaths).
  workspaceRoot: string | null
  setWorkspaceRoot: (root: string | null) => void

  // Edit mode: false = read-only (default), true = editable
  editable: boolean
  setEditable: (editable: boolean) => void
  /** Leaves edit mode; async because leaving while dirty asks for a discard confirmation. */
  toggleEditable: () => Promise<boolean>

  // Close only the current file (keep the opened folder / sidebar)
  closeDocument: () => void

  // Close the current file + folder → back to an empty workspace. Returns false when a capability
  // lock (print/export/save) refuses the close; callers must not report a successful close then.
  closeWorkspace: () => boolean

  // Whether the current document is an unsaved new document created in-app: the
  // first Save should prompt for a path (Save As) instead of overwriting the
  // default-location file. Cleared after a successful Save As.
  isNewUnsaved: boolean
  setIsNewUnsaved: (v: boolean) => void

  // View mode
  viewMode: ViewMode
  setViewMode: (mode: ViewMode) => void
  /** Cycle edit → split → preview → edit (Cmd/Ctrl+Shift+P menu action). */
  cycleViewMode: () => void

  // ─── Search view (Ctrl/Cmd+Shift+F): Markdown body search + scope + replace ──────────────
  searchOpen: boolean
  setSearchOpen: (open: boolean) => void
  searchQuery: string
  setSearchQuery: (q: string) => void
  /** Comma-separated include patterns (relative to the workspace root). */
  searchInclude: string
  setSearchInclude: (v: string) => void
  /** Comma-separated exclude patterns. */
  searchExclude: string
  setSearchExclude: (v: string) => void
  /** Match Case (`Aa`). Defaults to OFF = case-insensitive, exactly like VS Code (D16). */
  searchMatchCase: boolean
  setSearchMatchCase: (v: boolean) => void
  /** Whole word (`ab`). Defaults to OFF; UAX #29 boundaries, so it works for CJK too (D34/D35). */
  searchWholeWord: boolean
  setSearchWholeWord: (v: boolean) => void
  /** Regexp (`.*`). Defaults to OFF — the query is one literal phrase unless asked (D30). */
  searchRegexp: boolean
  setSearchRegexp: (v: boolean) => void
  searchReplaceText: string
  setSearchReplaceText: (v: string) => void
  /** The replace row is hidden behind a chevron by default (D5). */
  searchReplaceOpen: boolean
  setSearchReplaceOpen: (v: boolean) => void
  /** The include/exclude details block. Collapsed by default, forced open when non-empty. */
  searchDetailsOpen: boolean
  setSearchDetailsOpen: (v: boolean) => void
  // Bumped whenever a global shortcut (Ctrl+Shift+F) opens the Search view, so the input
  // can grab focus without the caller knowing the DOM (ADR-0023).
  searchFocusNonce: number
  requestSearchFocus: () => void
  // Bumped when the scope was set from somewhere else — the tree's "Search in This Folder" context
  // item — so the include row can grab focus. A caller across the component boundary cannot reach
  // the input element, and the row only mounts once the details block is open (ADR-0023 D8).
  searchScopeFocusNonce: number
  requestScopeFocus: () => void
  // Bumped when a global shortcut (Ctrl/Cmd+Shift+E) switches to the Files view, so the panel can
  // take focus. Explicit on purpose: an effect that moved focus on EVERY view change would also
  // fire for switches that already placed focus themselves ("Search in This Folder" parks the
  // caret in the include row) and for activity-bar clicks, where ARIA APG wants focus to STAY on
  // the tab. Only a caller that actually wants the panel asks for it.
  panelFocusNonce: number
  requestPanelFocus: () => void

  // Pending hit to jump to after a document opens. Set when a Search view hit is clicked; the
  // editor consumes it (selects + scrolls to the offset) once the document content has loaded,
  // then clears it.
  pendingMatch: { id: string; start: number; end: number } | null
  setPendingMatch: (m: { id: string; start: number; end: number } | null) => void

  // ADR-0042: live editor selection, mirrored from CodeMirror on every cursor change so a new
  // navigation can capture where the user was. Cursor moves alone never create history entries.
  editorSelection: { start: number; end: number } | null
  setEditorSelection: (range: { start: number; end: number } | null) => void

  // Tab switching (ADR-0042 amendment): the viewport scroll offset of the ONE shared CodeMirror
  // view. Restoring only the selection scrolls the caret into view but does NOT reproduce where
  // the user had scrolled, so tabs also mirror/restore scrollTop. Navigation history deliberately
  // does NOT record scroll; this is per-tab view state, not a history entry.
  editorScrollTop: number | null
  setEditorScrollTop: (top: number | null) => void
  // Synchronous capture at tab-activation time. `scroll` events are delivered after the user's
  // next click, so the mirror alone can be one gesture behind; the live view owns the truth.
  editorScrollTopReader: (() => number) | null
  setEditorScrollTopReader: (reader: (() => number) | null) => void
  pendingScrollTop: { id: string; top: number } | null
  setPendingScrollTop: (pending: { id: string; top: number } | null) => void

  // ─── Unsaved buffer registry (ADR-0023) ─────────────────────────────────────────────────
  //
  // The main process cannot discover unsaved edits: its store holds the bytes last read from
  // disk, so reading the file back always "matches". Content search and the replace pipeline
  // therefore need the renderer to report them, for EVERY dirty document (not just the active
  // one — that restriction is exactly what would silently overwrite a background edit).
  unsavedBuffers: Record<string, UnsavedBuffer>
  /** Bumped on every change to that registry. Sent to the main process as a tamper check. */
  documentStateRevision: number
  reportUnsavedBuffer: (
    id: string,
    content: string,
    title?: string,
    baseline?: { content: string; title: string },
  ) => void
  clearUnsavedBuffer: (id: string) => void
  /** True when a draft exists for this document id (DRY across every tab-aware guard). */
  isTabDirty: (documentId: string) => boolean
  /** Discard a single document's draft; the close path owns the guard. */
  closeTabDocument: (documentId: string, isNewUnsaved?: boolean) => void
  /** Bump for changes that affect document state but not a buffer (create / delete / import). */
  bumpDocumentState: () => void
  /** Native confirm dialog currently open (ADR-0040: prevents quit-request stacking). */
  dialogOpen: boolean
  setDialogOpen: (open: boolean) => void

  // Theme
  theme: ThemeMode
  setTheme: (theme: ThemeMode) => void

  // UI language (default follows the system locale, persisted on change; fallback is English)
  language: Locale
  setLanguage: (language: Locale) => void

  // New doc dialog
  newDocOpen: boolean
  setNewDocOpen: (open: boolean) => void

  // About dialog (Help > About)
  aboutOpen: boolean
  setAboutOpen: (open: boolean) => void

  // Whether there are unsaved changes (for the "dirty" flag and pre-close confirmation)
  dirty: boolean
  setDirty: (dirty: boolean) => void

  // Whether a save is in progress (status bar shows "Saving")
  saving: boolean
  setSaving: (saving: boolean) => void

  // Whether printing is being prepared (status bar shows "Printing")
  printing: boolean
  setPrinting: (printing: boolean) => void

  // Just saved (status bar briefly shows "✓ Saved", then auto-hides)
  justSaved: boolean
  setJustSaved: (justSaved: boolean) => void

  // Pending "file changed on disk" prompts, keyed by document id. A workspace-wide watcher
  // reports changes to ALL documents, not just the active one: non-active documents with a
  // dirty draft must be prompted when the user activates them, not silently rebased.
  externalChanges: Record<string, ExternalChange>
  setExternalChange: (
    change: { id: string; filePath: string } | null,
    promptOnActive?: boolean,
  ) => void
  clearExternalChange: (id?: string) => void

  // File details dialog: shows the current document's path / size / modified date etc. (null = closed)
  fileDetailsId: string | null
  setFileDetailsId: (id: string | null) => void

  // Export HTML dialog (R7)
  exportOpen: boolean
  setExportOpen: (open: boolean) => void

  // Whether the export cache holds a COMPLETE render of the CURRENT document.
  // The cache itself lives in a non-reactive singleton (lib/exportStore), so the readiness has
  // to be mirrored here to drive the dialog's button state (C20 add ⑦ / E12). It flips to false
  // while a document switch or a parse is in flight — during that window the cache still holds
  // the PREVIOUS document's HTML, so exporting would silently write the wrong file.
  exportReady: boolean
  setExportReady: (v: boolean) => void

  // Whether an export write is in progress (hard lock: while exporting or with the dialog open,
  // closing the current file or workspace is forbidden, so even an accidental "Close Workspace"
  // shortcut (Cmd/Ctrl+W) won't lose the workspace).
  exporting: boolean
  setExporting: (v: boolean) => void

  // Cross-component file-action bridge . Set by the sidebar's "Rename" menu to
  // ask the editor to enter title-edit; consumed (and cleared) by EditorPane's effect.
  pendingFileAction: FileAction | null
  requestFileAction: (a: FileAction | null) => void
}

const initialSearch = {
  searchQuery: '',
  searchInclude: '',
  searchExclude: '',
  searchMatchCase: false,
  searchWholeWord: false,
  searchRegexp: false,
  searchReplaceText: '',
  searchReplaceOpen: false,
  searchDetailsOpen: false,
  searchFocusNonce: 0,
  searchScopeFocusNonce: 0,
  panelFocusNonce: 0,
}

// The single capability that decides whether document/file-set actions are locked. A component or
// store guard asks THIS, never the raw trigger flags (`printing` / `exporting` / `exportOpen`) — so a
// future trigger source (e.g. a sync-in-flight flag) is added in exactly one place: this expression.
// Every lock-aware control then follows automatically. See docs/adr/0024-ui-convergence-spec.md
// ("fileLocked capability").
export const selectFileLocked = (s: UIState): boolean =>
  s.printing || s.exporting || s.exportOpen || s.saving

// The tab owns its edit mode (ADR-0040 §3 decision 2, ADR-0029 §6); `editable` in the UI store is
// the active tab's mirror. A toggle must write BOTH: `activateTab` re-mirrors from `Tab.editable`,
// so a UI-only change silently reverts to read-only on reactivation. `setEditable` stays a plain
// mirror write because `mirrorActiveTab` calls it — writing back there would recurse through
// `updateTab`. With no active tab (legacy/no-tab callers) this writes the UI mirror only.
function commitEditable(editable: boolean) {
  useUIStore.setState({ editable })
  const tabs = useTabsStore.getState()
  if (tabs.activeTabId) tabs.updateTab(tabs.activeTabId, { editable })
}

export const useUIStore = create<UIState>((set, get) => ({
  sidebarOpen: true,
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  setSidebarOpen: (open) => set({ sidebarOpen: open }),

  sidebarView: 'files',
  setSidebarView: (view) => set({ sidebarView: view }),

  showAllFolders: false,
  setShowAllFolders: (showAllFolders) => set({ showAllFolders }),
  toggleShowAllFolders: () => set((s) => ({ showAllFolders: !s.showAllFolders })),

  recentlyCreatedFolders: new Set<string>(),
  markFolderCreated: (path) =>
    set((s) => ({ recentlyCreatedFolders: new Set(s.recentlyCreatedFolders).add(path) })),
  clearCreatedFolder: (path) =>
    set((s) => {
      const next = new Set(s.recentlyCreatedFolders)
      next.delete(path)
      return { recentlyCreatedFolders: next }
    }),

  activeDocumentId: null,
  // ADR-0040 T14: pure mirror only. `activateTab` owns the full mirror (title/editability/dirty);
  // draft deletion now belongs to the close path, and navigation recording to the tabs service.
  setActiveDocumentId: (id) => set({ activeDocumentId: id }),

  activeDocumentTitle: null,
  setActiveDocumentTitle: (title) => set({ activeDocumentTitle: title }),

  guardUnsavedSwitch: async () => {
    if (!get().dirty) return true
    if (
      !(await confirmDiscard(t('app.unsavedSwitch', { title: get().activeDocumentTitle ?? '' })))
    ) {
      focusEditorPane()
      return false
    }
    return true
  },

  selectDocument: async (id, options) => {
    // ADR-0040 T4: switching tabs keeps drafts. There is no unsaved guard here — drafts are
    // discarded only on an explicit close. The file lock still protects print/save/export.
    if (selectFileLocked(get())) return false
    const tabs = useTabsStore.getState()
    // ADR-0042: capture where the user was before this navigation; a cursor move alone never
    // creates an entry, it only refreshes the current one's position.
    ;(getHistory(tabs.activeTabId) ?? useNavigationHistory)
      .getState()
      .updateCurrentPosition(get().editorSelection)

    // Fetch the document up front: an already-open target still needs a global history entry,
    // whose path must come from the store (a memory-only draft has no path and records nothing).
    const doc = await window.api?.documents?.get?.(id)
    const existing = tabs.tabs.find((tab) => tab.documentId === id)
    const record = (tabId: string) => {
      if (doc?.filePath && !isMemoryOnly(doc)) {
        pushTabHistory(tabId, doc.filePath, { title: doc.title })
      }
    }
    if (existing) {
      // ADR-0041: an explicit pinned open (double click / Enter / command palette) makes a
      // current unpinned tab permanent. ADR-0042: activating an open target is still a navigation.
      if (options?.unpinned === false) tabs.pinTab(existing.id)
      tabs.activateTab(existing.id)
      record(existing.id)
      return true
    }

    const current = useTabsStore.getState()
    const raced = current.tabs.find((tab) => tab.documentId === id)
    if (raced) {
      if (options?.unpinned === false) current.pinTab(raced.id)
      current.activateTab(raced.id)
      record(raced.id)
      return true
    }
    // An unpinned open from the current unpinned tab reuses that tab id; the global stack survives.
    const reuse =
      options?.unpinned === true &&
      !!current.activeTabId &&
      current.unpinnedTabId === current.activeTabId
    let tabId: string
    if (reuse && current.activeTabId) {
      current.replaceDocument(current.activeTabId, id)
      // A different document occupies the reused slot: read-only by default, never inherit the
      // outgoing document's per-tab edit mode (which now survives switches).
      current.updateTab(current.activeTabId, { title: doc?.title ?? '', editable: false })
      tabId = current.activeTabId
    } else {
      tabId = current.openTab(id, { title: doc?.title ?? '', unpinned: options?.unpinned })
    }
    record(tabId)
    return true
  },

  openDocumentAt: async (id, start, end, options) => {
    // A search hit jumps to an already-open tab (or opens a new one); it never discards a draft.
    if (selectFileLocked(get())) return false
    // Publish the jump target synchronously: the editor consumes it as soon as content loads,
    // without waiting for the async document lookup used for the history entry.
    set({ pendingMatch: { id, start, end } })
    // The hit owns the viewport as well: its scrollIntoView must show the hit, so a remembered
    // per-tab offset for the same document must not be restored on top of it.
    if (get().pendingScrollTop?.id === id) set({ pendingScrollTop: null })
    const tabs = useTabsStore.getState()
    ;(getHistory(tabs.activeTabId) ?? useNavigationHistory)
      .getState()
      .updateCurrentPosition(get().editorSelection)
    const existing = tabs.tabs.find((tab) => tab.documentId === id)
    let tabId: string
    if (existing) {
      if (options?.unpinned === false) tabs.pinTab(existing.id)
      tabs.activateTab(existing.id)
      tabId = existing.id
    } else {
      const reuse =
        options?.unpinned === true && !!tabs.activeTabId && tabs.unpinnedTabId === tabs.activeTabId
      if (reuse && tabs.activeTabId) {
        tabs.replaceDocument(tabs.activeTabId, id)
        // Same default for a search-hit jump that replaces the unpinned tab's document.
        tabs.updateTab(tabs.activeTabId, { title: '', editable: false })
        tabId = tabs.activeTabId
      } else {
        tabId = tabs.openTab(id, { unpinned: options?.unpinned })
      }
    }
    // ADR-0042: the hit's range is part of the navigation entry, so Back returns to it too.
    // The lookup is fire-and-forget so the jump and tab activation stay synchronous.
    void window.api?.documents?.get?.(id)?.then((doc) => {
      if (doc?.filePath && !isMemoryOnly(doc)) {
        pushTabHistory(tabId, doc.filePath, { title: doc.title, position: { start, end } })
      }
    })
    return true
  },

  workspaceRoot: null,
  setWorkspaceRoot: (root) => set({ workspaceRoot: root }),

  editable: false,
  setEditable: (editable) => set({ editable }),
  // Leaving edit mode is a discard decision just like switching files: the user stops working
  // on the draft. Refuse it while printing (R5 plan A) and ask when dirty. A confirmed discard
  // must be REAL: drop the unsaved buffer and reload the bytes from disk, otherwise the stale
  // draft would keep showing while the bar claims the document is read-only.
  toggleEditable: async () => {
    const s = get()
    if (selectFileLocked(s)) return false
    if (s.editable && s.dirty) {
      const ok = await confirmDiscard(
        t('app.unsavedSwitchReadOnly', { title: s.activeDocumentTitle ?? '' }),
      )
      if (!ok) {
        focusEditorPane()
        return false
      }
      // A memory-only draft has no file to reload: closing it IS the discard (ADR-0038 §3.5).
      // Use the tab-aware close path: `closeDocument()` is the legacy no-tab setter and would leave
      // the draft's tab alive with `editable: true`, re-entering edit mode on switch-back.
      if (s.isNewUnsaved) {
        const tabs = useTabsStore.getState()
        const activeTab = tabs.tabs.find((tab) => tab.id === tabs.activeTabId)
        if (activeTab) {
          s.closeTabDocument(activeTab.documentId, true)
          tabs.closeTab(activeTab.id)
        } else {
          s.closeDocument()
        }
        return true
      }
      s.clearUnsavedBuffer(s.activeDocumentId ?? '')
      s.clearExternalChange(s.activeDocumentId ?? '')
      s.setDirty(false)
      commitEditable(false)
      // EditorPane owns the reload mutation; the FileAction bridge is the sanctioned way to
      // reach it from here. It must stay enabled in read-only mode for exactly this flow.
      s.requestFileAction({ type: 'reload' })
      return true
    }
    commitEditable(!s.editable)
    return true
  },

  // While exporting, with the export dialog open, or WHILE PRINTING, forbid closing the current
  // file/workspace: this is a hard guarantee covering all call paths (menu shortcuts, sidebar
  // close button, tab close, quit), ensuring the queued output never loses its source document.
  // Printing used to be enforced by mainWindow.setEnabled(false); plan A keeps the main window
  // interactive for preview scrolling, so the guarantee now lives here (R5).
  closeDocument: () => {
    if (selectFileLocked(get())) return
    // A memory-only draft that was never saved to disk has no file and only a store entry.
    // Remove that orphan store entry on close so we don't leave a zombie draft
    const id = get().activeDocumentId
    if (id && get().isNewUnsaved) {
      void deleteUnsavedDraft(id)
    }
    // Closing a document DISCARDS its unsaved edits, so the global `dirty` flag has to go
    // with it. It used to survive the close: every "discard?" path only called
    // closeDocument()/closeWorkspace() (App close-file menu, editor close button, quit),
    // so after discarding once, the NEXT dirty check (switching documents in the sidebar,
    // dropping a file onto the window, quitting) prompted "unsaved changes" AGAIN for
    // edits the user had already chosen to throw away. Clearing it here covers every
    // caller at once instead of patching each confirm site.
    set((s) => ({
      activeDocumentId: null,
      activeDocumentTitle: null,
      editable: false,
      isNewUnsaved: false,
      dirty: false,
      unsavedBuffers: {},
      documentStateRevision: s.documentStateRevision + 1,
    }))
  },

  closeWorkspace: () => {
    if (selectFileLocked(get())) return false
    // ADR-0040: a memory-only draft may live in a BACKGROUND tab while the active document is
    // file-backed. Delete every such store row, otherwise the at-most-one-draft rule stays latched.
    // The global flag also covers the legacy no-tab renderer (direct setter / older callers).
    const draftIds = new Set(
      useTabsStore
        .getState()
        .tabs.filter((tab) => tab.isNewUnsaved)
        .map((tab) => tab.documentId),
    )
    const activeId = get().activeDocumentId
    if (get().isNewUnsaved && activeId) draftIds.add(activeId)
    for (const id of draftIds) void deleteUnsavedDraft(id)
    // ADR-0040: closing the workspace discards every tab's draft, not just the active one.
    for (const bufferId of Object.keys(get().unsavedBuffers)) get().clearUnsavedBuffer(bufferId)
    useTabsStore.getState().reset()
    // ADR-0042: the global stack belongs to the workspace session. Closing it must clear every
    // entry (including external-mode ones that pruneOutOfRoot deliberately keeps on a switch),
    // otherwise Back/Forward revives documents from a workspace that no longer exists.
    useNavigationHistory.getState().reset()
    clearWorkspaceRoot()
    set((s) => ({
      activeDocumentId: null,
      activeDocumentTitle: null,
      workspaceRoot: null,
      editable: false,
      isNewUnsaved: false,
      dirty: false,
      pendingMatch: null,
      editorScrollTop: null,
      editorScrollTopReader: null,
      pendingScrollTop: null,
      unsavedBuffers: {},
      externalChanges: {},
      documentStateRevision: s.documentStateRevision + 1,
      sidebarView: 'files',
      ...initialSearch,
    }))
    return true
  },

  viewMode: 'split',
  setViewMode: (mode) => set({ viewMode: mode }),
  cycleViewMode: () => {
    const current = get().viewMode
    const idx = VIEW_MODE_ORDER.indexOf(current)
    const next = VIEW_MODE_ORDER[(idx + 1) % VIEW_MODE_ORDER.length]
    set({ viewMode: next })
  },

  searchOpen: false,
  setSearchOpen: (open) => set({ searchOpen: open }),
  searchQuery: '',
  setSearchQuery: (q) => set({ searchQuery: q }),
  searchInclude: '',
  setSearchInclude: (v) => set({ searchInclude: v }),
  searchExclude: '',
  setSearchExclude: (v) => set({ searchExclude: v }),
  searchMatchCase: false,
  setSearchMatchCase: (v) => set({ searchMatchCase: v }),
  searchWholeWord: false,
  setSearchWholeWord: (v) => set({ searchWholeWord: v }),
  searchRegexp: false,
  setSearchRegexp: (v) => set({ searchRegexp: v }),
  searchReplaceText: '',
  setSearchReplaceText: (v) => set({ searchReplaceText: v }),
  searchReplaceOpen: false,
  setSearchReplaceOpen: (v) => set({ searchReplaceOpen: v }),
  searchDetailsOpen: false,
  setSearchDetailsOpen: (v) => set({ searchDetailsOpen: v }),
  searchFocusNonce: 0,
  requestSearchFocus: () => set((s) => ({ searchFocusNonce: s.searchFocusNonce + 1 })),
  searchScopeFocusNonce: 0,
  requestScopeFocus: () => set((s) => ({ searchScopeFocusNonce: s.searchScopeFocusNonce + 1 })),
  panelFocusNonce: 0,
  requestPanelFocus: () => set((s) => ({ panelFocusNonce: s.panelFocusNonce + 1 })),

  pendingMatch: null,
  setPendingMatch: (m) => set({ pendingMatch: m }),

  editorSelection: null,
  setEditorSelection: (range) => set({ editorSelection: range }),

  editorScrollTop: null,
  setEditorScrollTop: (top) => set({ editorScrollTop: top }),
  editorScrollTopReader: null,
  setEditorScrollTopReader: (reader) => set({ editorScrollTopReader: reader }),
  pendingScrollTop: null,
  setPendingScrollTop: (pending) => set({ pendingScrollTop: pending }),

  unsavedBuffers: {},
  documentStateRevision: 0,
  reportUnsavedBuffer: (id, content, title, baseline) => {
    // ADR-0041: the first dirty transition makes an unpinned tab permanent. Pinning by DOCUMENT id
    // covers both the active editor and background reports made while the user switches tabs.
    useTabsStore.getState().pinTabByDocumentId(id)
    set((s) => {
      const previous = s.unsavedBuffers[id]
      const revision = (previous?.revision ?? 0) + 1
      return {
        unsavedBuffers: {
          ...s.unsavedBuffers,
          [id]: {
            content,
            title: title ?? previous?.title ?? '',
            revision,
            // Freeze the baseline on the first dirty transition only, so later keystrokes
            // and external disk changes cannot silently re-anchor the dirty state.
            baselineContent: previous ? previous.baselineContent : baseline?.content,
            baselineTitle: previous ? previous.baselineTitle : baseline?.title,
          },
        },
        documentStateRevision: s.documentStateRevision + 1,
      }
    })
  },
  clearUnsavedBuffer: (id) =>
    set((s) => {
      if (!id || !(id in s.unsavedBuffers)) return {}
      const next = { ...s.unsavedBuffers }
      delete next[id]
      return { unsavedBuffers: next, documentStateRevision: s.documentStateRevision + 1 }
    }),
  isTabDirty: (documentId) => Boolean(documentId && get().unsavedBuffers[documentId]),
  closeTabDocument: (documentId, isNewUnsaved) => {
    // A memory-only draft has no disk row; closing its tab must delete the store entry
    // (the old closeDocument() did this), otherwise the at-most-one-draft rule stays latched.
    if (isNewUnsaved ?? get().isNewUnsaved) void deleteUnsavedDraft(documentId)
    get().clearUnsavedBuffer(documentId)
    get().clearExternalChange(documentId)
    set((s) => ({ dirty: s.activeDocumentId === documentId ? false : s.dirty }))
  },
  bumpDocumentState: () => set((s) => ({ documentStateRevision: s.documentStateRevision + 1 })),

  theme: 'system',
  setTheme: (theme) => set({ theme }),

  language: resolveInitialLanguage(),
  setLanguage: (language) => {
    setStoredLanguage(language)
    set({ language })
  },

  newDocOpen: false,
  setNewDocOpen: (open) => set({ newDocOpen: open }),

  aboutOpen: false,
  setAboutOpen: (open) => set({ aboutOpen: open }),

  dirty: false,
  setDirty: (dirty) => {
    // ADR-0041: any dirty transition — including paths that only flip the flag — pins the active
    // unpinned. `reportUnsavedBuffer` additionally covers background documents by document id.
    if (dirty) {
      const id = get().activeDocumentId
      if (id) useTabsStore.getState().pinTabByDocumentId(id)
    }
    set({ dirty })
  },

  saving: false,
  setSaving: (saving) => set({ saving }),

  printing: false,
  setPrinting: (printing) => set({ printing }),

  justSaved: false,
  setJustSaved: (justSaved) => set({ justSaved }),

  externalChanges: {},
  setExternalChange: (change, promptOnActive = false) =>
    set((s) => {
      if (!change) return { externalChanges: {} }
      return {
        externalChanges: {
          ...s.externalChanges,
          [change.id]: { ...change, promptOnActive },
        },
      }
    }),
  clearExternalChange: (id) =>
    set((s) => {
      if (!id) return { externalChanges: {} }
      if (!(id in s.externalChanges)) return {}
      const next = { ...s.externalChanges }
      delete next[id]
      return { externalChanges: next }
    }),

  fileDetailsId: null,
  setFileDetailsId: (id) => set({ fileDetailsId: id }),

  exportOpen: false,
  // Closing the export dialog is always allowed; OPENING one while printing is not (it is another
  // document-mutating surface). R5 plan A fine-grained print-mode lock.
  setExportOpen: (open) => {
    // Only the OPENING of the dialog is refused while locked; CLOSING must stay open or the dialog
    // could never release once `fileLocked` is true (the lock includes `exportOpen` itself).
    if (open && selectFileLocked(get())) return
    set({ exportOpen: open })
  },

  exportReady: false,
  setExportReady: (v) => set({ exportReady: v }),

  exporting: false,
  setExporting: (v) => set({ exporting: v }),

  pendingFileAction: null,
  requestFileAction: (a) => set({ pendingFileAction: a }),

  dialogOpen: false,
  setDialogOpen: (dialogOpen) => set({ dialogOpen }),

  isNewUnsaved: false,
  setIsNewUnsaved: (v) => set({ isNewUnsaved: v }),
}))

// Mirror the file-locked capability to the native menu. Centralised here so adding a future trigger
// source means editing ONLY the `selectFileLocked` expression above — no caller, IPC bridge, or menu
// handler changes (the "one place" rule of the fileLocked capability). `window.api` may be absent under
// unit tests (hence the optional chains); a failing mirror must never break the store update, so it is
// swallowed like the old in-place bridge was.
useUIStore.subscribe((s, prev) => {
  const next = selectFileLocked(s)
  if (next === selectFileLocked(prev)) return
  try {
    window.api?.menu?.setFileLocked?.(next)
  } catch (err) {
    console.error('Failed to mirror fileLocked to the native menu', err)
  }
})

// e2e test hook: expose the real UI store (dev only, tree-shaven from prod builds)
// so end-to-end tests can drive the same store instance the app uses.
// The `false` branch (production builds) is unreachable under unit tests because
// `import.meta.env.DEV` is inlined to `true` in the test environment; it is
// exercised by the production build instead, so we exclude it from branch coverage.
/* v8 ignore next 3 */
if (import.meta.env.DEV) {
  ;(window as unknown as { __uiStore?: typeof useUIStore }).__uiStore = useUIStore
}
