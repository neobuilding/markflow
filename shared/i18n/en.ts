// English (en) UI translation dictionary the source of truth and fallback language
// Keys are dot-namespaced by feature/component. Any key missing from another locale
// falls back to the English string (handled by i18next's fallbackLng: 'en').
// Interpolation uses i18next double-brace placeholders, e.g. {{name}}.
export const en = {
  // ── Sidebar ────────────────────────────────────────────────────────────
  'sidebar.search': 'Search',
  // The sidebar switches between these two surfaces; they are mutually exclusive because the
  // Search view needs the whole panel (ADR-0023).
  'sidebar.files': 'Files',
  // Go to file… — the Quick Open trigger and the label that names its scope.
  'sidebar.goToFile': 'Go to file…',
  // The always-present 48px icon column on the far left (R4). It replaced the old Files/Search
  // text tablist; each icon is a `role="tab"` and the panel next to it is its `tabpanel`.
  'sidebar.activityBar': 'Activity Bar',
  'sidebar.activityFiles': 'Files / Explorer',
  'sidebar.activitySearch': 'Search in files',
  // Accessible name for the resident "search in files" panel toggle in the sidebar, kept
  // distinct from the toolbar "Search" button (which opens the Ctrl/Cmd+K palette) so
  // assistive tech and getByRole queries don't collide.
  'sidebar.searchPanel': 'Search in files',
  'sidebar.openFile': 'Open File…',
  'sidebar.openFolder': 'Open Folder…',
  'sidebar.newDraft': 'New Draft',
  'sidebar.close': 'Close',
  'sidebar.resizeHint': 'Drag to resize sidebar',
  'sidebar.noFolderOpen': 'No folder open',
  'sidebar.openToStart': 'Open a file or folder to start reading.',
  'sidebar.openFileAction': 'Open File…',
  'sidebar.openFolderAction': 'Open Folder…',
  'sidebar.emptyFolder': 'No documents in this folder',
  'sidebar.createFirst': 'Create your first document',
  'sidebar.newBadge': 'new',
  'sidebar.unsavedDrafts': 'Unsaved drafts',
  'sidebar.details': 'Details',
  'sidebar.delete': 'Delete',
  'sidebar.up': 'Up to parent folder',
  'sidebar.enter': 'Open this folder',
  // Placeholder of the inline <input> used to name a new/renamed folder
  'sidebar.folderNamePlaceholder': 'Folder name…',
  'sidebar.fileNamePlaceholder': 'File name…',
  'sidebar.showAllFolders': 'Show All Folders',
  'sidebar.showAllFoldersHint': 'Show All Folders (even without Markdown)',
  'sidebar.newFile': 'New File',
  // Shown when a folder could not be moved to the Trash (in use / permission denied).
  'app.deleteFolderFailed':
    'Could not move "{{name}}" to the Trash. It may be open in another program.',
  // Shown when a rename cannot be undone (original name taken again, or the file moved on).
  'app.renameUndoBlocked':
    'Cannot undo the rename — the original name is taken or the file has moved.',
  // Shown under the inline name input when what was typed cannot be used as typed.
  'sidebar.unsupportedExt': '"{{ext}}" is not a Markdown extension — changed to .md',
  'sidebar.unsupportedName': 'Path separators are not allowed — changed to "{{name}}"',
  // Shown live (red border, blocked Enter) when the typed name already exists next to where the
  // new entry would land.
  'sidebar.nameExists': '"{{name}}" already exists here',
  // Shown after Enter on a name with no extension: nothing is written yet, ".md" is filled in and
  // the row stays open so the user can confirm (a second Enter actually creates the file).
  'sidebar.missingExt': 'No extension — ".md" was added. Press Enter again to create',
  // Shown under the inline name input when the commit was rejected by the main process for a
  // reason other than a name clash (e.g. a permission error). A clash is shown as nameExists.
  'sidebar.createFailed': 'Could not create "{{name}}".',
  // VS Code's "invalidFileNameError": a separator or an OS-illegal character, flagged live so the
  // commit is never attempted (mkdir is non-recursive, so `a/b` could only fail).
  'sidebar.invalidName': 'The name "{{name}}" is not valid as a file or folder name.',

  // ── Editor pane ────────────────────────────────────────────────────────
  'editor.save': 'Save',
  'editor.saveShortcut': 'Save ({{shortcut}})',
  'editor.noChanges': 'No changes to save',
  'editor.saveSwitchEdit': 'Save — switch to Edit mode first',
  'editor.saveAs': 'Save As…',
  'editor.saveAsShortcut': 'Save As… ({{shortcut}})',
  'editor.saveAsSwitchEdit': 'Save As… — switch to Edit mode first',
  'editor.reload': 'Reload from Disk',
  'editor.reloadShortcut': 'Reload from Disk ({{shortcut}})',
  'editor.fileDetails': 'File details',
  'editor.fileDetailsShortcut': 'File details ({{shortcut}})',
  'editor.export': 'Export as HTML…',
  'editor.exportShortcut': 'Export as HTML… ({{shortcut}})',
  'editor.findShortcut': 'Find in document ({{shortcut}})',
  'editor.replace': 'Replace',
  'editor.replaceShortcut': 'Replace in document ({{shortcut}})',
  'editor.closeFile': 'Close file',
  'editor.renameTitle': 'Rename file',
  'editor.fileDeleted': 'Deleted on disk — save to restore it',
  'editor.externalBadge': 'Outside workspace',
  'editor.goToFileShortcut': 'Go to file… ({{shortcut}})',
  'nav.back': 'Back',
  'nav.forward': 'Forward',
  'nav.historyTitle': 'Recent documents',
  'nav.backShortcut': 'Back ({{shortcut}})',
  'nav.forwardShortcut': 'Forward ({{shortcut}})',
  'editor.switchReadOnly': 'Switch to read-only mode',
  'editor.switchEdit': 'Switch to edit mode',
  'editor.readOnly': 'Read-only',
  'editor.edit': 'Edit',
  'editor.noDocument': 'No document selected',
  'editor.openToGetStarted': 'Open a file or folder to get started',
  'editor.loading': 'Loading…',
  'editor.notFound': 'Document not found',
  'editor.fmt.h1': 'H1',
  'editor.fmt.bold': 'Bold',
  'editor.fmt.boldShortcut': 'Bold ({{shortcut}})',
  'editor.fmt.italic': 'Italic',
  'editor.fmt.code': 'Code',
  'editor.fmt.link': 'Link',
  'editor.fmt.list': 'List',
  'editor.fmt.task': 'Task',
  'editor.fmt.h1Shortcut': 'H1 ({{shortcut}})',
  'editor.fmt.italicShortcut': 'Italic ({{shortcut}})',
  'editor.fmt.codeShortcut': 'Code ({{shortcut}})',
  'editor.fmt.linkShortcut': 'Link ({{shortcut}})',
  'editor.fmt.listShortcut': 'List ({{shortcut}})',
  'editor.fmt.taskShortcut': 'Task ({{shortcut}})',
  'editor.more': 'More',
  'sidebar.searchEmptyState': 'Search results',
  'editor.view.editor': 'Editor',
  'editor.view.split': 'Split',
  'editor.view.preview': 'Preview',
  'editor.view.label': 'View mode',
  'editor.showInFolder': 'Show in folder',
  'editor.openSegmentFolder': 'Go to this folder',
  'editor.copyPath': 'Copy path',
  'editor.copyFullPath': 'Copy full path',
  'editor.copyFileName': 'Copy file name',
  'editor.diskChangedTitle': 'File changed on disk',
  'editor.diskChangedDirty':
    'This file was modified by another program. Reloading will discard your unsaved changes.',
  'editor.diskChangedClean':
    'This file was modified by another program. Reload to load the latest version from disk?',
  'editor.ignore': 'Ignore',
  'editor.reloadBtn': 'Reload',

  // ── Status bar ─────────────────────────────────────────────────────────
  'status.printing': 'Printing…',
  'status.saving': 'Saving…',
  'status.unsaved': 'Unsaved changes',
  'status.saved': 'Saved',
  'status.words': '{{wordCount}} words',
  'status.encodingInaccurate': 'Encoding may be inaccurate, click to switch',
  'status.encoding': 'Encoding: {{encoding}}',
  'status.lineEnding': 'Line ending',
  'status.lineEndingSwitch': 'Click to switch line ending (CRLF/LF)',
  'status.switchToCrlf': 'Switch to CRLF',
  'status.switchToLf': 'Switch to LF',
  'status.redetectEncoding': 'Re-detect encoding',
  'status.redetecting': 'Detecting…',
  'status.redetectDisabled': 'Drafts have no file to detect encoding from',

  // ── Command palette ────────────────────────────────────────────────────
  'palette.placeholder': 'Search documents…',
  'palette.searching': 'Searching…',
  'palette.noResults': 'No results for "{{query}}"',
  'palette.startTyping': 'Start typing to search your documents…',
  'palette.navigate': 'navigate',
  'palette.open': 'open',

  // ── Search view: scope ─────────────────────────────────────────────────
  // The scope is a VISIBLE, path-expressed include/exclude pair (never a hidden mode bit).
  'search.include': 'Include',
  'search.includePlaceholder': 'e.g. ./docs, **/*.md',
  'search.exclude': 'Exclude',
  'search.excludePlaceholder': 'e.g. ./archive',
  'search.toggleDetails': 'Search details',
  // With no workspace root there is no relative path for a scope to match, so the fields are
  // disabled rather than silently meaningless.
  'search.scopeDisabledNoRoot': 'Open a folder to use include / exclude',
  // Match Case (`Aa`). Off by default = case-INSENSITIVE, exactly like VS Code.
  'search.matchCase': 'Match Case (workspace search)',
  'search.wholeWord': 'Match Whole Word (workspace search)',
  'search.regexp': 'Use Regular Expression (workspace search)',
  'search.regexHint':
    'In regex mode write \\n to match a line break (CRLF included); ^ and $ anchor the whole document and (?m) is not supported.',
  'search.invalidRegex': 'Invalid regular expression: {{message}}',
  'search.regexTimeout': 'The regular expression ran out of time and the search was stopped',

  // ── Search view: replace ───────────────────────────────────────────────
  'search.toggleReplace': 'Toggle replace',
  'search.replacePlaceholder': 'Replace with…',
  'search.replace': 'Replace',
  'search.replaceHere': 'Here',
  'search.replaceInFile': 'In file',
  'search.replaceAll': 'All',
  'search.replaceAllConfirm':
    'Replace {{count}} matches across {{files}} files with "{{replacement}}"?',
  'search.replaceResult': 'Replaced {{count}} matches in {{files}} files',
  'search.replaceFailures': '{{count}} file(s) could not be replaced — see the report',
  'search.replaceCancelled': 'Replace cancelled — nothing was written',
  // The budget is fixed and non-configurable on purpose (ADR-0023).
  'search.replaceAborted':
    'Safety limit reached ({{limit}}) — cancelled, no file was written. Offending: {{offending}}',
  'search.replaceNoRootDrafts': 'Open a folder first: drafts in memory cannot be replaced on disk',
  // Files with unsaved edits never take part in a cross-file replace (D28): say so instead of
  // letting the user wonder why the count shrank.
  'search.dirtyBufferSkipped':
    'Files with unsaved changes were skipped — save or discard them first',
  'search.planning': 'Planning replace…',
  'search.undoReplace': 'Undo last replace',
  'search.undoResult': 'Restored {{count}} file(s)',
  'search.undoUnavailable': 'Nothing to undo',
  'search.invalidPattern': 'Invalid pattern in {{field}}: {{pattern}}',
  // Blocking diagnostic: an explicit ./path does not exist. A different domain from
  // "invalid pattern" (§5.8) — it must never be folded into the same copy.
  'search.pathNotFound': 'Path not found: {{pattern}}',
  // Non-blocking notices (§5.2 / D19): when a scope is set, drafts are excluded — the result
  // area must say so rather than silently dropping them.
  'search.draftsExcluded': 'A scope is set, so drafts in memory are not searched',
  'search.outOfRootSkipped': 'Skipped document(s) outside the workspace',
  'search.matchCap': 'Only the first 50 matches are shown per document',
  'search.docCap': 'Only the first 200 files are shown',
  'search.multilineUnsupported': 'Multi-line queries are not supported yet',

  // ── Search view: result summary ─────────────────────────────────────
  // Global hit summary, e.g. "12 matches in 3 files"; and the truncation note shown when
  // the candidate document set was capped (e.g. "Showing first 200 files").
  'search.matchCount': '{{count}} matches in {{files}} files',
  'search.showingFirst': 'Showing first {{n}} files',
  // Shown in filename mode to advertise the glob syntax the query accepts (ADR-0023).
  'search.globHint': 'Glob: * ? ** {a,b} [a-z]',
  // Shown when a (non-empty) resident query returns nothing.
  'search.noResults': 'No results',
  // Tooltip for the `Esc` hint chip in the resident search field (ADR-0023): Esc collapses the
  // panel. The chip itself shows the literal key name, so only the explanation is translated.
  'search.escHint': 'Collapse the search panel (Esc)',
  // Accessible name for the clear (✕) button on every search input — must differ from the input's
  // own label so screen readers can tell "clear the field" apart from "type here" (ADR-0023 / G2).
  'search.clear': 'Clear search',
  // Tooltip for the focus-shortcut chip on the resident search field (ADR-0023 / G6): focuses the
  // panel. The chip shows the literal key combo, so only the explanation is translated.
  'search.focusHint': 'Focus the search panel (Ctrl/Cmd+Shift+F)',

  // ── About dialog ───────────────────────────────────────────────────────
  'about.title': 'About MarkFlow',
  'about.subtitle': 'Markdown Editor',
  'about.copy': 'Copy',
  'about.copied': 'Copied',
  'about.description':
    'A privacy-first, local-first Markdown editor. All your data stays on your machine.',
  'about.close': 'Close',

  // ── Export dialog ──────────────────────────────────────────────────────
  'export.title': 'Export as HTML',
  'export.theme': 'Theme',
  'export.themeCurrent': 'Current ({{theme}})',
  'export.themeLight': 'Light',
  'export.themeDark': 'Dark',
  'export.inlineImages': 'Inline images into a single file (base64, works offline)',
  'export.saveLocation': 'Save location',
  'export.notSelected': 'Not selected',
  'export.choose': 'Choose…',
  'export.imageNote':
    'When not inlined, local images are rewritten to relative paths (distributed alongside the .html), while remote https images are kept.',
  'export.previewTitle': 'Preview',
  'export.previewNote':
    'The preview is rendered as a single file (images inlined) and shows every diagram in the document.',
  'export.previewUnavailable': 'Preview unavailable.',
  'export.failed': 'Export failed. Please try again.',
  'export.previewNotReady': 'The document is still rendering. Please try again in a moment.',
  'export.preparing': 'Preparing…',
  'export.dragHandle': 'Drag to move',
  'export.resizeHandle': 'Resize (arrow keys)',
  'export.overwritePrompt':
    'File "{{path}}" already exists. Are you sure you want to overwrite it? This action cannot be undone.',
  'export.cancel': 'Cancel',
  'export.overwrite': 'Overwrite',
  'export.exporting': 'Exporting…',
  'export.export': 'Export',

  // ── File details dialog ────────────────────────────────────────────────
  'details.title': 'File Details',
  'details.titleField': 'Title',
  'details.path': 'Path',
  'details.copyPath': 'Copy path',
  'details.showInFolder': 'Show in folder',
  'details.unsaved': 'Unsaved (kept in memory only)',
  'details.size': 'Size',
  'details.created': 'Created',
  'details.modified': 'Modified',
  'details.wordCount': 'Word count',
  'details.words': '{{wordCount}} words',
  'details.close': 'Close',

  // ── New document dialog ────────────────────────────────────────────────
  'new.title': 'New File',
  'new.documentTitle': 'File name',
  'new.extension': 'Extension',
  'new.untitled': 'Untitled',
  'new.cancel': 'Cancel',
  'new.create': 'Create',
  'new.noFolder': 'Open a folder before creating a file.',
  'new.nameExists': 'A file named "{{name}}" already exists here.',
  'new.invalidName': '"{{name}}" is not a valid file name.',
  'new.unsupportedExt':
    '"{{name}}" has an unsupported extension. Only Markdown files can be created here.',
  'new.createFailed': 'Could not create the file: {{message}}',

  // ── App-level (native confirm / alert strings) ─────────────────────────
  // `{{title}}` names the document being left: "which unsaved file?" is the first thing a user
  // asks when this appears.
  'app.unsavedSwitch': 'You have unsaved changes in "{{title}}". Discard them and switch files?',
  // Edit -> read-only also leaves the editing surface. A confirmed discard reloads from disk.
  'app.unsavedSwitchReadOnly':
    'You have unsaved changes in "{{title}}". Discard them and switch to read-only mode?',
  // Opening a folder/file REPLACES the workspace (ADR-0023), so unsaved edits would be lost.
  'app.unsavedOpenWorkspace':
    'You have unsaved changes in "{{title}}". Discard them and open the new workspace?',
  // Several unrelated directories cannot become one root (D15): refuse and list them.
  'app.multipleRootsRefused':
    'These folders do not share a common root, so they cannot be opened together. Open them one at a time:',
  // Several directories converged on one ancestor (D15): silently re-rooting would clear the
  // old workspace without the user ever learning what the new root is.
  'app.commonAncestorRoot':
    'Multiple folders opened — the workspace root is now their common folder: {{root}}',
  // Save As to a path outside the current root re-roots the workspace (ADR-0023).
  'app.saveAsReroot':
    'That location is outside the current workspace. Saving will close this workspace and switch to the target folder. Continue?',
  'app.confirmContinue': 'Continue',
  'app.unsavedCloseWorkspace': 'You have unsaved changes. Discard them and close the workspace?',
  'app.unsavedClose': 'You have unsaved changes. Discard them?',
  'app.confirmDiscard': 'Discard',
  'app.confirmKeep': 'Keep editing',
  // ADR-0040: one aggregate close-window prompt listing all dirty tab titles.
  'app.unsavedCloseTabs': 'You have unsaved changes in: {{titles}}. Discard them and close?',
  // ── Document tabs (ADR-0040) ────────────────────────────────────────────
  'tab.list': 'Open documents',
  'tab.untitled': 'Untitled',
  // ADR-0041: the unpinned tab is shown in italics; these suffixes are for tooltip/ARIA only.
  'tab.unpinnedTooltip': ' (unpinned)',
  'tab.unpinnedAria': ', unpinned',
  'tab.pin': 'Pin',
  'tab.close': 'Close',
  'tab.closeOthers': 'Close other tabs',
  'tab.closeRight': 'Close tabs to the right',
  'tab.moveToWindow': 'Move to another window…',
  'tab.pickWindow': 'Choose the destination window.',
  'tab.detach': 'Detach into new window',
  'tab.unsaved': 'You have unsaved changes in "{{title}}". Discard them and close this tab?',
  // ADR-0038 §3.1.3: web links and local non-Markdown files need an explicit Open / Copy / Cancel.
  'app.openExternalTitle': 'Open this link outside MarkFlow?',
  'app.openExternalOpen': 'Open',
  'app.openExternalCopy': 'Copy',
  'app.workspaceExternalTitle': 'This file is outside the current workspace',
  'app.workspaceExternalNewWindow': 'Open in new window',
  'app.workspaceExternalKeep': 'Open here (keep workspace)',
  'app.workspaceExternalSwitch': 'Open here & switch workspace',
  'app.saveFailed': 'Failed to save the file.',
  'app.reloadFailed': 'Could not reload the file from disk.',
  'app.fileGone': 'The file no longer exists on disk.',
  'app.deleteConfirm': 'Delete this file?',
  'app.discardDraftConfirm': 'Discard this draft? This cannot be undone.',
  'app.deleteConfirmOk': 'Delete',
  // Folder deletion : the folder is moved to the OS trash, not erased
  'app.deleteFolderConfirm': 'Move "{{name}}" and everything inside it to the Trash?',
  // Line-ending switch : a destructive rewrite of the file on disk
  'app.switchEolConfirm': 'Switch line endings to {{eol}}?',
  'app.switchEolDetail':
    'The file is rewritten and reloaded from disk, discarding unsaved changes.',
  'app.switchEolOk': 'Switch',
  'app.cancel': 'Cancel',
  // Fallback label of the app-modal confirm box when the caller passes no okText.
  'app.ok': 'OK',
  'app.printNotReady':
    'Preview is not ready yet. Please switch to the preview or split view first.',
  'app.printFailed': 'Print failed: {{message}}',

  // ── Error boundary ────────────────────────────────────────────────────
  'error.title': 'Something went wrong',
  'error.message':
    'The application encountered an unexpected error. Try reloading — your data is safe.',
  'error.reload': 'Reload App',

  // ── Preview (injected fallback messages) ───────────────────────────────
  'preview.mermaidFailed': 'Mermaid render failed',
  'preview.imageFailed': 'Image failed to load',
  'preview.imageFailedAlt': 'Image failed to load: {{alt}}',
  'preview.find': 'Find in preview',
  'preview.findPlaceholder': 'Find in preview…',
  'preview.findPrev': 'Previous match',
  'preview.findNext': 'Next match',
  'preview.findClose': 'Close find',
  'preview.findNone': 'No match',
  'preview.copyRendered': 'Copy rendered content',
  'preview.copyHtml': 'Copy rendered HTML',
  'preview.more': 'More',

  // ── Native menu (Electron main process) ────────────────────────────────
  'menu.file': 'File',
  'menu.edit': 'Edit',
  'menu.view': 'View',
  'menu.window': 'Window',
  'menu.help': 'Help',
  'menu.language': 'Language',
  'menu.english': 'English',
  'menu.chinese': '简体中文',
  'menu.newDraft': 'New Draft',
  'menu.newFile': 'New File…',
  'menu.openFile': 'Open File…',
  'menu.openFolder': 'Open Folder…',
  'menu.save': 'Save',
  'menu.saveAs': 'Save As…',
  'menu.reload': 'Reload from Disk',
  'menu.moveTabToWindow': 'Move Tab to Another Window…',
  'menu.detachTabToWindow': 'Detach Tab into New Window',
  'menu.fileDetails': 'File Details…',
  'menu.exportHtml': 'Export as HTML…',
  'menu.print': 'Print…',
  'menu.closeFile': 'Close File',
  'menu.closeWorkspace': 'Close Workspace',
  'menu.toggleSidebar': 'Toggle Sidebar',
  'menu.togglePreview': 'Cycle View',
  'menu.toggleDevTools': 'Toggle Developer Tools',
  'menu.theme': 'Theme',
  'menu.themeLight': 'Light',
  'menu.themeDark': 'Dark',
  'menu.themeSystem': 'System',
  'menu.about': 'About MarkFlow',
  'menu.selectAll': 'Select All',
  // Labels for Electron `role` items. They are listed explicitly (instead of relying on
  // Electron's built-in role labels) because those follow the *system* locale, so they stayed
  // English when the user switched the app to Chinese. The `role` still provides the behavior
  // and the platform accelerator; this only overrides the text.
  'menu.undo': 'Undo',
  'menu.redo': 'Redo',
  'menu.cut': 'Cut',
  'menu.copy': 'Copy',
  'menu.paste': 'Paste',
  'menu.resetZoom': 'Actual Size',
  'menu.zoomIn': 'Zoom In',
  'menu.zoomOut': 'Zoom Out',
  'menu.toggleFullScreen': 'Toggle Full Screen',
  'menu.minimize': 'Minimize',
  'menu.zoom': 'Zoom',
  'menu.closeWindow': 'Close Window',
  'menu.dlgOpenFile': 'Open Markdown File',
  'menu.dlgOpenFolder': 'Open Folder (batch import .md files)',
  'menu.filterMarkdown': 'Markdown',
  'menu.filterAllFiles': 'All Files',
  'menu.filterHtml': 'HTML',

  // ── Context menus (ctx.*) ─────────────────────────────────────────────
  // Right-click menu items across all areas. 44 keys, en/zh-CN parity required.
  // Editor
  'ctx.undo': 'Undo',
  'ctx.redo': 'Redo',
  'ctx.cut': 'Cut',
  'ctx.copy': 'Copy',
  'ctx.paste': 'Paste',
  'ctx.selectAll': 'Select All',
  'ctx.openLinkInBrowser': 'Open Link in Browser',
  // Preview link
  'ctx.openLink': 'Open Link',
  'ctx.copyLink': 'Copy Link Address',
  // Preview image
  'ctx.copyImage': 'Copy Image',
  'ctx.saveImageAs': 'Save Image As…',
  'ctx.copyImageSrc': 'Copy Image Address',
  // Preview diagram (mermaid)
  'ctx.copySvg': 'Copy as SVG',
  // Preview formula (KaTeX)
  'ctx.copyFormulaImage': 'Copy Formula as Image',
  // Sidebar document item
  'ctx.openDocument': 'Open',
  'ctx.copyFileName': 'Copy File Name',
  'ctx.copyContent': 'Copy Document Content',
  'ctx.discardDraft': 'Discard Draft',
  // Sidebar folder row
  'ctx.openFolder': 'Open This Folder',
  // Sets the Search view's `include` to this folder's path relative to the root (ADR-0023) — the
  // same "scope comes from a place" rule VS Code follows with "Find in Folder…".
  'ctx.searchInFolder': 'Search in This Folder',
  'ctx.expand': 'Expand',
  'ctx.collapse': 'Collapse',
  'ctx.expandAll': 'Expand All',
  'ctx.copyFolderPath': 'Copy Folder Path',
  'ctx.newFileHere': 'New File',
  'ctx.newSubfolder': 'New Folder',
  // Current folder bar: create a folder directly under the opened folder.
  'ctx.newFolderHere': 'New Folder',
  'ctx.renameFolder': 'Rename Folder…',
  'ctx.deleteFolder': 'Delete Folder',
  'ctx.refresh': 'Refresh',
  // Current folder bar / breadcrumb
  'ctx.goUp': 'Go to Parent Folder',
  'ctx.openFolderInSidebar': 'Open Folder in Sidebar',
  // Status bar
  'ctx.copyWordCount': 'Copy Word Count',
  'ctx.redetectEncoding': 'Re-detect Encoding',
  'ctx.switchToLf': 'Switch to LF',
  'ctx.switchToCrlf': 'Switch to CRLF',
  'ctx.copyLineEnding': 'Copy Line Ending',
  'ctx.copyEncoding': 'Copy Encoding Name',
  // Search panel
  'ctx.copyTitle': 'Copy Title',
  'ctx.copyResultPath': 'Copy File Path',
  // About dialog
  'ctx.copyVersion': 'Copy Version',
  'ctx.copyVersionFull': 'Copy Name and Version',
  // Drag bars
  'ctx.resetSplit': 'Reset Split to 50%',
  'ctx.resetSidebarWidth': 'Reset Sidebar Width',
  'ctx.collapseSidebar': 'Collapse Sidebar',

  // ── Editor extra ───────────────────────────────────────────────────────
  // Tooltip shown on disabled (read-only) rename/save menu items
  'editor.needsEditMode': 'Switch to edit mode first',

  // ── Find widget (shared by editor & preview) ───────────────────────────
  'find.placeholder': 'Find',
  'find.replacePlaceholder': 'Replace',
  'find.toggle.case': 'Match Case (this document)',
  'find.toggle.wholeWord': 'Match Whole Word (this document)',
  'find.toggle.regex': 'Use Regular Expression (this document)',
  'find.toggle.preserveCase': 'Preserve Case (this document)',
  // Visible glyphs on the toggle group: Aa / ab / .* / AB
  'find.toggle.caseShort': 'Aa',
  'find.toggle.wholeWordShort': 'ab',
  'find.toggle.regexShort': '.*',
  'find.toggle.preserveCaseShort': 'AB',
  'find.prev': 'Previous Match',
  'find.next': 'Next Match',
  'find.close': 'Close Find',
  'find.replace': 'Replace',
  'find.replaceAll': 'Replace All',
  'find.noResults': 'No match',
  // aria-live label for the match counter, e.g. "3 of 12"
  'find.results': '{{current}} of {{total}}',
} as const

export type TranslationKey = keyof typeof en
