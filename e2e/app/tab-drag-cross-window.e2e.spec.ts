import { test, expect } from '@playwright/test'
import { launchApp, waitForAppReady, closeApp, type AppHandle } from '../helpers/launch'
import { resetAppState } from '../helpers/reset'
import { mkTempDir } from '../helpers/temp'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// ADR-0040: a real cross-window move routes app:tab-accept to the owner window and
// removes the tab from the source only after the ACK. Payload/routing details are
// unit-tested (ipc/tabs.test.ts); this spec proves the real two-window IPC path.
test.describe('tab drag cross-window', () => {
  test.describe.configure({ mode: 'serial' })
  let handle: AppHandle
  let scratch: string

  test.beforeAll(async () => {
    handle = await launchApp()
  })

  test.beforeEach(async () => {
    await resetAppState(handle)
    scratch = mkTempDir('markflow-cross-')
    mkdirSync(scratch, { recursive: true })
    writeFileSync(join(scratch, 'a.md'), '# A\n', 'utf-8')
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

  // e2e-act-exception: native-dialog-response: OS window close handler is not a DOM gesture
  test.afterEach(async () => {
    for (const extra of handle.electronApp.windows().slice(1)) await extra.close()
  })

  test.afterAll(async () => {
    await closeApp(handle)
  })

  test('move-to-window delivers the tab to the target window', async () => {
    // Open a second window rooted at the same scratch folder.
    const opened = handle.electronApp.waitForEvent('window')
    // e2e-arrange-hook: deterministic fixture for the behaviour under test
    await handle.page.evaluate(
      (file) => window.api.app.openInNewWindow(file),
      join(scratch, 'b.md'),
    )
    const second = await opened
    await waitForAppReady(second)

    // e2e-arrange-hook: the target window id drives the handoff; its visible result is asserted below
    const windows = await handle.page.evaluate(() => window.api.tabs.listWindows())
    const targetId = windows[0].id

    const docs = await handle.page.evaluate(() => window.api.documents.list())
    const tabId = await handle.page.evaluate(async (firstDoc) => {
      const w = window as any
      w.__tabs.getState().reset()
      const id = w.__tabs.getState().openTab(firstDoc.id, { title: firstDoc.title })
      w.__tabs.getState().activateTab(id)
      return id
    }, docs[0])
    const movedTitle = await handle.page.getByTestId('tab-bar').getByRole('tab').first().innerText()

    await handle.page.evaluate(
      async ({ tabId, targetWindowId }) => {
        const w = window as any
        const tab = w.__tabs.getState().tabs.find((t: any) => t.id === tabId)
        const doc = await window.api.documents.get(tab.documentId)
        if (!doc) return 'no-session' as const
        const handoff = {
          tabId: tab.id,
          documentId: doc.id,
          filePath: doc.filePath,
          workspaceRoot: (await window.api.documents.getWorkspaceRoot()) ?? '',
          content: null,
          title: doc.title,
          external: false,
          isNewUnsaved: false,
          eol: '\n' as const,
          history: [],
          cursor: -1,
        }
        // e2e-act-exception: cross-window-html5-drag: ADR-0040: Playwright cannot drive native cross-window drags
        const { token } = await window.api.tabs.beginDrag(handoff)
        // e2e-act-exception: cross-window-html5-drag: ADR-0040: Playwright cannot drive native cross-window drags
        return window.api.tabs.moveToWindow(token, targetWindowId)
      },
      { tabId, targetWindowId: targetId },
    )
    // The target window opened its OWN named file (b.md): with ADR-0041 decision 8 a named file
    // opens in an editor, so it already has that tab. The handoff delivers the MOVED document
    // (a.md) as a second, pinned tab — it must arrive and be displayed.
    await expect(second.getByTestId('tab-bar').getByRole('tab')).toHaveCount(2)
    await expect(
      second.getByTestId('tab-bar').getByRole('tab').filter({ hasText: movedTitle }),
    ).toHaveCount(1)
    await expect(second.locator('.cm-content')).toBeVisible()
    // ADR-0040 §3 decision 5: the ACK is what lets the source release its copy. Assert the
    // source side too — a destination that arrived but never ACKed would still pass the checks
    // above, while leaving the user with the same document open in both windows. The strip stays
    // mounted in the empty state, so a visible, tab-less bar distinguishes "the tab was removed"
    // from "the whole strip unmounted".
    const sourceTabBar = handle.page.getByTestId('tab-bar')
    await expect(sourceTabBar).toBeVisible()
    await expect(sourceTabBar.getByRole('tab')).toHaveCount(0)
  })
})
