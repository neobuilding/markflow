// Executable source of truth for the boundary categories introduced by ADR-0043.
// Not a test file: `vitest.config.ts` collects `e2e/**/*.test.ts`, which this name cannot match.
//
// ADR-0043 explains these tables; this module is the single place a guard can import them from.
// Changing a category or an approval means updating both this file and the ADR in the same commit.

export type BoundaryKind = 'system-boundary' | 'narrow-exemption'

export interface BoundaryCategory {
  readonly id: string
  readonly kind: BoundaryKind
  readonly allowedTarget: string
  readonly requirement: string
}

export interface ActExceptionCategory {
  readonly id: string
  readonly allowedTrigger: string
  readonly requirement: string
}

export interface ApprovedFinding {
  /** Repository-relative POSIX path of the spec that owns the finding. */
  readonly file: string
  /** Stable, business-language `test(...)` title; dynamic titles cannot be approved. */
  readonly testTitle: string
  /** Whitespace-normalised qualified chain, e.g. `__uiStore.getState().activeDocumentId`. */
  readonly target: string
  readonly category: string
  readonly owner: string
  readonly reviewCondition: string
}

export const BOUNDARY_CATEGORIES: readonly BoundaryCategory[] = [
  {
    id: 'preload-bridge-surface',
    kind: 'system-boundary',
    allowedTarget: 'window.api.* existence and return shape',
    requirement: 'The bridge itself is the subject; a low-level preload test exists.',
  },
  {
    id: 'native-menu-state',
    kind: 'system-boundary',
    allowedTarget: 'Electron menu item label / type / checked / accelerator',
    requirement: 'Playwright cannot read an OS menu; assert a visible UI result too.',
  },
  {
    id: 'native-dialog-response',
    kind: 'system-boundary',
    allowedTarget: 'native confirm answer record; BrowserWindow.close()-driven close handler',
    requirement: 'The call record is never the only assertion; assert a visible follow-up result.',
  },
  {
    id: 'clipboard-payload',
    kind: 'system-boundary',
    allowedTarget: 'real system clipboard text / image / SVG',
    requirement: 'Read through the shared helper, never a test-injected probe.',
  },
  {
    id: 'cross-window-handoff',
    kind: 'system-boundary',
    allowedTarget: 'handoff token / ACK bridge result',
    requirement: 'Only when no DOM proxy exists; prefer DOM.',
  },
  {
    id: 'render-probe',
    kind: 'narrow-exemption',
    allowedTarget: 'a test-injected probe reading rendered DOM, computed style or image',
    requirement: 'Per-finding approval; never reads the application store.',
  },
  {
    id: 'storage-contract',
    kind: 'narrow-exemption',
    allowedTarget: 'browser persistence key presence / absence',
    requirement: 'One e2e max for the post-restart default; never read business state.',
  },
  {
    id: 'perf-residue-contract',
    kind: 'system-boundary',
    allowedTarget: 'perf / residue gate metrics and temporary-directory residue',
    requirement: 'Consistent with ADR-0035 / ADR-0036; unchanged by this decision.',
  },
]

export const ACT_EXCEPTION_CATEGORIES: readonly ActExceptionCategory[] = [
  {
    id: 'native-menu-api',
    allowedTrigger: 'Menu.getApplicationMenu()?.getMenuItemById(...).click(); menu.set*',
    requirement: 'Menu registration / accelerator / state unit test.',
  },
  {
    id: 'native-dialog-response',
    allowedTrigger: 'confirm-spy auto-answer; BrowserWindow.close() / win.close()',
    requirement: 'Close/decision unit test plus a visible-result e2e.',
  },
  {
    id: 'os-file-open-event',
    allowedTrigger: "webContents.send('app:open-paths', paths)",
    requirement: 'open-paths IPC handler unit test plus a visible workspace-sidebar result e2e.',
  },
  {
    id: 'system-clipboard',
    allowedTrigger: 'clipboard.writeImage / writeSvg to the real clipboard',
    requirement: 'Preload contract unit test plus a real read-back assertion.',
  },
  {
    id: 'native-print-dialog',
    allowedTrigger: 'setPrinting; export.print() stub',
    requirement: 'Export / print state-machine unit test.',
  },
  {
    id: 'cross-window-html5-drag',
    allowedTrigger: 'beginDrag() + moveToWindow()',
    requirement: 'Component pointer-timing test plus real cross-window IPC/ACK e2e.',
  },
  {
    id: 'process-quit',
    allowedTrigger: 'app.quit()',
    requirement: 'Lifecycle unit test.',
  },
]

