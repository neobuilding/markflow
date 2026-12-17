/// <reference types="vite/client" />

import type {
  Document,
  ThemeMode,
  SearchQueryOptions,
  SearchQueryResponse,
  ReplacePlanOptions,
  ReplacePlanOutcome,
  ReplaceApplyOptions,
  ReplaceApplyOutcome,
  ReplaceUndoOutcome,
} from './types'
import type {
  ExternalOpenChoice,
  WorkspaceExternalChoice,
} from '../../../shared/linkTypes'
import type {
  TabDragResult,
  TabHandoff,
  TabWindowInfo,
} from '../../../shared/tabTypes'

// Status information of a file on disk (size / creation time / modification time)
export interface FileStat {
  exists: boolean
  size: number
  createdAt: number
  updatedAt: number
}

// Event names triggered by the main process via native menus / file associations
export type MenuEvent =
  | 'new-document'
  | 'new-file'
  | 'save'
  | 'save-as'
  | 'reload'
  | 'toggle-sidebar'
  | 'toggle-preview'
  | 'open-folder'
  | 'open-files'
  | 'close-workspace'
  | 'close-file'
  | 'file-details'
  | 'about'
  | 'export-html'
  | 'print'
  | 'language'
  | 'select-all'
  | 'set-theme'
  | 'move-tab-to-window'
  | 'detach-tab-to-window'

