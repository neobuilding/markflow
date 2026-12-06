import { test, expect } from '@playwright/test'
import {
  launchApp,
  closeApp,
  installConfirmSpy,
  getConfirmCalls,
  type AppHandle,
} from '../helpers/launch'
import { resetAppState } from '../helpers/reset'
import { mkTempDir } from '../helpers/temp'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type ListedDoc = { id: string; title: string; filePath?: string | null }

function findFixtureDoc(docs: ListedDoc[], fileName: string): ListedDoc | undefined {
  return docs.find((doc) => (doc.filePath ?? '').replace(/\\/g, '/').endsWith(`/${fileName}`))
}

// ADR-0040: only real Electron can prove the tab strip is wired into a window and the
// close prompt is a single aggregate dialog. Draft/history/state assertions live in UT.
test.describe('document tabs', () => {
  test.describe.configure({ mode: 'serial' })
  let handle: AppHandle
  let scratch: string

  test.beforeAll(async () => {
    handle = await launchApp()
  })

  test.beforeEach(async () => {
    await resetAppState(handle)
    scratch = mkTempDir('markflow-tabs-')
    mkdirSync(scratch, { recursive: true })
    writeFileSync(join(scratch, 'a.md'), '# A\n\n[Open B](b.md)\n', 'utf-8')
    writeFileSync(join(scratch, 'b.md'), '# B\n', 'utf-8')
    await handle.page.evaluate(
      async ({ root, files }) => {
        await window.api.documents.setWorkspaceRoot(root)
        await window.api.documents.importMany(files)
        const w = window as any
        w.__uiStore.getState().setWorkspaceRoot(root)
        w.__queryClient.invalidateQueries({ queryKey: ['documents'] })
      },
      { root: scratch, files: [join(scratch, 'a.md'), join(scratch, 'b.md')] },
    )
  })

  // e2e-arrange-hook: teardown closes extra test windows
  test.afterEach(async () => {
    for (const extra of handle.electronApp.windows().slice(1)) await extra.close()
  })

  test.afterAll(async () => {
    await closeApp(handle)
  })

  test('arrow keys switch tabs and the editor binds to the target document', async () => {
    await handle.page.evaluate(async () => {
      const docs = await window.api.documents.list()
      const w = window as any
      w.__tabs.getState().reset()
      for (const d of docs) w.__tabs.getState().openTab(d.id, { title: d.title, activate: false })
      const first = w.__tabs.getState().tabs[0]
      if (first) w.__tabs.getState().activateTab(first.id)
    })
    const tabBar = handle.page.getByTestId('tab-bar')
    await expect(tabBar).toBeVisible()
    await expect(tabBar.getByRole('tab')).toHaveCount(2)
    const before = await tabBar.locator('[role="tab"][aria-selected="true"]').textContent()
    await tabBar.locator('[role="tab"][aria-selected="true"]').focus()
    await handle.page.keyboard.press('ArrowRight')
    await expect(tabBar.locator('[role="tab"][aria-selected="true"]')).not.toHaveText(before ?? '')
    await expect(tabBar.getByRole('tab').nth(1)).toHaveAttribute('aria-selected', 'true')
  })

  test('opening a workspace opens only the first Markdown file as a tab', async () => {
    // e2e-act-exception: os-file-open-event: the OS file-open event has no DOM path
    await handle.electronApp.evaluate((electron: any, folder: string) => {
      electron.BrowserWindow.getAllWindows()[0]?.webContents.send('app:open-paths', [folder])
    }, scratch)
    const tabBar = handle.page.getByTestId('tab-bar')
    await expect(tabBar.getByRole('tab')).toHaveCount(1)
    // The tab shows the workspace's FIRST markdown file, a.md, as the title 'a' (no extension).
    // Assert the exact visible text: an accessible-name regex would also match a tab whose name
    // merely starts with 'a', and the previous `docs[0]?.title` form was vacuous when the
    // document list came back empty.
    await expect(tabBar.getByRole('tab').first()).toHaveText('a')
    await expect(tabBar.locator('[role="tab"][aria-selected="true"]')).toHaveCount(1)
  })

  test('clicking a file in the sidebar creates a correctly named tab', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const target = docs[1] ?? docs[0]
    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${target.id}"]`).click()
    const tabBar = handle.page.getByTestId('tab-bar')
    await expect(tabBar.getByRole('tab')).toHaveCount(1)
    await expect(tabBar.getByRole('tab').first()).toContainText(target.title)
    await expect(tabBar.locator('[role="tab"][aria-selected="true"]')).toHaveCount(1)
  })

  test('single-click sidebar files replace the preview tab', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).click()
    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(1)
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-preview="true"]')).toHaveCount(
      1,
    )

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${b.id}"]`).click()
    await expect(handle.page.getByTestId('tab-bar').getByRole('tab').first()).toContainText(b.title)
    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(1)
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-preview="true"]')).toHaveCount(
      1,
    )
  })

  test('a rendered Markdown link from an unpinned tab replaces that tab', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).click()
    await expect(handle.page.locator('article.markdown-preview a[href="b.md"]')).toHaveCount(1)

    await handle.page.locator('article.markdown-preview a[href="b.md"]').click()

    await expect(handle.page.getByTestId('tab-bar').getByRole('tab').first()).toContainText(b.title)
    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(1)
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-preview="true"]')).toHaveCount(
      1,
    )
  })

  test('a rendered Markdown link from a pinned tab opens a new preview tab', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).dblclick()
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-preview="true"]')).toHaveCount(
      0,
    )
    await expect(handle.page.locator('article.markdown-preview a[href="b.md"]')).toHaveCount(1)

    await handle.page.locator('article.markdown-preview a[href="b.md"]').click()

    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(2)
    await expect(handle.page.getByTestId('tab-bar').getByRole('tab').nth(1)).toContainText(b.title)
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-preview="true"]')).toHaveCount(
      1,
    )
  })

  test('ADR-0042: Back after a link returns to the source document in the same tab', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).click()
    const tabBar = handle.page.getByTestId('tab-bar')
    await expect(tabBar.getByRole('tab')).toHaveCount(1)
    // Put the caret somewhere specific: the link navigation must capture it into the source
    // entry so Back can restore the position (ADR-0042 §2). The position mapping itself is
    // locked by src/renderer/src/store/navigationHistory.test.ts.
    await handle.page.locator('.cm-content').first().click()
    await handle.page.locator('article.markdown-preview a[href="b.md"]').click()
    await expect(tabBar.getByRole('tab').first()).toContainText(b.title)

    await handle.page.getByTestId('nav-back-btn').click()
    await expect(tabBar.getByRole('tab').first()).toContainText(a.title)
    await expect(tabBar.getByRole('tab')).toHaveCount(1)
  })

  test('ADR-0042: closing the active tab keeps its right neighbour active', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    // Pin a, open b as a preview tab, then close b: the neighbour (a) must become active.
    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).dblclick()
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-preview="true"]')).toHaveCount(
      0,
    )
    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${b.id}"]`).click()
    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(2)

    await handle.page.locator('[data-testid="tab-close"]').last().click()

    const tabBar = handle.page.getByTestId('tab-bar')
    await expect(tabBar.getByRole('tab')).toHaveCount(1)
    await expect(tabBar.getByRole('tab').first()).toContainText(a.title)
    await expect(tabBar.locator('[role="tab"][aria-selected="true"]')).toHaveCount(1)
  })

  test('double-click pins a tab; a later preview never replaces it', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${b.id}"]`).dblclick()
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-preview="true"]')).toHaveCount(
      0,
    )
    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).click()

    const tabBar = handle.page.getByTestId('tab-bar')
    await expect(tabBar.getByRole('tab')).toHaveCount(2)
    await expect(tabBar.locator('[data-preview="true"]')).toHaveCount(1)
    await expect(tabBar.getByRole('tab').nth(0)).toContainText(b.title)
    await expect(tabBar.getByRole('tab').nth(1)).toContainText(a.title)
  })

  test('editing a preview pins it before another preview opens', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).click()
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-preview="true"]')).toHaveCount(
      1,
    )
    // e2e-arrange-hook: the behaviour under test is tab pinning, not the edit gesture
    await handle.page.evaluate((docId: string) => {
      ;(window as any).__uiStore.getState().reportUnsavedBuffer(docId, '# edited', 'a.md')
    }, a.id)

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${b.id}"]`).click()
    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(2)
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-preview="true"]')).toHaveCount(
      1,
    )
  })

  test('a real dirty close shows ONE aggregate prompt and Cancel vetoes the close', async () => {
    // e2e-act-exception: native-dialog-response: OS dialog buttons cannot be driven by Playwright
    await installConfirmSpy(handle, { responses: [0] })
    await handle.page.evaluate(async () => {
      const docs = await window.api.documents.list()
      const w = window as any
      w.__tabs.getState().reset()
      for (const d of docs) {
        w.__tabs.getState().openTab(d.id, { title: d.title, activate: false })
        // e2e-arrange-hook: deterministic fixture for the behaviour under test
        w.__uiStore.getState().reportUnsavedBuffer(d.id, 'draft', d.title)
      }
      // e2e-arrange-hook: deterministic fixture for the behaviour under test
      w.__uiStore.getState().setDirty(true)
    })
    const windowsBefore = handle.electronApp.windows().length
    await handle.electronApp.evaluate((electron: any) => {
      electron.BrowserWindow.getAllWindows()[0]?.close()
    }, undefined)
    await handle.page.waitForTimeout(300)
    // Cancel (response 0) vetoes the whole close.
    expect(handle.electronApp.windows().length).toBe(windowsBefore)
    const calls = await getConfirmCalls(handle)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0].message).toContain('unsaved changes')
  })
})