// Populated as the §7.1 migration completes. The full-scan test in
// e2e-observable-assertions.test.ts asserts that every entry still matches a real finding,
// so an approval cannot rot into a permanent file-wide exemption.
export const APPROVED_FINDINGS: readonly ApprovedFinding[] = [
  {
    file: 'e2e/app/format-shortcuts.e2e.spec.ts',
    testTitle: 'File Details owns ⌘⇧I and nothing claims ⌘I',
    target: 'getApplicationMenu()',
    category: 'native-menu-state',
    owner: 'e2e owner',
    reviewCondition: 're-check after every accelerator change (menu.test.ts)',
  },
  {
    file: 'e2e/app/sidebar-shortcuts.e2e.spec.ts',
    testTitle: 'the export command owns ⌘⇧X and nothing claims ⌘⇧E',
    target: 'getApplicationMenu()',
    category: 'native-menu-state',
    owner: 'e2e owner',
    reviewCondition: 're-check after every accelerator change (menu.test.ts)',
  },
  {
    file: 'e2e/app/document-lifecycle.e2e.spec.ts',
    testTitle: 'the native File > New Draft item follows the at-most-one-draft rule',
    target: 'Menu.getApplicationMenu()',
    category: 'native-menu-state',
    owner: 'e2e owner',
    reviewCondition:
      're-check after every menu state change; visible button state is also asserted',
  },
  ...[
    ['the native menu keeps the conventional top-level order', 'Menu.getApplicationMenu()'],
    [
      'menu state IPC (menu:set-*) reaches the main process without error',
      'Menu.getApplicationMenu()',
    ],
    ['switching language updates the native menu labels', 'Menu.getApplicationMenu()'],
    [
      'role-based menu items follow the in-app language, not the system locale',
      'Menu.getApplicationMenu()',
    ],
  ].map(([testTitle, target]) => ({
    file: 'e2e/app/menu-i18n-lifecycle.e2e.spec.ts',
    testTitle: testTitle as string,
    target: target as string,
    category: 'native-menu-state',
    owner: 'e2e owner',
    // These tests read the OS menu itself: Playwright has no locator for a native menu, so the
    // menu label list is the boundary and there is no DOM proxy. Do not claim a visible DOM
    // assertion that does not exist — that would make the approval's review condition stale.
    reviewCondition:
      're-check after every menu label change; the OS menu labels are the boundary and no DOM proxy exists',
  })),
  ...[
    [
      'dialog:confirm (app-modal focus fix) is a callable bridge function',
      'window.api.dialog.confirm',
    ],
    ['window:maximize / is-maximized toggle and report state', 'window.api.window.isMaximized()'],
    ['app:getInitialPaths and app:getVersion respond', 'window.api.app.getInitialPaths()'],
    ['app:getInitialPaths and app:getVersion respond', 'window.api.app.getVersion()'],
    ['app:getInitialPaths and app:getVersion respond', 'window.api.app.getVersion().length'],
    [
      'files:resolvePaths returns classified directories + markdown files',
      'window.api.files.resolvePaths([])',
    ],
    ['the replace bridge is registered with all four channels', 'window.api.replace.cancel'],
    ['app:setTheme / getTheme round-trip (theme handlers split)', 'window.api.app.getTheme()'],
  ].map(([testTitle, target]) => ({
    file: 'e2e/app/preload-contract.e2e.spec.ts',
    testTitle: testTitle as string,
    target: target as string,
    category: 'preload-bridge-surface',
    owner: 'preload owner',
    reviewCondition: 're-check when the Api interface or preload exposure changes',
  })),
  // Preload surface assertions found by the strengthened scanner. Each is the bridge itself as the
  // subject (ADR-0043 §2.2), backed by the preload unit tests, not a stand-in for a DOM result.
  //
  // One approval per (file, test title, target): `isApprovedBoundary` matches with `.some()`, and a
  // target is matched as a qualified-chain PREFIX, so one entry already covers every finding that
  // reads the same bridge member inside the same test. Listing the same triple twice would only
  // add noise and would drift out of sync with the scanner.
  {
    file: 'e2e/app/app-launch.e2e.spec.ts',
    testTitle: 'boots, renders, and exposes the preload bridge',
    target: 'window.api',
    category: 'preload-bridge-surface',
    owner: 'preload owner',
    reviewCondition: 're-check when the Api interface or preload exposure changes',
  },
  ...(
    [
      [
        'search:query returns the frozen envelope (handler still registered)',
        'window.api.search.query',
      ],
      [
        'onMenuEvent subscription returns a callable unsubscribe function',
        'window.api.onMenuEvent',
      ],
      [
        'files:getPathForFile returns a string and does not throw (webUtils import)',
        'window.api.files.getPathForFile',
      ],
    ] as const
  ).map(([testTitle, target]) => ({
    file: 'e2e/app/preload-contract.e2e.spec.ts',
    testTitle,
    target,
    category: 'preload-bridge-surface',
    owner: 'preload owner',
    reviewCondition: 're-check when the Api interface or preload exposure changes',
  })),
  // Node identity and per-frame widths are not expressible by a DOM locator; the probes read only
  // rendered DOM/geometry, never the application store (ADR-0043 §2.2 render-probe).
  ...[
    ['re-parsing reuses unchanged blocks and does not reload images (R4 / N3)', 'window.__probeP'],
    [
      're-parsing reuses unchanged blocks and does not reload images (R4 / N3)',
      'window.__probeImg',
    ],
    ['the shell does not shift width while diagrams are re-baked', 'window.__p'],
  ].map(([testTitle, target]) => ({
    file: 'e2e/app/preview-render-pipeline.e2e.spec.ts',
    testTitle: testTitle as string,
    target: target as string,
    category: 'render-probe',
    owner: 'e2e owner',
    reviewCondition: 'drop when a web-first locator can express node identity / per-frame widths',
  })),
  // A test-injected event trace has no DOM proxy; it is a harness sanity lock, not a store read.
  {
    file: 'e2e/app/rename-roundtrip.e2e.spec.ts',
    testTitle: 'in-app rename a.md -> b.md -> a.md (TODO-4 repro steps)',
    target: 'window.__trace',
    category: 'render-probe',
    owner: 'e2e owner',
    reviewCondition: 'drop when the folder-changed event gains a DOM-visible proxy',
  },
  // D19: theme choice and Search surface are two independent persistence requirements.
  {
    file: 'e2e/app/theme.e2e.spec.ts',
    testTitle: 'the theme choice is not persisted across launches (ADR-0028 R-f)',
    target: 'localStorage.length',
    category: 'storage-contract',
    owner: 'e2e owner',
    reviewCondition: 'one e2e per persistence requirement; read key presence only, never a value',
  },
  {
    file: 'e2e/app/sidebar-search.e2e.spec.ts',
    testTitle: 'Search view surface, grouped results, and hit navigation',
    target: 'window.localStorage',
    category: 'storage-contract',
    owner: 'e2e owner',
    reviewCondition: 'one e2e per persistence requirement; read key presence only, never a value',
  },
]
