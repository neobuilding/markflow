import { test, expect, type Locator, type Page } from '@playwright/test'
import { launchApp, waitForAppReady, closeApp, type AppHandle } from '../helpers/launch'
import { resetAppState } from '../helpers/reset'
import { mkTempDir } from '../helpers/temp'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * The window that received the detached tab.
 *
 * A detach MOVES one tab into a new BrowserWindow, but the SOURCE window can still hold a
 * tab (the one that was not detached). "The window that shows exactly one tab" would
 * therefore happily pick the source window, and every assertion made against it would pass
 * while proving nothing about the handoff. Select by window identity instead.
 */
function detachedWindow(handle: AppHandle): Page {
  const other = handle.electronApp.windows().find((page) => page !== handle.page)
  if (!other) throw new Error('the detached window did not open')
  return other
}

/**
 * Match a document row by its exact path. Every file node — including expanded subfolder rows —
 * shares `data-testid="doc-item"`, and a row's visible text also carries a locale-dependent
 * timestamp, so only `data-path` identifies one document unambiguously.
 */
function locateFileRow(page: Page, filePath: string): Locator {
  return page.getByTestId('doc-item').and(page.locator(`[data-path=${JSON.stringify(filePath)}]`))
}

// ADR-0040: a real detached tab must create a NEW BrowserWindow that shows the
// handed-off document. The handoff payload/ACK sequencing is unit-tested; this spec
// only proves the OS-level drag → new window path is wired end to end.
test.describe('tab drag detach', () => {
  test.describe.configure({ mode: 'serial' })
  let handle: AppHandle
  let scratch: string

  test.beforeAll(async () => {
    handle = await launchApp()
  })

  test.beforeEach(async () => {
    await resetAppState(handle)
    scratch = mkTempDir('markflow-detach-')
    mkdirSync(scratch, { recursive: true })
    writeFileSync(join(scratch, 'a.md'), '# Detached A\n', 'utf-8')
    await handle.page.evaluate(
      async ({ root, file }) => {
        await window.api.documents.setWorkspaceRoot(root)
        await window.api.documents.import(file)
        const w = window as any
        w.__uiStore.getState().setWorkspaceRoot(root)
        w.__queryClient.invalidateQueries({ queryKey: ['documents'] })
      },
      { root: scratch, file: join(scratch, 'a.md') },
    )
  })

  // e2e-arrange-hook: teardown closes extra test windows
  test.afterEach(async () => {
    for (const extra of handle.electronApp.windows().slice(1)) await extra.close()
  })

  test.afterAll(async () => {
    await closeApp(handle)
  })

  test('dragging a tab out opens a new window showing that document and workspace', async () => {
    await handle.page.evaluate(async () => {
      const docs = await window.api.documents.list()
      const w = window as any
      w.__tabs.getState().reset()
      const id = w.__tabs.getState().openTab(docs[0].id, { title: docs[0].title })
      w.__tabs.getState().activateTab(id)
    })
    const tab = handle.page.locator('[data-testid="tab-bar"] [role="tab"]').first()
    const opened = handle.electronApp.waitForEvent('window')
    const dataTransfer = await handle.page.evaluateHandle(() => new DataTransfer())
    await tab.dispatchEvent('dragstart', { dataTransfer })
    await tab.dispatchEvent('dragend', { dataTransfer })
    const second = await opened
    await waitForAppReady(second)
    const destination = detachedWindow(handle)
    await expect(destination.getByTestId('tab-bar').getByRole('tab')).toHaveCount(1)
    await expect(destination.getByTestId('tab-bar').getByRole('tab').first()).toHaveText('a')
    await expect(destination.getByTestId('current-folder-bar')).toContainText(basename(scratch))
    // The renderer's workspace is visible in the detached window's file tree.
    await expect(
      destination.getByTestId('doc-item').filter({ hasText: 'a.md' }).first(),
    ).toBeVisible()
  })

  test('detached window watches its workspace for external content changes', async () => {
    await handle.page.evaluate(async () => {
      const docs = await window.api.documents.list()
      const w = window as any
      w.__tabs.getState().reset()
      const id = w.__tabs.getState().openTab(docs[0].id, { title: docs[0].title })
      w.__tabs.getState().activateTab(id)
    })
    const tab = handle.page.locator('[data-testid="tab-bar"] [role="tab"]').first()
    const opened = handle.electronApp.waitForEvent('window')
    const dataTransfer = await handle.page.evaluateHandle(() => new DataTransfer())
    await tab.dispatchEvent('dragstart', { dataTransfer })
    await tab.dispatchEvent('dragend', { dataTransfer })
    await opened
    const destination = detachedWindow(handle)
    await waitForAppReady(destination)
    await expect(destination.locator('.cm-content')).toContainText('Detached A')

    // A detached-tab window never calls documents:set-workspace-root; the watcher must
    // already have been started by createWindow in the new window's context.
    writeFileSync(join(scratch, 'a.md'), '# Detached A\n\nEXTERNAL EDIT\n', 'utf-8')
    await expect(destination.getByTestId('external-reload-btn')).toBeVisible({ timeout: 15_000 })
    await destination.getByTestId('external-reload-btn').click()
    await expect(destination.locator('.cm-content')).toContainText('EXTERNAL EDIT')
  })
  test('detaching a dirty tab carries its draft into the new window', async () => {
    await handle.page.evaluate(async () => {
      const docs = await window.api.documents.list()
      const w = window as any
      w.__tabs.getState().reset()
      const id = w.__tabs.getState().openTab(docs[0].id, { title: docs[0].title })
      w.__tabs.getState().activateTab(id)
      // e2e-arrange-hook: deterministic fixture for the behaviour under test
      w.__uiStore.getState().reportUnsavedBuffer(docs[0].id, '# Dirty A\n', 'dirty.md')
      // e2e-arrange-hook: deterministic fixture for the behaviour under test
      w.__uiStore.getState().setDirty(true)
    })
    const opened = handle.electronApp.waitForEvent('window')
    await handle.page
      .locator('[data-testid="tab-bar"] [role="tab"]')
      .first()
      .click({ button: 'right' })
    await handle.page.getByTestId('tab-menu-detach').click()
    await waitForAppReady(await opened)
    const destination = detachedWindow(handle)
    await expect(destination.getByTestId('status-unsaved')).toBeVisible()
    await expect(destination.locator('.cm-content')).toContainText('Dirty A')
    await expect(destination.getByTestId('tab-bar').getByRole('tab')).toContainText('dirty.md')
  })

  test('detaching a non-active tab from a multi-tab window carries its document and workspace', async () => {
    const bPath = join(scratch, 'b.md')
    writeFileSync(bPath, '# Detached B\n', 'utf-8')
    await handle.page.evaluate(async (file) => {
      await window.api.documents.import(file)
      const docs = await window.api.documents.list()
      const w = window as any
      w.__tabs.getState().reset()
      const first = docs.find((doc: any) => doc.filePath.endsWith('a.md'))
      const second = docs.find((doc: any) => doc.filePath.endsWith('b.md'))
      if (!first || !second) throw new Error('detach fixture documents are missing')
      w.__tabs.getState().openTab(first.id, { title: first.title })
      w.__tabs.getState().openTab(second.id, { title: second.title, activate: false })
    }, bPath)
    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(2)

    const opened = handle.electronApp.waitForEvent('window')
    await handle.page
      .locator('[data-testid="tab-bar"] [role="tab"]')
      .nth(1)
      .click({ button: 'right' })
    await handle.page.getByTestId('tab-menu-detach').click()
    await waitForAppReady(await opened)
    const destination = detachedWindow(handle)
    await expect(destination.getByTestId('tab-bar').getByRole('tab')).toHaveCount(1)
    // The RIGHT-CLICKED tab is the one that travels, not the tab that happened to be active:
    // the source window still shows 'a', the new window must show 'b'.
    await expect(destination.getByTestId('tab-bar').getByRole('tab').first()).toHaveText('b')
    // The handed-off document is the ACTIVE document of the new window.
    await expect(
      destination.getByTestId('tab-bar').locator('[role="tab"][aria-selected="true"]'),
    ).toHaveCount(1)
    await expect(destination.getByTestId('current-folder-bar')).toContainText(basename(scratch))
    await expect(destination.getByTestId('doc-item').filter({ hasText: 'b.md' })).toBeVisible()
    // The source window kept the tab that was NOT detached.
    await expect(handle.page.getByTestId('tab-bar').getByRole('tab')).toHaveCount(1)
    await expect(handle.page.getByTestId('tab-bar').getByRole('tab').first()).toHaveText('a')
  })

  test('detaching a tab opens a new window showing that document', async () => {
    await handle.page.evaluate(async () => {
      const docs = await window.api.documents.list()
      const w = window as any
      w.__tabs.getState().reset()
      const id = w.__tabs.getState().openTab(docs[0].id, { title: docs[0].title })
      w.__tabs.getState().activateTab(id)
    })
    await expect(handle.page.getByTestId('tab-bar')).toBeVisible()

    const windowsBefore = handle.electronApp.windows().length
    const opened = handle.electronApp.waitForEvent('window')
    // Drive the REAL context-menu path: it builds the handoff via buildTabHandoff and calls
    // beginTabDrag/detachTabToNewWindow, unlike the old hand-written payload.
    await handle.page
      .locator('[data-testid="tab-bar"] [role="tab"]')
      .first()
      .click({ button: 'right' })
    await handle.page.getByTestId('tab-menu-detach').click()
    const second = await opened
    await waitForAppReady(second)
    await expect.poll(() => handle.electronApp.windows().length).toBe(windowsBefore + 1)
    // The new renderer consumes take-handoff at startup and mounts a tab for it.
    // waitForEvent('window') can resolve before the renderer boots, so the tab-count
    // assertion below retries until the handoff has been consumed.
    //
    // The destination must show the re-imported document AND be rooted at the file's folder.
    // A window with an empty tab strip / empty workspace silently satisfies the old assertion.
    const destinationPage = detachedWindow(handle)
    await expect(destinationPage.getByTestId('tab-bar').getByRole('tab')).toHaveCount(1)
    await expect(destinationPage.getByTestId('tab-bar').getByRole('tab').first()).toHaveText('a')
    await expect(destinationPage.getByTestId('current-folder-bar')).toContainText(basename(scratch))
    await expect(destinationPage.getByTestId('doc-item').filter({ hasText: 'a.md' })).toBeVisible()
  })

  // Requirement-driven, black-box case: a detach must reopen the SOURCE workspace, not merely
  // the handed-off file's parent folder. A tab in `sub/b.md` must leave both windows showing
  // `a.md` at the workspace root and the `sub` folder in the tree. No store/IPC peeking here:
  // these are the rows the user actually looks at.
  test('detaching a tab from a subfolder reopens the source workspace, not just its folder', async () => {
    const subDir = join(scratch, 'sub')
    const bPath = join(subDir, 'b.md')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(bPath, '# Detached B\n', 'utf-8')
    await handle.page.evaluate(async (file) => {
      await window.api.documents.import(file)
      const docs = await window.api.documents.list()
      const w = window as any
      const doc = docs.find((item: any) => item.filePath.endsWith('b.md'))
      if (!doc) throw new Error('detach fixture document is missing')
      w.__tabs.getState().reset()
      const id = w.__tabs.getState().openTab(doc.id, { title: doc.title })
      w.__tabs.getState().activateTab(id)
      w.__queryClient.invalidateQueries({ queryKey: ['documents'] })
    }, bPath)

    await expect(handle.page.getByTestId('current-folder-bar')).toContainText(basename(scratch))
    await expect(locateFileRow(handle.page, join(scratch, 'a.md'))).toBeVisible()

    const opened = handle.electronApp.waitForEvent('window')
    await handle.page
      .locator('[data-testid="tab-bar"] [role="tab"]')
      .first()
      .click({ button: 'right' })
    await handle.page.getByTestId('tab-menu-detach').click()
    await waitForAppReady(await opened)
    await expect
      .poll(async () => {
        for (const page of handle.electronApp.windows()) {
          if ((await page.locator('[data-testid="tab-bar"] [role="tab"]').count()) === 1) return 1
        }
        return 0
      })
      .toBe(1)
    const destination = detachedWindow(handle)

    await expect(destination.getByTestId('current-folder-bar')).toContainText(basename(scratch))
    await expect(locateFileRow(destination, join(scratch, 'a.md'))).toBeVisible()
    await expect(destination.getByTestId('folder-row').filter({ hasText: 'sub' })).toBeVisible()
  })

  // Requirements-driven matrix for "detach to new window" (ADR-0040 §3.5): pin state,
  // active state and file location are independent dimensions. Every row asserts the same
  // USER-VISIBLE contract through DOM locators — one tab carrying the target document,
  // the source workspace folder bar, and the workspace tree — not internal store state.
  for (const scenario of [
    { name: 'root file, active, pinned', sub: false, active: true, pinned: true },
    { name: 'root file, non-active, unpinned', sub: false, active: false, pinned: false },
    { name: 'subfolder file, active, unpinned', sub: true, active: true, pinned: false },
    { name: 'subfolder file, non-active, pinned', sub: true, active: false, pinned: true },
  ]) {
    test(`detach matrix: ${scenario.name}`, async () => {
      const subDir = join(scratch, 'sub')
      const bPath = join(subDir, 'b.md')
      mkdirSync(subDir, { recursive: true })
      writeFileSync(bPath, '# Detached B\n', 'utf-8')
      await handle.page.evaluate(
        async ({ file, sub, active, pinned }) => {
          await window.api.documents.import(file)
          const docs = await window.api.documents.list()
          const w = window as any
          const a = docs.find((doc: any) => doc.filePath.endsWith('a.md'))
          const b = docs.find((doc: any) => doc.filePath.endsWith('b.md'))
          if (!a || !b) throw new Error('detach matrix fixtures are missing')
          w.__tabs.getState().reset()
          const aTab = w.__tabs.getState().openTab(a.id, { title: a.title, unpinned: true })
          const bTab = w.__tabs.getState().openTab(b.id, { title: b.title, unpinned: false })
          const targetTab = sub ? bTab : aTab
          if (pinned) w.__tabs.getState().pinTab(targetTab)
          w.__tabs.getState().activateTab(active ? targetTab : sub ? aTab : bTab)
          w.__queryClient.invalidateQueries({ queryKey: ['documents'] })
        },
        { file: bPath, ...scenario },
      )

      const targetTitle = scenario.sub ? 'b' : 'a'
      const tab = handle.page
        .locator('[data-testid="tab-bar"] [role="tab"]')
        .filter({ hasText: targetTitle })
      const opened = handle.electronApp.waitForEvent('window')
      await tab.click({ button: 'right' })
      await handle.page.getByTestId('tab-menu-detach').click()
      await waitForAppReady(await opened)
      await expect
        .poll(async () => {
          for (const page of handle.electronApp.windows()) {
            if ((await page.locator('[data-testid="tab-bar"] [role="tab"]').count()) === 1) return 1
          }
          return 0
        })
        .toBe(1)
      const destination = detachedWindow(handle)

      await expect(destination.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(1)
      await expect(
        destination
          .locator('[data-testid="tab-bar"] [role="tab"]')
          .filter({ hasText: targetTitle }),
      ).toBeVisible()
      await expect(destination.getByTestId('current-folder-bar')).toContainText(basename(scratch))
      await expect(locateFileRow(destination, join(scratch, 'a.md'))).toBeVisible()
      await expect(destination.getByTestId('folder-row').filter({ hasText: 'sub' })).toBeVisible()
    })
  }
})
