import React, { useEffect, useRef, useCallback, useMemo, useState } from 'react'
import {
  Edit3,
  Eye,
  Columns,
  GripVertical,
  X,
  FolderOpen,
  Plus,
  Copy,
  Search,
  PenLine,
} from 'lucide-react'
import { cn, baseName, dirName, displayTitle, stripMarkdownExt } from '../../lib/utils'
import { switchWorkspace } from '../../lib/workspaceSwitch'
import { useUIStore, selectFileLocked, confirmWithLock } from '../../store/ui'
import { useTabsStore } from '../../store/tabs'
import {
  useDocument,
  useUpdateDocument,
  useOpenPaths,
  useOpenFolder,
  useSaveDocumentAs,
  useReloadDocument,
  createDraft,
  useHasMemoryOnlyDraft,
} from '../../hooks/useDocuments'
import { MarkdownEditor } from './MarkdownEditor'
import { MarkdownPreview } from '../preview/MarkdownPreview'
import { PreviewToolbar } from '../preview/PreviewToolbar'
import { EditorPaneBar } from './EditorPaneBar'
import { GlobalToolbar } from './GlobalToolbar'
import { Button } from '../ui/button'
import { TabBar } from '../ui/tab-bar'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../ui/dialog'
import { useLocalDocument } from '../../hooks/useLocalDocument'
import { isDirInFolder } from '../../../../../shared/fileUtils'
import { VIEW_MODE_ORDER, type ViewMode } from '../../types'
import { useT } from '../../i18n'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
} from '../ui/context-menu'
import { FileMenuItems, type DocMenuActions } from './FileMenuItems'
import { InputContextMenu } from '../ui/input-context-menu'
import { hasModalSurface, isEditableTarget, isFindWidgetField } from '../../lib/shortcut-scope'

// Reveal a path in the system file manager. Failures (a file deleted outside the app) are
// swallowed so they never surface as an unhandled rejection
function revealInFolder(target: string): void {
  void Promise.resolve(window.api.app.showInFolder(target)).catch(() => {})
}

// Decide which pane's find surface a window-level Ctrl/Cmd+F should open.
//  - preview-only  -> always the preview (it is the only pane rendered)
//  - edit-only     -> always the editor (the preview pane is display:none there)
//  - split         -> whichever pane the user last interacted with. The preview is a
//                     NON-FOCUSABLE <div>, so document.activeElement cannot answer this; we track
//                     the last pointerdown per pane instead. Routing purely by viewMode sent the
//                     user to the editor's find even while they were clicking in the visible
//                     preview (the reported bug); the editor searches the markdown SOURCE while
//                     the preview find searches the RENDERED text, so the wrong target is a real
//                     behavioural difference, not just a misplaced popup.
function findTargetPane(
  viewMode: ViewMode,
  lastPane: 'editor' | 'preview' | null,
): 'editor' | 'preview' {
  if (viewMode === 'preview') return 'preview'
  if (viewMode === 'edit') return 'editor'
  return lastPane === 'preview' ? 'preview' : 'editor'
}

// `isEditableTarget` / `isFindWidgetField` are provided by '../../lib/shortcut-scope' (shared with
// App.tsx's Ctrl/Cmd+B guard), so the editor-pane-local copy was removed.

/**
 * The three exclusive view modes, in the order the toolbar renders them.
 *
 * They are an ARIA **radio group**, not three independent toggles: exactly one is active at a
 * time, so the group is a single Tab stop (roving tabindex) and the arrow keys move AND select
 * (ARIA APG, radio group pattern). The shared order lives in `VIEW_MODE_ORDER` (imported from
 * `../../types`), also used by the store's `cycleViewMode` so the radio order and the menu cycle
 * never drift apart.
 */