// Electron preload bridge exposed on window.api
export interface Api {
  documents: {
    list: (folderPath?: string) => Promise<Document[]>
    get: (id: string) => Promise<Document | null>
    create: (
      params: {
        title?: string
        folderPath?: string
        content?: string
        ext?: string
        memoryOnly?: boolean
      },
    ) => Promise<Document>
    update: (id: string, updates: { title?: string; content?: string }) => Promise<Document | null>
    delete: (id: string) => Promise<void>
    import: (filePath: string, opts?: { external?: boolean }) => Promise<Document | null>
    importMany: (filePaths: string[]) => Promise<Document[]>
    saveAs: (id: string, filePath: string, params: { title?: string; content?: string }) => Promise<Document | null>
    reload: (id: string) => Promise<Document | null>
    setEncoding: (id: string, encoding: string) => Promise<Document | null>
    stat: (filePath: string) => Promise<FileStat | null>
    eol: (filePath: string) => Promise<'\r\n' | '\n'>
    // Resolve an appdoc:// URL to its on-disk absolute path . Returns
    // null when the URL is malformed, escapes the document directory, or the file
    // does not exist.
    resolveAppdoc: (src: string) => Promise<string | null>
    // Resolve intrinsic dimensions of a local image (R9). Returns null when the URL is
    // malformed, escapes the document directory, or the file does not exist / is undecodable.
    imageSize: (src: string) => Promise<{ width: number; height: number } | null>
    // Set the line endings of a file on disk (, destructive write)
    setEol: (filePath: string, eol: '\r\n' | '\n') => Promise<void>
    // Detect the encoding of a file on disk
    detectEncoding: (filePath: string) => Promise<{ enc: string; confidence: number }>
    // Folder operations
    createFolder: (folderPath: string) => Promise<void>
    renameFolder: (oldPath: string, newPath: string) => Promise<void>
    renameFile: (oldPath: string, newPath: string) => Promise<void>
    // Undo the most recent rename (single slot). `ok:false` + a reason means nothing was
    // moved: 'none' = nothing to undo, 'occupied' = the old name is taken again,
    // 'gone' = the renamed file no longer exists, 'failed' = the reverse move errored.
    undoRename: () => Promise<{
      ok: boolean
      reason: 'none' | 'gone' | 'occupied' | 'failed'
      oldPath?: string
    }>
    deleteFolder: (folderPath: string) => Promise<void>
    // Directory listing : folders below the path, empty ones included
    listFolders: (folderPath: string) => Promise<string[]>
    // The single workspace root is owned by the main process. Setting it REPLACES the workspace
    // (document store cleared, watcher rebuilt); `null` closes it. (ADR-0023)
    setWorkspaceRoot: (rootPath: string | null) => Promise<void>
    // Read-only view of that root for preview-link path resolution (ADR-0038 §3.1.2).
    getWorkspaceRoot: () => Promise<string | null>
  }
  export: {
    embedImages: (html: string) => Promise<string>
    write: (path: string, html: string, overwrite?: boolean) => Promise<void>
    print: (html: string) => Promise<void>
  }
  search: {
    query: (options: SearchQueryOptions) => Promise<SearchQueryResponse>
  }
  replace: {
    plan: (options: ReplacePlanOptions) => Promise<ReplacePlanOutcome>
    apply: (options: ReplaceApplyOptions) => Promise<ReplaceApplyOutcome>
    cancel: (cancelToken: string) => Promise<boolean>
    undo: () => Promise<ReplaceUndoOutcome>
  }
  app: {
    getTheme: () => Promise<ThemeMode>
    setTheme: (theme: ThemeMode) => Promise<void>
    getVersion: () => Promise<string>
    getInitialPaths: () => Promise<string[]>
    showInFolder: (filePath: string) => Promise<void>
    openExternal: (url: string) => Promise<void>
    openPath: (filePath: string) => Promise<string>
    openInNewWindow: (filePath: string) => Promise<boolean>
    copyFile: (src: string, dest: string) => Promise<void>
    setLanguage: (locale: 'en' | 'zh-CN') => void
    allowQuit: () => void
    notifyQuitPending: () => void
  }
  files: {
    resolvePaths: (
      paths: string[],
    ) => Promise<{ directories: string[]; markdownFiles: string[]; explicitFiles: string[] }>
    getPathForFile: (file: File) => string
  }
  dialog: {
    openFiles: () => Promise<string[]>
    openFolder: () => Promise<string | null>
    openFolderPath: () => Promise<string | null>
    saveFile: (defaultPath?: string) => Promise<string | null>
    saveHtmlFile: (defaultPath?: string) => Promise<string | null>
    // App-modal confirm box (replaces window.confirm). Returns true when the user accepts.
    confirm: (opts: {
      message: string
      detail?: string
      okText?: string
      cancelText?: string
    }) => Promise<boolean>
    // ADR-0038 §3.1.3: Open / Copy / Cancel choice before handing a link to the OS.
    confirmOpenExternal: (target: string) => Promise<ExternalOpenChoice>
    // Four-way choice for a file resolved outside the workspace root.
    confirmWorkspaceExternal: (target: string) => Promise<WorkspaceExternalChoice>
  }
  window: {
    maximize: () => Promise<void>
    unmaximize: () => Promise<void>
    isMaximized: () => Promise<boolean>
  }
  menu: {
    setEditable: (editable: boolean) => void
    setHasDocument: (has: boolean) => void
    setHasFolder: (has: boolean) => void
    setHasDraft: (has: boolean) => void
    setFileLocked: (locked: boolean) => void
    setHasOtherWindows: (has: boolean) => void
  }
  tabs: {
    beginDrag: (handoff: TabHandoff, preferredToken?: string) => Promise<{ token: string }>
    drop: (token: string, index: number) => Promise<TabDragResult>
    detach: (token: string) => Promise<TabDragResult>
    cancelDrag: (token: string) => Promise<void>
    takeHandoff: () => Promise<{ token: string; handoff: TabHandoff } | null>
    acceptAck: (token: string) => Promise<void>
    moveToWindow: (token: string, targetWindowId: number, index?: number) => Promise<TabDragResult>
    listWindows: () => Promise<TabWindowInfo[]>
  }
  clipboard: {
    writeText: (text: string) => Promise<void>
    writeImage: (src: string) => Promise<void>
    writeSvg: (svg: string) => Promise<void>
  }
  onTabAccept: (callback: (payload: { token: string; handoff: TabHandoff }) => void) => () => void
  onTabRemove: (callback: (payload: { tabId: string }) => void) => () => void
  onMenuEvent: (event: MenuEvent, callback: (data?: string | string[]) => void) => () => void
  onFileChanged: (callback: (data: { id: string; filePath: string }) => void) => () => void
  onFolderChanged: (callback: (data: { dirPath: string }) => void) => () => void
  onDocumentRefresh: (callback: (data: { id: string }) => void) => () => void
  onOpenPaths: (callback: (paths: string[]) => void) => () => void
  onRevealFile: (callback: (filePath: string) => void) => () => void
  onAppRequestQuit: (callback: () => void) => () => void
  onReplaceProgress: (
    callback: (progress: { cancelToken: string; done: number; total: number }) => void,
  ) => () => void
}

declare global {
  interface Window {
    api: Api
  }
}
