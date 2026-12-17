import { test, expect } from '@playwright/test'
import {
  launchApp,
  closeApp,
  installConfirmSpy,
  getConfirmCalls,
  waitForAppReady,
  type AppHandle,
} from '../helpers/launch'
import { mkTempDir } from '../helpers/temp'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The findings that cross real system boundaries (PLAN-tabs-followup-fixes-2026-12-11).
// Every other finding is locked at unit/component level in the official test files
// (useDocuments.test.tsx, tab-bar.test.tsx, workspaceSwitch.test.ts, ui.test.tsx, …): a red
// unit test there cannot prove that the real New Draft gesture or the OS file-open ->
// aggregate-dialog -> workspace-swap wiring is repaired, so these journeys stay at e2e
// per ADR-0043 §2.3. The F33 transient frame is locked at unit level (openWorkspaceCore);
// only the real blank-start journey's final state is locked here.
//
// Both native-dialog assertions are system-boundary findings: the call record is never
// the only assertion — a user-visible follow-up result is asserted alongside it.
test.describe('tabs followup: draft and workspace boundaries', () => {
  let handle: AppHandle
  let scratch: string

  test.beforeEach(async () => {
    handle = await launchApp()
    scratch = mkTempDir('markflow-followup-')
    mkdirSync(scratch, { recursive: true })
  })
  test.afterEach(async () => {
    await closeApp(handle)
  })

  test('New Draft keeps the outgoing tab draft and asks no unsaved question', async () => {
    const { page } = handle
    await waitForAppReady(page)

    // Arrange a real on-disk file, opened through the same IPC as the Open File dialog.
    await page.evaluate((root) => window.api.documents.setWorkspaceRoot(root), scratch)
    const aFile = join(scratch, 'a.md')
    writeFileSync(aFile, '# A\n\nbody alpha\n', 'utf-8')
    const aId = await page.evaluate(
      (file) =>
        window.api.documents.import(file).then((doc) => {
          if (!doc) throw new Error('documents.import returned null')
          return doc.id
        }),
      aFile,
    )
    await page.evaluate(
      ({ root, id }) => {
        // The app's test hooks (__uiStore / __tabs / __queryClient) are untyped globals on window.
        const w = window as any
        // e2e-arrange-hook: deterministic workspace fixture for the gesture under test
        w.__uiStore.getState().setWorkspaceRoot(root)
        const tabId = w.__tabs.getState().openTab(id, { title: 'a', editable: true })
        w.__tabs.getState().activateTab(tabId)
        // e2e-arrange-hook: edit mode is a fixture; the draft is produced by real typing below
        w.__uiStore.getState().setViewMode('edit')
        w.__queryClient.invalidateQueries({ queryKey: ['documents'] })
      },
      { root: scratch, id: aId },
    )

    const editor = page.locator('.cm-content')
    await editor.click()
    await page.keyboard.type('unsaved tail')
    await expect(editor).toContainText('unsaved tail')

    // e2e-act-exception: native-dialog-response: OS dialog buttons cannot be driven by Playwright
    await installConfirmSpy(handle, { defaultResponse: 1 })

    // ACT: the real toolbar gesture — no internal createDraft() call.
    await page.getByTestId('new-document-btn').click()

    // Positive assertion first: a draft tab was really opened (so the negative one cannot
    // pass merely because nothing happened).
    await expect(
      page.getByTestId('tab-bar').locator('[role="tab"][aria-selected="true"]'),
    ).toContainText('Untitled')
    const calls = await getConfirmCalls(handle)
    expect(calls.filter((call) => call.message?.toLowerCase().includes('unsaved'))).toHaveLength(0)

    // Switch back through the tab strip: the outgoing document's draft must still be there.
    await page.getByTestId('tab-bar').getByRole('tab').filter({ hasText: 'a' }).click()
    await expect(page.locator('.cm-content')).toContainText('unsaved tail')
  })

  test('F33: opening a folder from the blank welcome state shows one complete workspace', async () => {
    const { page } = handle
    await waitForAppReady(page)

    // Blank start is the F33 repro. The transient "folder bar + empty tree" frame is locked at
    // unit level (openWorkspaceCore gated on importFiles); this journey locks the user-visible
    // end state — welcome -> complete workspace — through the real OS file-open boundary.
    // Both states are end states, so web-first retrying assertions are correct here; this is not a
    // timing claim about the transient frame (that is locked at unit level).
    await expect(page.getByTestId('sidebar-welcome-state')).toBeVisible()
    await expect(page.getByTestId('current-folder-bar')).toHaveCount(0)

    const folder = join(scratch, 'fresh')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'a.md'), '# Fresh\n', 'utf-8')

    // e2e-act-exception: os-file-open-event: the OS file-open event has no DOM path
    await handle.electronApp.evaluate((electron: any, path: string) => {
      electron.BrowserWindow.getAllWindows()[0]?.webContents.send('app:open-paths', [path])
    }, folder)

    await expect(page.getByTestId('current-folder-bar')).toHaveText('fresh')
    await expect(page.getByTestId('doc-item').filter({ hasText: 'a' })).toBeVisible()
    await expect(page.getByTestId('tab-bar').getByRole('tab')).toHaveCount(0)
  })

  test('switching workspace prompts once for every dirty tab; Cancel keeps root, tabs and draft', async () => {
    const { page } = handle
    await waitForAppReady(page)

    // Two roots. b.md lives in the current one; c.md is in the one the user switches to.
    const ws1 = join(scratch, 'ws1')
    const ws2 = join(scratch, 'ws2')
    mkdirSync(ws1, { recursive: true })
    mkdirSync(ws2, { recursive: true })
    const aFile = join(ws1, 'a.md')
    const bFile = join(ws1, 'b.md')
    writeFileSync(aFile, '# A\n', 'utf-8')
    writeFileSync(bFile, '# B\n', 'utf-8')
    writeFileSync(join(ws2, 'c.md'), '# C\n', 'utf-8')

    await page.evaluate(
      ({ root, files }) => {
        // The app's test hooks (__uiStore / __queryClient) are untyped globals on window.
        const w = window as any
        // e2e-arrange-hook: import the first workspace through the real bridge
        w.__uiStore.getState().setWorkspaceRoot(root)
        return window.api.documents
          .setWorkspaceRoot(root)
          .then(() => window.api.documents.importMany(files))
          .then(() => w.__queryClient.invalidateQueries({ queryKey: ['documents'] }))
      },
      { root: ws1, files: [aFile, bFile] },
    )
    await page.evaluate(() => {
      // The app's test hook (__tabs) is an untyped global on window.
      const w = window as any
      return window.api.documents
        .list()
        .then((docs: Array<{ id: string; filePath?: string | null }>) => {
          const byName = (name: string) =>
            docs.find((doc) => (doc.filePath ?? '').replace(/\\/g, '/').endsWith(`/${name}`))
          const a = byName('a.md')
          const b = byName('b.md')
          if (!a || !b) throw new Error('workspace fixtures a.md / b.md are missing')
          const aTab = w.__tabs.getState().openTab(a.id, { title: 'a' })
          w.__tabs.getState().openTab(b.id, { title: 'b' })
          // e2e-arrange-hook: the bug condition is a background dirty tab behind a clean active tab
          w.__uiStore.getState().reportUnsavedBuffer(b.id, 'background draft', 'b')
          // e2e-arrange-hook: the global dirty mirror stays false, hiding b from the single guard
          w.__uiStore.getState().setDirty(false)
          // e2e-arrange-hook: mirror a clean active document after the background edit
          w.__uiStore.getState().setActiveDocumentId(a.id)
          w.__tabs.getState().activateTab(aTab)
        })
    })
    await expect(page.getByTestId('tab-bar').getByRole('tab')).toHaveCount(2)
    await expect(
      page.getByTestId('tab-bar').locator('[role="tab"][aria-selected="true"]'),
    ).toHaveText('a')

    // e2e-act-exception: native-dialog-response: OS dialog buttons cannot be driven by Playwright
    await installConfirmSpy(handle, { responses: [0, 1] }) // first Cancel, then Discard
    // e2e-act-exception: os-file-open-event: the OS file-open event has no DOM path
    await handle.electronApp.evaluate((electron: any, folder: string) => {
      electron.BrowserWindow.getAllWindows()[0]?.webContents.send('app:open-paths', [folder])
    }, ws2)

    // The single prompt must name the BACKGROUND dirty tab, not just the active one.
    await expect.poll(async () => (await getConfirmCalls(handle)).length).toBe(1)
    expect((await getConfirmCalls(handle))[0].message).toContain('b')

    // Cancel vetoes the whole switch: user-visible workspace, tabs and draft are unchanged.
    // The draft read-back after clicking b is the observable completion signal — if the veto
    // were async and later replaced the workspace, this tab/draft would no longer be here.
    await expect(page.getByTestId('current-folder-bar')).toHaveText('ws1')
    await expect(page.getByTestId('tab-bar').getByRole('tab')).toHaveCount(2)
    await expect(
      page.getByTestId('tab-bar').locator('[role="tab"][aria-selected="true"]'),
    ).toHaveText('a')
    await page.getByTestId('tab-bar').getByRole('tab').filter({ hasText: 'b' }).click()
    await expect(page.locator('.cm-content')).toContainText('background draft')

    // Discard on a second open lands on the new root. F16: a folder open imports c.md into the
    // sidebar but creates no tab — no first document is auto-opened (ADR-0041 decision 8).
    // e2e-act-exception: os-file-open-event: the OS file-open event has no DOM path
    await handle.electronApp.evaluate((electron: any, folder: string) => {
      electron.BrowserWindow.getAllWindows()[0]?.webContents.send('app:open-paths', [folder])
    }, ws2)
    await expect(page.getByTestId('current-folder-bar')).toHaveText('ws2')
    await expect(page.getByTestId('doc-item').filter({ hasText: 'c' })).toBeVisible()
    await expect(page.getByTestId('tab-bar').getByRole('tab')).toHaveCount(0)
  })
})