export function EditorPane(): React.ReactElement {
  // Field-scoped selectors: an identity selector re-renders on every keystroke (ADR-0033).
  const activeDocumentId = useUIStore((s) => s.activeDocumentId)
  const viewMode = useUIStore((s) => s.viewMode)
  const editable = useUIStore((s) => s.editable)
  // R5 plan A: while the system print dialog is up the document is locked (read-only), but the
  // main window stays enabled so the PREVIEW pane can be scrolled. The lock is UI-level, not a
  // whole-window disable — see store/ui.ts for the switch/close guards.
  const fileLocked = useUIStore(selectFileLocked)
  // App.tsx records a pending external-change entry for EVERY document the watcher reports.
  // Show the prompt for the active document when the event arrived while it was active, or
  // when a non-active document with a dirty draft is activated (the user must choose between
  // reloading and discarding the draft, or keeping it).
  const externalChange = useUIStore((s) =>
    s.activeDocumentId ? s.externalChanges[s.activeDocumentId] : undefined,
  )
  const hasDraftForActive = useUIStore((s) =>
    s.activeDocumentId ? Boolean(s.unsavedBuffers[s.activeDocumentId]) : false,
  )
  const showExternalDialog = Boolean(
    externalChange && (externalChange.promptOnActive || hasDraftForActive),
  )
  // Actions are stable references created once by the store initializer, so reading them via
  // getState() avoids an unnecessary subscription (Vercel rerender-defer-reads).
  const { setViewMode, closeDocument, clearExternalChange } = useUIStore.getState()
  const { t } = useT()
  // Radio-group plumbing for the view-mode control: the refs let the arrow handler move DOM focus
  // to the radio it just selected (the roving tabindex alone moves the *tab stop*, not the focus).
  const viewModeRefs = useRef<(HTMLButtonElement | null)[]>([])
  const onViewModeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const cur = VIEW_MODE_ORDER.indexOf(viewMode)
      let next = -1
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        next = (cur + 1) % VIEW_MODE_ORDER.length
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        next = (cur - 1 + VIEW_MODE_ORDER.length) % VIEW_MODE_ORDER.length
      } else if (e.key === 'Home') {
        next = 0
      } else if (e.key === 'End') {
        next = VIEW_MODE_ORDER.length - 1
      }
      if (next < 0) return
      e.preventDefault()
      setViewMode(VIEW_MODE_ORDER[next])
      viewModeRefs.current[next]?.focus()
    },
    [viewMode, setViewMode],
  )
  // Resident search jump (Phase 4): when a search hit is clicked, openDocumentWithMatch stores
  // the target offset here; we hand it to the editor, which selects + scrolls once the document
  // content has loaded, then calls back to clear it.
  const pendingMatch = useUIStore((s) => s.pendingMatch)
  const consumeMatch = useCallback(() => useUIStore.getState().setPendingMatch(null), [])
  // Stable across unrelated renders: this object feeds MarkdownEditor's sync effect, whose
  // full-document re-dispatch would otherwise run on every render while a jump is pending
  // (Vercel rerender-dependencies / rerender-memo-with-default-value).
  // A pending match belongs to ONE document (ADR-0042): closing that tab or switching away can
  // leave it stale, and applying its character offsets to another document would jump the caret
  // to an unrelated place. Ignore it until the matching document is active again.
  const selectionOffset = useMemo(
    () =>
      pendingMatch && pendingMatch.id === activeDocumentId
        ? { from: pendingMatch.start, to: pendingMatch.end }
        : null,
    [pendingMatch, activeDocumentId],
  )
  const previewContentRef = useRef<HTMLDivElement>(null)
  // Which pane the user last interacted with. The preview is a non-focusable <div>, so focus
  // cannot identify the active pane; this ref (fed by each pane's onPointerDown) is what routes
  // Ctrl/Cmd+F to the right find surface in split mode. A ref (not state) is deliberate: it is
  // only read inside the keydown handler, so it must not trigger a re-render.
  const lastPaneRef = useRef<'editor' | 'preview' | null>(null)
  const { data: doc, isLoading } = useDocument(activeDocumentId)
  const updateMut = useUpdateDocument()
  const saveAsMut = useSaveDocumentAs()
  const reloadMut = useReloadDocument()
  const openPathsMut = useOpenPaths()
  const openFolderMut = useOpenFolder()
  // At most one unsaved draft: once a memory-only document exists, New Draft is disabled here too
  // (the editor empty-state menu is its own visible control for the same rule).
  const draftExists = useHasMemoryOnlyDraft()

  const {
    localContent,
    localTitle,
    setLocalTitle,
    editingTitle,
    startTitleEdit,
    cancelTitleEdit,
    handleContentChange,
    commitDraft,
    getAuthoritativeContent,
    handleTitleSave,
    dirty,
    markSaved,
    toDiskFormat,
    getEol,
  } = useLocalDocument(doc)

  // The editor owns a per-document session that aborts its pending debounce on switch, so a
  // late preview echo can never reach here. Both callbacks are plain text sinks: no document id,
  // no identity comparison. That is the acceptance criterion for the isolation design (ADR-0033).
  // NOTE: these hooks MUST stay up here with the other hooks — EditorPane has early returns below.
  const onImmediateChange = useCallback((text: string) => commitDraft(text), [commitDraft])
  const onEditorChange = useCallback(
    (text: string) => handleContentChange(text),
    [handleContentChange],
  )

  // Mirror the active document's title into the store: the unsaved-switch guard runs in the store,
  // which has no access to the document object, and a prompt that cannot name the file it is about
  // to discard leaves the user guessing.
  const setActiveDocumentTitle = useUIStore((s) => s.setActiveDocumentTitle)
  useEffect(() => {
    setActiveDocumentTitle(doc?.title ?? null)
  }, [doc?.id, doc?.title, setActiveDocumentTitle])

  // "Keep editing" from the unsaved-switch guard asks for the cursor back. Without this the user
  // chooses to keep their edits and is left staring at the row they clicked, with their unsaved
  // text scrolled off-screen — indistinguishable from losing it.
  useEffect(() => {
    const onFocusRequest = () => {
      document.querySelector<HTMLElement>('.cm-content')?.focus()
    }
    document.addEventListener('editor:focus-request', onFocusRequest)
    return () => document.removeEventListener('editor:focus-request', onFocusRequest)
  }, [])

  // Save / Save As: hold the title draft in a ref so callbacks don't capture a stale closure.
  // CONTENT deliberately does NOT come from `localContent` (the 400ms-throttled preview mirror):
  // getAuthoritativeContent() is the keystroke-frame text. Syncing content here on every render
  // would overwrite a fresh keystroke with the lagging preview value — the "Ctrl+S within 400ms
  // saves stale text" bug. See docs/adr/0033-editor-draft-session-isolation.md.
  const draftRef = useRef({ localTitle })
  useEffect(() => {
    draftRef.current.localTitle = localTitle
  }, [localTitle])

  const handleSaveAs = useCallback(async () => {
    const id = useUIStore.getState().activeDocumentId
    // The Save As menu item is only registered/enabled when a document is active,
    // so `id` is never null here defensive guard only
    /* v8 ignore next -- defensive: the save-as menu item is only registered/enabled when a document is active, so id is never null */
    if (!id) return
    // In read-only mode, block Save As and prompt the user to switch to edit mode
    // (the menu item is disabled in read-only mode, so this is never hit) defensive
    /* v8 ignore next -- defensive: the save-as menu item is disabled in read-only mode, so this is never hit */
    if (!useUIStore.getState().editable) return
    const localContent = getAuthoritativeContent()
    const { localTitle } = draftRef.current
    // Save As offers the name the title bar shows, so accepting the default cannot
    // silently discard a rename the user typed but has not saved yet. The draft name
    // is the DISPLAY name, so it already carries the file's own extension (`.md` for
    // an unnamed draft, but equally `.txt` for a document saved as one); only a draft
    // that was never named needs a default.
    const draftName = localTitle.trim() || 'Untitled.md'
    // Rebuilt inside the document's own folder instead of reusing `filePath` verbatim,
    // so the renamed name REPLACES the current file name rather than appending to it.
    const defaultPath = doc?.filePath ? `${dirName(doc.filePath)}/${draftName}` : draftName
    // Save As: follow the source document's on-disk line ending (the new file is a copy of this document)
    const eol = doc?.filePath
      ? // v8 mis-attributes the executed `await .catch` branch of this ternary to
        // the `:` line below, so it reports the `?` line as uncovered even though the
        // Save As test asserts the eol call runs. Mirror of the identical handleSave
        // expression (line 165) which v8 records correctly a known v8 quirk
        /* v8 ignore next -- v8 mis-attributes the executed `await .catch` of this ternary branch to the `:` line, so it reports this branch as uncovered even though the Save As test asserts eol runs */
        await window.api.documents.eol(doc.filePath).catch(() => getEol())
      : getEol()
    let newFilePath: string | null
    try {
      newFilePath = await window.api.dialog.saveFile(defaultPath)
    } catch {
      return
    }
    if (!newFilePath) return
    // Save As to a location OUTSIDE the current root re-roots the workspace (ADR-0023). Asked
    // BEFORE the write: after it, refusing would leave the user with a file on disk that the app
    // refuses to acknowledge as open.
    const currentRoot = useUIStore.getState().workspaceRoot
    if (currentRoot && !isDirInFolder(newFilePath, currentRoot)) {
      const ok = await confirmWithLock({
        message: t('app.saveAsReroot'),
        okText: t('app.confirmContinue'),
        cancelText: t('app.cancel'),
      })
      if (!ok) return
    }
    useUIStore.getState().setSaving(true)
    try {
      const updated = await saveAsMut.mutateAsync({
        id,
        filePath: newFilePath,
        updates: {
          // The stored title is extension-free the main process re-appends the file's
          // own extension when it renames so strip the one the title bar shows
          title: stripMarkdownExt(localTitle.trim()) || 'Untitled',
          content: toDiskFormat(localContent, eol),
        },
      })
      /* v8 ignore next -- defensive: the saveAs IPC always resolves to a Document on success; the null branch is only hit on a contract violation (saveAs returning null), which is unreachable in normal flow */
      if (updated) {
        markSaved(updated.content, displayTitle(updated))
        useUIStore.getState().setJustSaved(true)
        // ADR-0040: edit state belongs to the active tab (document now lives at the chosen path).
        const tabs = useTabsStore.getState()
        if (tabs.activeTabId) {
          tabs.updateTab(tabs.activeTabId, {
            title: displayTitle(updated),
            isNewUnsaved: false,
          })
        }
        // The re-root itself: setting the root clears the store, so the file is re-opened through
        // the normal open path (which re-imports it and activates it).
        if (currentRoot && !isDirInFolder(newFilePath, currentRoot)) {
          await openPathsMut.mutateAsync([updated.filePath])
        }
      }
    } catch (e) {
      console.error('Save As failed', e)
      window.alert(t('app.saveFailed'))
    } finally {
      useUIStore.getState().setSaving(false)
    }
  }, [doc, saveAsMut, markSaved, getEol, toDiskFormat, getAuthoritativeContent, t, openPathsMut])

  const handleSave = useCallback(async () => {
    const id = useUIStore.getState().activeDocumentId
    // The Save menu item is only registered/enabled when a document is active,
    // so `id` is never null here defensive guard only
    /* v8 ignore next -- defensive: the save menu item is only registered/enabled when a document is active, so id is never null */
    if (!id) return
    // In read-only mode, block saving and prompt the user to switch to edit mode
    // (the menu item is disabled in read-only mode, so this is never hit) defensive
    /* v8 ignore next -- defensive: the save menu item is disabled in read-only mode, so this is never hit */
    if (!useUIStore.getState().editable) return
    // A brand-new in-app document hasn't been placed at a user-chosen path yet: the first Save
    // must prompt for a path (Save As) instead of silently overwriting the default-location file.
    if (useUIStore.getState().isNewUnsaved) {
      await handleSaveAs()
      return
    }
    const localContent = getAuthoritativeContent()
    const { localTitle } = draftRef.current
    // Re-read the on-disk line ending at save time as the final source of truth (don't depend on
    // whether the async effect finished or the store is clean)
    const eol = doc?.filePath
      ? await window.api.documents.eol(doc.filePath).catch(() => getEol())
      : getEol()
    useUIStore.getState().setSaving(true)
    try {
      const updated = await updateMut.mutateAsync({
        id,
        updates: {
          // Extension-free: see the Save As comment above.
          title: stripMarkdownExt(localTitle.trim()) || 'Untitled',
          content: toDiskFormat(localContent, eol),
        },
      })
      if (updated) {
        markSaved(updated.content, displayTitle(updated))
        useUIStore.getState().setJustSaved(true)
      }
    } catch (e) {
      console.error('Save failed', e)
      window.alert(t('app.saveFailed'))
    } finally {
      useUIStore.getState().setSaving(false)
    }
  }, [updateMut, handleSaveAs, markSaved, doc, getEol, toDiskFormat, getAuthoritativeContent, t])

  const handleReload = useCallback(async () => {
    const id = useUIStore.getState().activeDocumentId
    // The Reload menu item is only registered/enabled when a document is active,
    // so `id` is never null here defensive guard only
    /* v8 ignore next -- defensive: the reload menu item is only registered/enabled when a document is active, so id is never null */
    if (!id) return
    useUIStore.getState().setSaving(true)
    try {
      const updated = await reloadMut.mutateAsync(id)
      if (updated) {
        markSaved(updated.content, displayTitle(updated))
        useUIStore.getState().setJustSaved(true)
        useUIStore.getState().clearExternalChange(id)
      } else {
        window.alert(t('app.fileGone'))
        useUIStore.getState().clearExternalChange(id)
      }
    } catch (e) {
      console.error('Reload failed', e)
      // A discard-on-switch-to-read-only already dropped the in-memory edits, so a silent
      // failure here would leave stale text on screen with dirty === false and no way for the
      // user to notice. Native window.alert is OS-modal (not the ADR-0009 app-modal dialog,
      // which is reserved for unsaved decisions); focus returns to the renderer on close.
      window.alert(t('app.reloadFailed'))
    } finally {
      useUIStore.getState().setSaving(false)
    }
  }, [reloadMut, markSaved, t])

  // Close button: confirm first if the ACTIVE TAB has unsaved changes (ADR-0040).
  const handleClose = useCallback(async () => {
    const tabs = useTabsStore.getState()
    const activeTab = tabs.tabs.find((tab) => tab.id === tabs.activeTabId)
    const dirty = activeTab
      ? useUIStore.getState().isTabDirty(activeTab.documentId)
      : useUIStore.getState().dirty
    if (dirty) {
      const ok = await confirmWithLock({
        message: t('app.unsavedClose'),
        okText: t('app.confirmDiscard'),
        cancelText: t('app.confirmKeep'),
      })
      if (!ok) return
    }
    if (!activeTab) {
      // Legacy/direct-setter flows (unit tests, pre-tab callers): close the doc as before.
      closeDocument()
      return
    }
    useUIStore.getState().closeTabDocument(activeTab.documentId, activeTab.isNewUnsaved)
    tabs.closeTab(activeTab.id)
  }, [closeDocument, t])

  // Menu (Save / Save As / Reload): register the listeners with the current handler closures.
  // Re-register whenever a handler identity changes (they depend on doc / mutation fns), which
  // keeps the menu actions in sync without holding the latest implementation in a mutable ref.
  useEffect(() => {
    const rmSave = window.api.onMenuEvent('save', () => void handleSave())
    const rmSaveAs = window.api.onMenuEvent('save-as', () => void handleSaveAs())
    const rmReload = window.api.onMenuEvent('reload', () => void handleReload())
    return () => {
      rmSave()
      rmSaveAs()
      rmReload()
    }
  }, [handleSave, handleSaveAs, handleReload])

  // Global Ctrl/Cmd+H opens the editor's find-and-replace panel; Shift+Ctrl/Cmd+H replaces
  // all matches of the current query. The CodeMirror search panel already includes a replace
  // field, so the same panel serves both Ctrl+F and Ctrl+H. Listening on window (not the
  // CodeMirror keymap) means it works without editor focus; CodeMirror has no Mod-h binding,
  // so the event always reaches this listener.
  //
  // Ctrl/Cmd+F is routed here too (bug: it used to be only CodeMirror's `searchKeymap`, which
  // fires solely while the editor content itself holds focus — clicking the sidebar, the title
  // bar or the preview left find completely dead, and the preview is a non-focusable div so its
  // own keydown listener could never fire). The surface is chosen by view mode, not by focus:
  // the user is looking at the preview when the preview is all there is to look at.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      // A window listener sees every key in the app, so it must be told when it does NOT own the
      // key. While a modal surface is open the keyboard belongs to that surface (VS Code `when`
      // clauses / the WAI-ARIA modal-dialog pattern): a background shortcut must not fire — and
      // must not swallow the key either, hence returning WITHOUT preventDefault. Otherwise
      // Ctrl/Cmd+F would open a find panel hidden behind the dialog and look like a dead key.
      if (hasModalSurface(document)) return
      const key = e.key.toLowerCase()
      // Don't hijack plain find/replace while the caret is in a text field that is NOT the editor's own
      // content (ADR-0023 / G5): e.g. Ctrl/Cmd+F inside the resident sidebar search box must NOT yank
      // focus to the editor find widget. The field keeps the key — return WITHOUT preventDefault so its
      // own behaviour is untouched. Two exemptions keep the editor's own shortcuts working:
      //   - `.cm-content` (the editor's own surface) is exempt via `isEditableTarget`.
      //   - the find & replace widget's own inputs are exempt via `isFindWidgetField`: focus sits in
      //     the find input the moment the panel opens, so without this arm the re-open path
      //     (Ctrl/Cmd+H expanding an already-open panel) would be unreachable.
      if (isEditableTarget(document.activeElement) && !isFindWidgetField(document.activeElement))
        return
      if (key === 'h') {
        // Replace is editor-only (Q2): the preview has no replace field, so when the ACTIVE pane is
        // the preview this key has no target — stand down WITHOUT preventDefault (don't swallow it,
        // don't open a panel over the pane the user is actually in). The target is resolved with the
        // SAME predicate as the Ctrl/Cmd+F branch below, so both shortcuts route by pane
        // identically. The original G4 fix only tested `viewMode === 'preview'`, which left the
        // split-mode + preview-focused cell hijacking the key to the editor.
        if (findTargetPane(useUIStore.getState().viewMode, lastPaneRef.current) === 'preview')
          return
        e.preventDefault()
        document.dispatchEvent(
          new CustomEvent(e.shiftKey ? 'markdown:replaceAll' : 'markdown:replace'),
        )
      } else if (key === 'f' && !e.shiftKey) {
        // Ctrl/Cmd+Shift+F is not this handler's key: it opens the Search view and is owned by the
        // app shell (App.tsx), which claims it from a capture-phase listener. Excluding shiftKey
        // EXPLICITLY (rather than relying on the shell's stopPropagation winning the race) keeps that
        // ownership honest — without it this branch would also fire `markdown:find`, and the two
        // surfaces would agree only by accident of which listener happened to run first.
        e.preventDefault()
        const target = findTargetPane(useUIStore.getState().viewMode, lastPaneRef.current)
        document.dispatchEvent(
          new CustomEvent(target === 'preview' ? 'preview:find' : 'markdown:find'),
        )
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Consume a pending file action requested by another component (the sidebar's "Rename"
  // menu; the status bar's save/save-as/reload items). Each action is
  // dispatched to its handler once the active document is fully loaded; the request is cleared
  // after dispatch (or immediately when the action is not allowed in the current mode / not ready).
  const pendingFileAction = useUIStore((s) => s.pendingFileAction)
  const requestFileAction = useUIStore((s) => s.requestFileAction)
  useEffect(() => {
    if (!pendingFileAction) return
    if (pendingFileAction.type === 'rename') {
      if (pendingFileAction.id !== activeDocumentId) return
      if (!doc || isLoading) return
      if (!editable) {
        requestFileAction(null)
        return
      }
      startTitleEdit()
      requestFileAction(null)
      return
    }
    // save / saveAs / reload: act on the currently active document.
    if (!doc || isLoading) return
    // Reload stays available in read-only mode, just like the native menu and the toolbar:
    // discarding on switch-to-read-only flips editable BEFORE requesting the reload. Save and
    // Save As still need edit mode — read-only has no draft worth persisting.
    if (!editable && pendingFileAction.type !== 'reload') {
      requestFileAction(null)
      return
    }
    // After the rename branch above and the mode gate, the only remaining pendingFileAction
    // types are save/saveAs/reload (rename is handled and returns).
    switch (pendingFileAction.type) {
      case 'save':
        void handleSave()
        break
      case 'saveAs':
        void handleSaveAs()
        break
      case 'reload':
        void handleReload()
        break
    }
    requestFileAction(null)
  }, [
    pendingFileAction,
    activeDocumentId,
    doc,
    isLoading,
    editable,
    startTitleEdit,
    requestFileAction,
    handleSave,
    handleSaveAs,
    handleReload,
  ])

  const handleOpenFile = useCallback(async () => {
    const filePaths = await window.api.dialog.openFiles()
    if (filePaths.length) openPathsMut.mutate(filePaths)
  }, [openPathsMut])

  const handleOpenFolder = useCallback(async () => {
    const folderPath = await window.api.dialog.openFolderPath()
    if (folderPath) openFolderMut.mutate(folderPath)
  }, [openFolderMut])

  // Clicking a folder segment in the breadcrumb navigates the sidebar to that directory.
  // `segments` is the path split on `/` with empty parts removed, so for POSIX paths the
  // leading root `/` is also removed and must be prepended back. For Windows drive paths,
  // the drive letter (e.g. `D:`) is kept as the first segment; clicking it should resolve
  // to `D:/`, so we restore the trailing slash in that case.
  // NOTE: UNC paths (//server/share/...) are NOT supported they start with `/` and are
  // treated as POSIX absolute paths here (and by the store's `isInFolder`), so the leading
  // `//` is dropped and navigation would be wrong. This mirrors the rest of the codebase,
  // which also does not handle UNC paths.
  // Absolute directory path represented by breadcrumb segment `index` shared by the
  // click handler and the segment's context menu
  // `doc` is guaranteed non-null here: the breadcrumb only renders when `doc.filePath`
  // exists, and the render body already accesses `doc.filePath` unguarded. A defensive
  // `if (!doc?.filePath) return` would be an unreachable branch.
  const segmentDir = useCallback(
    (segments: string[], index: number) => {
      const norm = doc!.filePath.replace(/\\/g, '/')
      const isPosixAbs = norm.startsWith('/')
      const isWinAbs = /^[a-zA-Z]:\//.test(norm)
      const prefix = isPosixAbs ? '/' : ''
      let dirPath = prefix + segments.slice(0, index + 1).join('/')
      if (isWinAbs && index === 0) {
        dirPath += '/'
      }
      return dirPath
    },
    [doc],
  )

  const handleNavigateToSegment = useCallback(
    (segments: string[], index: number) => {
      void switchWorkspace(segmentDir(segments, index))
    },
    [segmentDir],
  )

  // Copy the full path or just the file name from the breadcrumb.
  const handleCopyPath = useCallback(
    async (mode: 'full' | 'name') => {
      if (!doc?.filePath) return
      const text = mode === 'full' ? doc.filePath : baseName(doc.filePath)
      try {
        await window.api.clipboard.writeText(text)
      } catch {
        // ignore copy failures
      }
    },
    [doc],
  )

  // Shared file-menu action set for the title-bar file name and the path breadcrumb
  // Both surfaces feed the SAME FileMenuItems definition so the
  // two menus can never drift apart. Path items are greyed out by the caller when the doc is
  // a memory-only draft (no filePath), so the disabled guards make `doc?.filePath as string`
  // safe to pass here.
  const docFileActions: DocMenuActions = {
    rename: startTitleEdit,
    copyFileName: () => void handleCopyPath('name'),
    copyFullPath: () => void handleCopyPath('full'),
    showInFolder: () => revealInFolder(doc?.filePath as string),
    openInNewWindow: () => {
      if (doc?.filePath) void window.api.app.openInNewWindow(doc.filePath)
    },
    save: () => void handleSave(),
    saveAs: () => void handleSaveAs(),
    reload: () => void handleReload(),
    details: () =>
      useUIStore.getState().setFileDetailsId(useUIStore.getState().activeDocumentId as string),
    exportHtml: () => useUIStore.getState().setExportOpen(true),
  }

  // Split view: draggable divider. splitRatio is the editor's width fraction (0–1).
  const splitContainerRef = useRef<HTMLDivElement>(null)
  const [splitRatio, setSplitRatio] = useState(0.5)
  const isSplitDragging = useRef(false)
  // Ref for the right-click edit menu while the title is being renamed
  const titleInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!isSplitDragging.current || !splitContainerRef.current) return
      const rect = splitContainerRef.current.getBoundingClientRect()
      const ratio = (e.clientX - rect.left) / rect.width
      setSplitRatio(Math.max(0.2, Math.min(0.8, ratio)))
    }
    const onUp = () => {
      if (!isSplitDragging.current) return
      isSplitDragging.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
    return () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
  }, [splitRatio])

  const startSplitDrag = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    isSplitDragging.current = true
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }, [])

  if (!activeDocumentId) {
    return (
      <div className="flex-1 flex flex-col min-w-0 bg-[var(--color-surface)]">
        <TabBar />
        <div
          data-testid="global-bar"
          className="titlebar-drag flex items-center justify-between px-3 border-b border-[var(--color-border)] bg-[var(--color-surface-overlay)] shrink-0"
          style={{ height: 'var(--titlebar-height)' }}
        >
          <GlobalToolbar
            onSave={handleSave}
            onSaveAs={handleSaveAs}
            onReload={handleReload}
            onClose={handleClose}
            savePending={updateMut.isPending}
            saveAsPending={saveAsMut.isPending}
            reloadPending={reloadMut.isPending}
          />
          <div className="flex-1" />
        </div>
        {/* Empty state right-click menu . The pane has no document yet, so the only useful actions are the ones that create or find one */}
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              className="flex-1 flex items-center justify-center"
              data-testid="editor-empty-state"
            >
              <div className="text-center animate-fade-in">
                <div className="w-16 h-16 rounded-2xl bg-[var(--color-accent-muted)] flex items-center justify-center mx-auto mb-4">
                  <Edit3 size={28} className="text-accent" />
                </div>
                <h2 className="text-lg font-semibold text-[var(--color-text-primary)] mb-1">
                  {t('editor.noDocument')}
                </h2>
                <p className="text-sm text-[var(--color-text-tertiary)] mb-4">
                  {t('editor.openToGetStarted')}
                </p>
                <div className="flex items-center justify-center gap-2">
                  <Button variant="accent" size="sm" onClick={handleOpenFile}>
                    {t('sidebar.openFileAction')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleOpenFolder}
                    data-testid="open-folder-btn"
                  >
                    {t('sidebar.openFolderAction')}
                  </Button>
                </div>
              </div>
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem
              data-testid="ed-new-document"
              disabled={draftExists || fileLocked}
              onClick={() => void createDraft()}
            >
              <Plus size={13} /> {t('sidebar.newDraft')}
            </ContextMenuItem>
            <ContextMenuItem
              data-testid="ed-search-documents"
              onClick={() => useUIStore.getState().setSearchOpen(true)}
            >
              <Search size={13} /> {t('sidebar.search')}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem data-testid="ed-open-file" onClick={() => void handleOpenFile()}>
              <FolderOpen size={13} /> {t('sidebar.openFileAction')}
            </ContextMenuItem>
            <ContextMenuItem data-testid="ed-open-folder" onClick={() => void handleOpenFolder()}>
              <FolderOpen size={13} /> {t('sidebar.openFolderAction')}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </div>
    )
  }

  // Document record missing (deleted, or never existed): a TERMINAL state, so
  // the editor subtree is torn down here there is nothing left to keep mounted
  // Right-click menu: the record is gone, so the only useful actions are closing the
  // tab and opening something else.
  if (!isLoading && !doc) {
    return (
      <div className="flex-1 flex flex-col min-w-0 bg-[var(--color-surface)]">
        <TabBar />
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              className="flex-1 flex items-center justify-center bg-[var(--color-surface)]"
              data-testid="editor-missing-state"
            >
              <div className="text-sm text-[var(--color-text-tertiary)]">
                {t('editor.notFound')}
              </div>
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem
              data-testid="ed-close-file"
              onClick={() => {
                const tabs = useTabsStore.getState()
                const tab = tabs.tabs.find((item) => item.id === tabs.activeTabId)
                if (tab) {
                  useUIStore.getState().closeTabDocument(tab.documentId, tab.isNewUnsaved)
                  tabs.closeTab(tab.id)
                } else closeDocument()
              }}
            >
              <X size={13} /> {t('editor.closeFile')}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem data-testid="ed-open-file" onClick={() => void handleOpenFile()}>
              <FolderOpen size={13} /> {t('sidebar.openFileAction')}
            </ContextMenuItem>
            <ContextMenuItem data-testid="ed-open-folder" onClick={() => void handleOpenFolder()}>
              <FolderOpen size={13} /> {t('sidebar.openFolderAction')}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </div>
    )
  }

  // While the document is still in flight, keep the editor and preview MOUNTED
  // and cover them with an opaque overlay.
  //
  // Unmounting (the previous `if (isLoading)` early return) destroyed the
  // CodeMirror view MarkdownEditor's cleanup calls view.destroy so
  // switching to a document with no cached entry rebuilt the whole editor from
  // scratch: new EditorState + new EditorView + a re-parse of the markdown
  // language data. That rebuild is the visible stutter when switching files, and
  // it only happened for entries evicted from the React Query cache (gcTime 5m),
  // which is why the lag felt intermittent. The overlay gives the same
  // "cleared immediately" feedback at a fraction of the cost.
  // activeDocumentId flips synchronously on a sidebar switch, but useDocument() can still hand
  // back the PREVIOUS record (stale react-query cache / in-flight refetch), and useLocalDocument
  // only resets its draft when doc.id changes. In that window localContent is the PREVIOUS
  // document's text: feeding it to MarkdownEditor writes A's text into B's EditorView because
  // isDocSwitch force-applies `content` — which is what later surfaced as "Ctrl+Z replays the
  // previous file". Gate on the ids MATCHING, not just on isLoading.
  const docMatchesActive = doc?.id === activeDocumentId
  const showLoading = isLoading || !docMatchesActive
  // Feed '' while loading so both panes are genuinely empty the moment the
  // overlay lifts, instead of flashing the previous document's text for a frame.
  const editorContent = showLoading ? '' : localContent
  // The title bar shows the DRAFT title, which is kept in display form
  // (`notes.md`) by useLocalDocument. Showing the draft rather than `doc.title` is
  // what makes a rename appear immediately on Enter: the new name is adopted into
  // the draft without waiting for the Save that writes it to disk.
  // Empty while the document is still in flight the draft still holds the previous
  // document's title until the switch effect runs, and the loading overlay covers the
  // panes but not the toolbar.
  const title = doc ? localTitle : ''
  // The external-change dialog is controlled by the `externalChanges` store entry,
  // not by onOpenChange, so `onOpenChange(true)` (opening) never occurs in
  // practice only `false` (closing) fires and clears this document's entry.
  const handleExternalDialogChange = (o: boolean) => {
    /* v8 ignore next -- the external-change dialog is controlled by the store; Radix only fires onOpenChange(false) on dismiss, so the o=true branch is unreachable */
    if (!o) clearExternalChange(activeDocumentId ?? undefined)
  }

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-[var(--color-surface)]">
      {/* ADR-0040: the tab strip sits above the global toolbar and is mounted in every
          branch that can have tabs (including the empty and missing-document states). */}
      <TabBar />
      {/* Toolbar */}
      <div
        data-testid="global-bar"
        className="titlebar-drag flex items-center justify-between px-3 border-b border-[var(--color-border)] bg-[var(--color-surface-overlay)] shrink-0"
        style={{ height: 'var(--titlebar-height)' }}
      >
        <div className="titlebar-no-drag flex items-center gap-1 flex-1 min-w-0">
          <GlobalToolbar
            onSave={handleSave}
            onSaveAs={handleSaveAs}
            onReload={handleReload}
            onClose={handleClose}
            savePending={updateMut.isPending}
            saveAsPending={saveAsMut.isPending}
            reloadPending={reloadMut.isPending}
          />

          <div className="w-px h-4 bg-[var(--color-border)] mx-1" />

          {/* Title: display-only, with its own Rename button. Clicking the name itself no longer starts an edit that affordance was invisible so the pencil next to it is the single entry point */}
          <div className="flex-1 min-w-0 mr-2">
            {editable && editingTitle ? (
              // Right-click edit menu
              <InputContextMenu targetRef={titleInputRef}>
                <input
                  ref={titleInputRef}
                  data-testid="title-input"
                  value={localTitle}
                  onChange={(e) => setLocalTitle(e.target.value)}
                  onBlur={handleTitleSave}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleTitleSave()
                    if (e.key === 'Escape') cancelTitleEdit()
                  }}
                  className="w-full text-sm font-semibold bg-transparent border-none focus-ring text-[var(--color-text-primary)]"
                  autoFocus
                />
              </InputContextMenu>
            ) : (
              <div className="flex items-center gap-1 min-w-0">
                {/* Title-file-name menu : right-click the title to reach the shared file menu one definition for the title bar and the path bar */}
                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <span
                      data-testid="title-btn"
                      title={doc?.missing ? t('editor.fileDeleted') : title}
                      className={cn(
                        'text-sm font-semibold truncate max-w-[280px] block',
                        // VS Code behaviour: a file deleted outside the app stays open and
                        // struck through, so an accidental deletion can still be saved back.
                        doc?.missing
                          ? 'text-[var(--color-text-tertiary)] line-through'
                          : 'text-[var(--color-text-primary)]',
                      )}
                    >
                      {title}
                    </span>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <FileMenuItems
                      variant="title"
                      hasPath={!!doc?.filePath}
                      editable={editable}
                      dirty={dirty}
                      actions={docFileActions}
                    />
                  </ContextMenuContent>
                </ContextMenu>
                {doc?.external && (
                  <span
                    data-testid="external-doc-badge"
                    className="text-2xs font-medium border border-accent/40 text-accent rounded px-1 py-px shrink-0"
                    title={t('app.workspaceExternalTitle')}
                  >
                    {t('editor.externalBadge')}
                  </span>
                )}
                {editable && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="toolbar"
                        size="icon"
                        className="shrink-0"
                        onClick={startTitleEdit}
                        aria-label={t('editor.renameTitle')}
                        data-testid="rename-title-btn"
                      >
                        <PenLine size={16} />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{t('editor.renameTitle')}</TooltipContent>
                  </Tooltip>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-0.5">
            {/* View mode — an EXCLUSIVE choice (editor / split / preview), so it is an ARIA radio
                group: exactly one checked radio, ONE Tab stop for the whole group (roving
                tabindex) and arrow keys that move AND select (ARIA APG radio group). The design
                image (fig 02) draws the three as SEPARATE 40x32 tiles with a 6px gap — the active
                one filled with the accent tint and an accent edge — not as a joined segmented
                control, so the group itself carries no border or clipping. */}
            <div
              role="radiogroup"
              aria-label={t('editor.view.label')}
              className="flex items-center gap-1.5 ml-1"
              onKeyDown={onViewModeKeyDown}
            >
              {(
                [
                  {
                    mode: 'edit' as ViewMode,
                    icon: <Edit3 size={16} />,
                    tip: t('editor.view.editor'),
                  },
                  {
                    mode: 'split' as ViewMode,
                    icon: <Columns size={16} />,
                    tip: t('editor.view.split'),
                  },
                  {
                    mode: 'preview' as ViewMode,
                    icon: <Eye size={16} />,
                    tip: t('editor.view.preview'),
                  },
                ] as const
              ).map(({ mode, icon, tip }, i) => (
                <Tooltip key={mode}>
                  <TooltipTrigger asChild>
                    <button
                      role="radio"
                      aria-checked={viewMode === mode}
                      tabIndex={viewMode === mode ? 0 : -1}
                      ref={(el) => {
                        viewModeRefs.current[i] = el
                      }}
                      onClick={() => setViewMode(mode)}
                      data-testid={`view-${mode}`}
                      className={cn(
                        'toolbar-btn flex h-8 w-10 shrink-0 items-center justify-center transition-colors border rounded',
                        viewMode === mode
                          ? 'bg-[var(--color-accent-muted)] text-accent border-[var(--color-accent)]'
                          : 'bg-[var(--color-surface)] text-[var(--color-text-tertiary)] border-[var(--color-border)] hover:bg-[var(--color-surface-overlay)] hover:text-[var(--color-text-secondary)]',
                      )}
                    >
                      {icon}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{tip}</TooltipContent>
                </Tooltip>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* File-path breadcrumb: shows the current path as "folder / file name". Hidden entirely while the document is in flight every branch below dereferences doc.filePath, and `doc` is still undefined then */}
      {doc && (
        <div className="flex items-center gap-1 px-3 py-1 border-b border-[var(--color-border)] bg-[var(--color-bg)] shrink-0 text-xs overflow-hidden">
          {/* Folder-icon / blank area menu : reveal / copy full path / copy name */}
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <button
                onClick={() => doc.filePath && revealInFolder(doc.filePath)}
                className="shrink-0 text-[var(--color-text-tertiary)] hover:text-accent transition-colors"
                title={t('editor.showInFolder')}
                data-testid="path-folder-icon"
              >
                <FolderOpen size={12} />
              </button>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <FileMenuItems
                variant="icon"
                hasPath={!!doc.filePath}
                editable={editable}
                dirty={dirty}
                actions={docFileActions}
              />
            </ContextMenuContent>
          </ContextMenu>
          <div
            className="flex items-center gap-0.5 min-w-0 overflow-hidden text-[var(--color-text-tertiary)]"
            title={doc.filePath}
          >
            {(() => {
              const segments = doc.filePath.replace(/\\/g, '/').split('/').filter(Boolean)
              return segments.map((seg: string, i: number, arr: string[]) => {
                const isLast = i === arr.length - 1
                const dir = segmentDir(segments, i)
                return (
                  <span key={i} className="flex items-center gap-0.5 min-w-0">
                    {isLast ? (
                      // Last segment = the file itself → the file-name submenu
                      <ContextMenu>
                        <ContextMenuTrigger asChild>
                          <span
                            className="truncate text-[var(--color-text-primary)] font-medium"
                            data-testid="path-last-segment"
                          >
                            {seg}
                          </span>
                        </ContextMenuTrigger>
                        <ContextMenuContent>
                          <FileMenuItems
                            variant="file"
                            hasPath={!!doc.filePath}
                            editable={editable}
                            dirty={dirty}
                            actions={docFileActions}
                          />
                        </ContextMenuContent>
                      </ContextMenu>
                    ) : (
                      // Middle segment = a folder → open in sidebar / reveal / copy path
                      <ContextMenu>
                        <ContextMenuTrigger asChild>
                          <button
                            type="button"
                            onClick={() => handleNavigateToSegment(segments, i)}
                            className="truncate hover:text-accent transition-colors"
                            title={t('editor.openSegmentFolder')}
                            data-testid="path-folder-segment"
                          >
                            {seg}
                          </button>
                        </ContextMenuTrigger>
                        <ContextMenuContent>
                          <FileMenuItems
                            variant="folder"
                            folder={{
                              openInSidebar: () => void switchWorkspace(dir),
                              showInFolder: () => revealInFolder(dir),
                              copyPath: () => void window.api.clipboard.writeText(dir),
                            }}
                          />
                        </ContextMenuContent>
                      </ContextMenu>
                    )}
                    {!isLast && (
                      <span className="text-[var(--color-border-strong)] shrink-0">/</span>
                    )}
                  </span>
                )
              })
            })()}
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="shrink-0 ml-1 text-[var(--color-text-tertiary)] hover:text-accent transition-colors"
                title={t('editor.copyPath')}
              >
                <Copy size={12} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => handleCopyPath('full')}>
                {t('editor.copyFullPath')}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => handleCopyPath('name')}>
                {t('editor.copyFileName')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}

      {/* Editor / Preview / Split */}
      <div ref={splitContainerRef} className="relative flex-1 flex min-h-0 overflow-hidden">
        {/* Editor: shown in edit / split; hidden in preview mode */}
        {viewMode !== 'preview' && (
          <div
            data-testid="editor-pane"
            onPointerDown={() => {
              lastPaneRef.current = 'editor'
            }}
            className={
              viewMode === 'split'
                ? 'min-w-0 overflow-hidden flex flex-col'
                : 'flex-1 min-w-0 overflow-hidden flex flex-col'
            }
            style={viewMode === 'split' ? { width: `${splitRatio * 100}%` } : undefined}
          >
            <EditorPaneBar editable={editable} />
            <div className="flex-1 min-h-0">
              <MarkdownEditor
                content={editorContent}
                onImmediateChange={onImmediateChange}
                onChange={onEditorChange}
                editable={editable && !fileLocked}
                docId={activeDocumentId}
                filePath={doc?.filePath ?? null}
                selectionOffset={selectionOffset}
                onConsumeSelection={consumeMatch}
              />
            </div>
          </div>
        )}

        {/* Draggable divider (split mode only) right-click menu, / The divider still owns the drag; the menu only offers preset layouts */}
        {viewMode === 'split' && (
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <div
                onMouseDown={startSplitDrag}
                data-testid="split-divider"
                className="relative w-px shrink-0 bg-[var(--color-border)] cursor-col-resize group/divider z-10"
              >
                <div className="absolute inset-y-0 -left-1 -right-1 hover:bg-accent/20 transition-colors" />
                <GripVertical
                  size={12}
                  className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-[var(--color-text-tertiary)] opacity-0 group-hover/divider:opacity-100 transition-opacity pointer-events-none"
                />
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem data-testid="ed-reset-split" onClick={() => setSplitRatio(0.5)}>
                <Columns size={13} /> {t('ctx.resetSplit')}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem data-testid="ed-view-editor" onClick={() => setViewMode('edit')}>
                <Edit3 size={13} /> {t('editor.view.editor')}
              </ContextMenuItem>
              <ContextMenuItem data-testid="ed-view-preview" onClick={() => setViewMode('preview')}>
                <Eye size={13} /> {t('editor.view.preview')}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        )}

        {/* Preview: shown in preview / split; hidden in edit mode but still mounted so the single
            export-HTML data source stays ready (R7) */}
        <div
          data-testid="preview-pane"
          onPointerDown={() => {
            lastPaneRef.current = 'preview'
          }}
          className={
            viewMode === 'edit' ? 'hidden' : 'relative flex-1 min-w-0 overflow-hidden flex flex-col'
          }
        >
          <PreviewToolbar
            containerRef={previewContentRef}
            previewVisible={viewMode !== 'edit'}
            onExport={() => useUIStore.getState().setExportOpen(true)}
          />
          {/* The content container is separate from the toolbar so the toolbar's own labels are
              never matched by the in-preview search. */}
          <div ref={previewContentRef} className="w-full flex-1 min-h-0">
            <MarkdownPreview content={editorContent} doc={doc} />
          </div>
        </div>

        {/* Switch overlay: an OPAQUE cover over both panes while the document is in flight. This replaces the old `if (isLoading)` early return, which unmounted this whole subtree and destroyed the CodeMirror view. The panes stay mounted (their content is '' see editorContent), so when the document lands only a content swap happens, not a rebuild */}
        {showLoading && (
          <div
            data-testid="doc-loading-overlay"
            className="absolute inset-0 z-20 flex items-center justify-center bg-[var(--color-surface)]"
          >
            <div className="text-sm text-[var(--color-text-tertiary)]">{t('editor.loading')}</div>
          </div>
        )}
      </div>

      {/* Prompt shown when the on-disk file was changed by another program */}
      {showExternalDialog && (
        <Dialog open onOpenChange={handleExternalDialogChange}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('editor.diskChangedTitle')}</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-[var(--color-text-secondary)] mb-5">
              {dirty ? t('editor.diskChangedDirty') : t('editor.diskChangedClean')}
            </p>
            <div className="flex items-center justify-end gap-3">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => clearExternalChange(activeDocumentId ?? undefined)}
                data-testid="external-ignore-btn"
              >
                {t('editor.ignore')}
              </Button>
              <Button
                variant="accent"
                size="sm"
                onClick={() => {
                  clearExternalChange(activeDocumentId ?? undefined)
                  handleReload()
                }}
                data-testid="external-reload-btn"
              >
                {t('editor.reloadBtn')}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
