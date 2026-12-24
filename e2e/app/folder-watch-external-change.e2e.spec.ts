// Reproduction for issue #66: with a workspace already open, external modifications
// to a Markdown file must be detected and reflected in the editor.
import { test, expect, type Page } from '@playwright/test'
import { launchApp, waitForAppReady, closeApp, AppHandle } from '../helpers/launch'
import { writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { mkTempDir } from '../helpers/temp'

test.describe('folder-watch external content change (issue #66)', () => {
  let handle: AppHandle
  let scratch: string

  test.beforeEach(async () => {
    handle = await launchApp()
    scratch = mkTempDir('markflow-fw-ext-')
  })
  test.afterEach(async () => {
    await closeApp(handle)
  })

  async function openFolder(page: Page, folder: string, count: number): Promise<string> {
    await page.evaluate(() => (window as any).__uiStore.getState().setWorkspaceRoot(null))
    const id = await page.evaluate(async (f) => {
      const { markdownFiles } = await (window as any).api.files.resolvePaths([f])
      await (window as any).api.documents.setWorkspaceRoot(f)
      const imported = await (window as any).api.documents.importMany(markdownFiles)
      const ui = (window as any).__uiStore.getState()
      ui.setWorkspaceRoot(f)
      // e2e-arrange-hook: deterministic fixture for the behaviour under test
      if (imported.length > 0) ui.setActiveDocumentId(imported[0].id)
      return imported.length > 0 ? imported[0].id : null
    }, folder)
    await expect
      .poll(async () => page.getByTestId('doc-item').count(), { timeout: 15_000 })
      .toBe(count)
    return id!
  }

  async function enableEditMode(page: Page): Promise<void> {
    await page.evaluate(() => {
      const ui = (window as any).__uiStore.getState()
      // e2e-arrange-hook: deterministic fixture for the behaviour under test
      ui.setEditable(true)
      // e2e-arrange-hook: deterministic fixture for the behaviour under test
      ui.setViewMode('edit')
    })
  }

  test('external edit of an open workspace file raises the reload prompt and reloads', async () => {
    const { page } = handle
    await waitForAppReady(page)
    const file = join(scratch, 'seed.md')
    writeFileSync(file, '# Seed\n\nORIGINAL BODY\n', 'utf-8')
    await openFolder(page, scratch, 1)
    await expect(page.locator('.cm-content')).toContainText('ORIGINAL BODY')

    writeFileSync(file, '# Seed\n\nEXTERNAL BODY\n', 'utf-8')

    await expect(page.getByTestId('external-reload-btn')).toBeVisible({ timeout: 15_000 })
    await page.getByTestId('external-reload-btn').click()
    await expect(page.locator('.cm-content')).toContainText('EXTERNAL BODY')
  })

  test('opening a non-active workspace file after an external edit shows the latest disk content', async () => {
    const { page } = handle
    await waitForAppReady(page)
    const a = join(scratch, 'a.md')
    const b = join(scratch, 'b.md')
    writeFileSync(a, '# A\n\nA BODY\n', 'utf-8')
    writeFileSync(b, '# B\n\nORIGINAL BODY\n', 'utf-8')
    await openFolder(page, scratch, 2)
    await page.getByTestId('doc-item').filter({ hasText: 'a' }).click()
    await expect(page.locator('.cm-content')).toContainText('A BODY')

    writeFileSync(b, '# B\n\nEXTERNAL BODY\n', 'utf-8')
    // Wait for the chokidar stability window + notification to arrive while b is not active.
    await page.waitForTimeout(2000)

    await page.getByTestId('doc-item').filter({ hasText: 'b' }).click()
    await expect(page.locator('.cm-content')).toContainText('EXTERNAL BODY')
    // Editing the clean document that adopted the fresh bytes must not pop a stale prompt.
    await enableEditMode(page)
    await page.locator('.cm-content').click()
    await page.keyboard.type(' USER EDIT')
    await expect(page.getByTestId('external-reload-btn')).toHaveCount(0)
  })

  test('recreating a deleted workspace file with new content shows the latest disk content', async () => {
    const { page } = handle
    await waitForAppReady(page)
    const a = join(scratch, 'a.md')
    const b = join(scratch, 'b.md')
    writeFileSync(a, '# A\n\nA BODY\n', 'utf-8')
    writeFileSync(b, '# B\n\nORIGINAL BODY\n', 'utf-8')
    await openFolder(page, scratch, 2)
    await page.getByTestId('doc-item').filter({ hasText: 'a' }).click()
    await expect(page.locator('.cm-content')).toContainText('A BODY')

    // Delete + recreate b.md from another program (a chokidar unlink + add pair,
    // not a `change` event). The record revives with the new bytes.
    unlinkSync(b)
    await page.waitForTimeout(1000)
    writeFileSync(b, '# B\n\nRECREATED BODY\n', 'utf-8')
    await page.waitForTimeout(2000)

    await page.getByTestId('doc-item').filter({ hasText: 'b' }).click()
    await expect(page.locator('.cm-content')).toContainText('RECREATED BODY')
  })

  test('detects an external write immediately after our own save (no 2s suppression blind spot)', async () => {
    const { page } = handle
    await waitForAppReady(page)
    const file = join(scratch, 'seed.md')
    writeFileSync(file, '# Seed\n\nORIGINAL BODY\n', 'utf-8')
    const id = await openFolder(page, scratch, 1)
    await expect(page.locator('.cm-content')).toContainText('ORIGINAL BODY')

    // Our own save updates the store, then another program overwrites the same file
    // within the old 2s own-write suppression window. The content-based check must
    // still recognise the external bytes.
    await page.evaluate(
      (docId) => window.api.documents.update(docId, { content: '# Seed\n\nOWN SAVE\n' }),
      id,
    )
    writeFileSync(file, '# Seed\n\nEXTERNAL AFTER SAVE\n', 'utf-8')

    await expect(page.getByTestId('external-reload-btn')).toBeVisible({ timeout: 15_000 })
    await page.getByTestId('external-reload-btn').click()
    await expect(page.locator('.cm-content')).toContainText('EXTERNAL AFTER SAVE')
  })

  test('activating a non-active dirty tab with an external change prompts; Ignore keeps the draft dirty', async () => {
    const { page } = handle
    await waitForAppReady(page)
    const a = join(scratch, 'a.md')
    const b = join(scratch, 'b.md')
    writeFileSync(a, '# A\n\nA BODY\n', 'utf-8')
    writeFileSync(b, '# B\n\nORIGINAL BODY\n', 'utf-8')
    await openFolder(page, scratch, 2)

    // Make b dirty while it is active, then switch back to a.
    await page.getByTestId('doc-item').filter({ hasText: 'b' }).click()
    await expect(page.locator('.cm-content')).toContainText('ORIGINAL BODY')
    await enableEditMode(page)
    await page.locator('.cm-content').click()
    await page.keyboard.type(' MY UNSAVED DRAFT')
    await expect(page.getByTestId('tab-dirty-dot')).toBeVisible()
    await page.getByTestId('doc-item').filter({ hasText: 'a' }).click()
    await expect(page.locator('.cm-content')).toContainText('A BODY')

    // External process modifies b while it is NOT active (no prompt on a).
    writeFileSync(b, '# B\n\nEXTERNAL BODY\n', 'utf-8')
    await page.waitForTimeout(2000)
    await expect(page.getByTestId('external-reload-btn')).toHaveCount(0)

    // Activating b must ask before discarding the draft.
    await page.getByTestId('doc-item').filter({ hasText: 'b' }).click()
    await expect(page.getByTestId('external-reload-btn')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText(/discard|丢弃/i)).toBeVisible()
    await page.getByTestId('external-ignore-btn').click()
    await expect(page.locator('.cm-content')).toContainText('MY UNSAVED DRAFT')
    await expect(page.getByTestId('tab-dirty-dot')).toBeVisible()
  })

  test('Reload on a non-active dirty tab with an external change discards the draft and loads disk', async () => {
    const { page } = handle
    await waitForAppReady(page)
    const a = join(scratch, 'a.md')
    const b = join(scratch, 'b.md')
    writeFileSync(a, '# A\n\nA BODY\n', 'utf-8')
    writeFileSync(b, '# B\n\nORIGINAL BODY\n', 'utf-8')
    await openFolder(page, scratch, 2)

    await page.getByTestId('doc-item').filter({ hasText: 'b' }).click()
    await enableEditMode(page)
    await page.locator('.cm-content').click()
    await page.keyboard.type(' MY UNSAVED DRAFT')
    await expect(page.getByTestId('tab-dirty-dot')).toBeVisible()
    await page.getByTestId('doc-item').filter({ hasText: 'a' }).click()

    writeFileSync(b, '# B\n\nEXTERNAL BODY\n', 'utf-8')
    await page.waitForTimeout(2000)
    await page.getByTestId('doc-item').filter({ hasText: 'b' }).click()
    await expect(page.getByTestId('external-reload-btn')).toBeVisible({ timeout: 15_000 })
    await page.getByTestId('external-reload-btn').click()

    await expect(page.locator('.cm-content')).toContainText('EXTERNAL BODY')
    await expect(page.locator('.cm-content')).not.toContainText('MY UNSAVED DRAFT')
    await expect(page.getByTestId('tab-dirty-dot')).toHaveCount(0)
  })
})
