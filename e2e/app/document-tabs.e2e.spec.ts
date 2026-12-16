import { test, expect } from '@playwright/test'
import {
  launchApp,
  closeApp,
  installConfirmSpy,
  getConfirmCalls,
  releaseConfirm,
  type AppHandle,
} from '../helpers/launch'
import { resetAppState } from '../helpers/reset'
import { mkTempDir } from '../helpers/temp'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
        // e2e-arrange-hook: deterministic fixture; visible tab/doc assertions below prove the setup
        await window.api.documents.setWorkspaceRoot(root)
        await window.api.documents.importMany(files)
        const w = window as any
        // e2e-arrange-hook: arrange-only workspace root; the sidebar is visible proof in other tests
        w.__uiStore.getState().setWorkspaceRoot(root)
        // e2e-arrange-hook: refresh the sidebar after the fixture import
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

  // Both helpers read RENDERED geometry, never the store mirrors that the bug corrupts.
  const readPanes = (page: AppHandle['page']) =>
    page.evaluate(() => {
      const ed = document.querySelector('.cm-scroller') as HTMLElement
      // The preview scroller is the nearest ancestor that actually overflows.
      let el: HTMLElement | null = document.querySelector('article.markdown-preview')
      let pv: HTMLElement | null = null
      for (let i = 0; i < 5 && el; i += 1) {
        if (el.scrollHeight > el.clientHeight + 4) {
          pv = el
          break
        }
        el = el.parentElement
      }
      return {
        editor: Math.round(ed.scrollTop),
        editorMax: Math.round(ed.scrollHeight - ed.clientHeight),
        preview: pv ? Math.round(pv.scrollTop) : -1,
        previewMax: pv ? Math.round(pv.scrollHeight - pv.clientHeight) : -1,
      }
    })
  const projectPreview = (sample: {
    editor: number
    editorMax: number
    previewMax: number
  }): number =>
    Math.round((sample.editor / Math.max(1, sample.editorMax)) * Math.max(1, sample.previewMax))

  // Parking a viewport is an arrange step, not an assertion: sample the RENDERED geometry until
  // both panes stop moving instead of guessing with a fixed sleep. A slow runner can still be
  // mid-scroll after 120/150 ms, which makes the captured baseline flaky; expect.poll on geometry
  // a locator cannot express is the web-first equivalent (ADR-0043).
  const waitForPanesToSettle = async (message: string) => {
    let previous = ''
    let stableSamples = 0
    await expect
      .poll(
        async () => {
          const panes = await readPanes(handle.page)
          const sample = `${panes.editor}:${panes.preview}`
          stableSamples = sample === previous ? stableSamples + 1 : 0
          previous = sample
          return stableSamples
        },
        { message },
      )
      .toBeGreaterThanOrEqual(2)
  }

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

  test('switching tabs keeps the caret where it was left', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).dblclick()
    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${b.id}"]`).click()
    const tabBar = handle.page.getByTestId('tab-bar')
    await expect(tabBar.getByRole('tab')).toHaveCount(2)
    const switchTab = async (key: 'ArrowLeft' | 'ArrowRight') => {
      await tabBar.locator('[role="tab"][aria-selected="true"]').focus()
      await handle.page.keyboard.press(key)
    }

    // Park the caret at the end of A through real UI gestures, then leave the tab.
    await switchTab('ArrowLeft')
    await expect(tabBar.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true')
    const editor = handle.page.locator('.cm-content').first()
    await expect(editor).toBeVisible()
    await editor.click()
    await handle.page.keyboard.press('Control+End')

    await switchTab('ArrowRight')
    await expect(tabBar.getByRole('tab').last()).toHaveAttribute('aria-selected', 'true')
    await expect(handle.page.locator('.cm-content .cm-line').first()).toContainText('# B')

    await switchTab('ArrowLeft')
    await expect(tabBar.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true')
    await expect(handle.page.locator('.cm-content .cm-line').first()).toContainText('# A')

    // CodeMirror renders the caret's line with the active-line highlight. After the round trip
    // it must still be the last line — not the first line the editor defaults to on load.
    await expect(handle.page.locator('.cm-content .cm-line').last()).toHaveClass(/cm-activeLine/)
    // Reactivation restores the tab's own editability (ADR-0040), so enable edit mode AFTER the
    // round trip. At the pinned standard viewport the toggle lives in the editor bar's overflow.
    if ((await editor.getAttribute('contenteditable')) !== 'true') {
      await handle.page.getByTestId('editor-overflow-btn').click()
      await handle.page.getByTestId('editor-readonly-btn').click()
    }
    await expect(editor).toHaveAttribute('contenteditable', 'true')
    // Programmatic focus is dropped by Electron's foreground lock, so use a real pointer gesture
    // on the remembered line before typing.
    const lastLine = handle.page.locator('.cm-content .cm-line').last()
    await lastLine.click({ position: { x: 1, y: 1 } })
    await handle.page.keyboard.type('z')
    await expect(lastLine).toHaveText('z')
  })

  test('a tab in edit mode stays editable across a tab round trip', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    const docItem = (doc: ListedDoc) =>
      handle.page.locator(`[data-testid="doc-item"][data-doc-id="${doc.id}"]`)
    await docItem(a).dblclick()
    await docItem(b).click()
    const tabBar = handle.page.getByTestId('tab-bar')
    const tabs = tabBar.getByRole('tab')
    await expect(tabs).toHaveCount(2)
    const editor = handle.page.locator('.cm-content').first()
    const switchTab = async (key: 'ArrowLeft' | 'ArrowRight') => {
      await tabBar.locator('[role="tab"][aria-selected="true"]').focus()
      await handle.page.keyboard.press(key)
    }

    // Opening B leaves B active; go back to A before entering edit mode on it.
    await switchTab('ArrowLeft')
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')
    await expect(handle.page.locator('.cm-content .cm-line').first()).toContainText('# A')

    // Enter edit mode on A through the real toolbar path (the toggle is in the overflow at the
    // standard viewport). Prove the gesture worked before leaving the tab.
    await expect(editor).toHaveAttribute('contenteditable', 'false')
    await handle.page.getByTestId('editor-overflow-btn').click()
    await handle.page.getByTestId('editor-readonly-btn').click()
    await expect(editor).toHaveAttribute('contenteditable', 'true')
    await handle.page.keyboard.press('Escape')

    // A never-edited tab keeps the read-only default of its own document.
    await switchTab('ArrowRight')
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
    await expect(handle.page.locator('.cm-content .cm-line').first()).toContainText('# B')
    await expect(editor).toHaveAttribute('contenteditable', 'false')

    // Returning to A restores A's own edit mode instead of silently resetting it to read-only.
    await switchTab('ArrowLeft')
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')
    await expect(handle.page.locator('.cm-content .cm-line').first()).toContainText('# A')
    await expect(editor).toHaveAttribute('contenteditable', 'true')
  })

  test('clicking tabs keeps the caret and viewport in a long document', async () => {
    const longPath = join(scratch, 'long.md')
    const body = ['# LONG', ...Array.from({ length: 200 }, (_, i) => `body line ${i + 1}`)]
    writeFileSync(longPath, `${body.join('\n')}\n`, 'utf-8')
    await handle.page.evaluate(async (path) => {
      // e2e-arrange-hook: deterministic long fixture; the visible document is asserted below
      await window.api.documents.importMany([path])
      // e2e-arrange-hook: refresh the sidebar after the fixture import
      ;(window as any).__queryClient.invalidateQueries({ queryKey: ['documents'] })
    }, longPath)

    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const long = findFixtureDoc(docs, 'long.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!long || !b) throw new Error('fixture documents are missing')
    const docItem = (id: string) =>
      handle.page.locator(`[data-testid="doc-item"][data-doc-id="${id}"]`)
    await docItem(long.id).dblclick()
    await docItem(b.id).click()

    const tabs = handle.page.getByTestId('tab-bar').getByRole('tab')
    await expect(tabs).toHaveCount(2)
    const tabLabel = (n: number) => tabs.nth(n).locator('span').first()
    await tabLabel(0).click()
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')

    const editor = handle.page.locator('.cm-content').first()
    await editor.click()
    if ((await editor.getAttribute('contenteditable')) !== 'true') {
      await handle.page.getByTestId('editor-overflow-btn').click()
      await handle.page.getByTestId('editor-readonly-btn').click()
    }
    await editor.click()
    await handle.page.keyboard.press('Control+End')
    await expect(handle.page.getByText('body line 200', { exact: true }).first()).toBeInViewport()

    // Move the caret away from both ends with real key presses: a caret-only restore would
    // scroll it into view at a DIFFERENT offset, which the assertions below must catch.
    for (let i = 0; i < 35; i += 1) await handle.page.keyboard.press('ArrowUp')
    // CodeMirror paints the active-line decoration on a deferred measure pass: an immediate
    // textContent() can still read the empty trailing line left by Control+End under load.
    // Use a web-first assertion so the caret line is observed after that pass, then capture the
    // text for the restore comparison below.
    const caretLine = handle.page.locator('.cm-activeLine').first()
    await expect(caretLine).toHaveText(/^body line /)
    const caretText = (await caretLine.textContent())?.trim()
    // A rendered line's DOM index is NOT a viewport proxy: CodeMirror re-creates virtualized lines
    // on activation, so nth(10) changes text even when scrollTop is identical (measured 165 -> 154
    // with a byte-identical offset). Read the offset from rendered geometry, never the store.
    const scrollTop = () =>
      handle.page.evaluate(() => (document.querySelector('.cm-scroller') as HTMLElement).scrollTop)
    let previousTop = -1
    let stableSamples = 0
    await expect
      .poll(async () => {
        const current = await scrollTop()
        stableSamples = current === previousTop ? stableSamples + 1 : 0
        previousTop = current
        return stableSamples
      })
      .toBeGreaterThanOrEqual(2)
    const topBefore = previousTop
    expect(topBefore).toBeGreaterThan(1000)

    await tabLabel(1).click()
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
    await tabLabel(0).click()
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')
    await expect(handle.page.locator('.cm-activeLine').first()).toHaveText(caretText!)
    // The viewport is restored over several animation frames, so the end state is polled and
    // compared as an integer offset (a raw float delta is not a business-meaningful value).
    await expect.poll(async () => Math.round(await scrollTop())).toBe(Math.round(topBefore))
  })

  test('readonly split tabs restore the caret and BOTH panes across repeated clicks', async () => {
    // The user's exact scenario: split + read-only, two long documents, caret and viewport parked
    // at DIFFERENT offsets, then repeated mouse clicks on the tab strip (ADR-0042 per-tab view
    // state). BOTH panes are asserted: a switch that restores the editor while the preview stays
    // at the top still reads as "the viewport jumped back to the beginning", and a content clamp
    // on one pane used to be propagated to the other as if it were a user scroll.
    for (const [fileName, letter] of [
      ['long-a', 'A'],
      ['long-b', 'B'],
    ] as const) {
      const lines = [
        `# ${letter}`,
        ...Array.from({ length: 200 }, (_, i) => `${letter} line ${i + 1}`),
      ]
      writeFileSync(join(scratch, `${fileName}.md`), `${lines.join('\n')}\n`, 'utf-8')
    }
    await handle.page.evaluate(
      async (files) => {
        // e2e-arrange-hook: deterministic fixtures; tab titles and caret/viewport are asserted below
        await window.api.documents.importMany(files)
        // e2e-arrange-hook: refresh the sidebar after the fixture import
        ;(window as any).__queryClient.invalidateQueries({ queryKey: ['documents'] })
      },
      [join(scratch, 'long-a.md'), join(scratch, 'long-b.md')],
    )

    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'long-a.md')
    const b = findFixtureDoc(docs, 'long-b.md')
    if (!a || !b) throw new Error('fixture documents are missing')
    const docItem = (id: string) =>
      handle.page.locator(`[data-testid="doc-item"][data-doc-id="${id}"]`)
    await expect(docItem(a.id)).toBeVisible()
    await expect(docItem(b.id)).toBeVisible()
    await docItem(a.id).dblclick()
    await docItem(b.id).dblclick()
    const tabs = handle.page.getByTestId('tab-bar').getByRole('tab')
    await expect(tabs).toHaveCount(2)
    await handle.page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByRole('radio')
      .nth(1)
      .click()
    const editor = handle.page.locator('.cm-content').first()
    await expect(editor).toHaveAttribute('contenteditable', 'false')

    const activeLine = handle.page.locator('.cm-activeLine').first()
    // The two panes are linked by a ratio projection, so the user-visible contract after a switch
    // is "the editor is back at ITS offset AND the preview shows the same region", not "the preview
    // is at some specific pixel value": clicking a line also reveals the caret, which legitimately
    // moves the editor and therefore the projection.
    //
    // Mutation record for this test (both mutations temporarily applied to the implementation,
    // observed red, then restored): removing the preview's `markContentChanged` → "preview top A:
    // expected > 100, received 0"; removing the write-then-verify loop → editor A 2475 vs 2546.
    const expected: Record<string, { editor: number; caret: string }> = {}
    for (const [index, label, wheelDelta] of [
      [0, 'A', 2400],
      [1, 'B', 3600],
    ] as const) {
      await tabs.nth(index).locator('span').first().click()
      await expect(activeLine).toHaveText(new RegExp(`^(# )?${label}`))
      // The preview parses asynchronously: parking before its content lands would find no
      // scrollable pane and make the wheel gesture a no-op.
      await expect(handle.page.locator('article.markdown-preview')).toContainText(`${label} line 1`)
      // Park the caret FIRST (a body line near the top), then wheel the viewport deep: that is the
      // user's state — the caret stays where it was while the viewport moves — and it makes the
      // caret's own scrollIntoView fight the viewport restore, which is exactly the race that used
      // to end with the viewport back at the top.
      await handle.page
        .locator('.cm-content .cm-line')
        .filter({ hasText: `${label} line ` })
        .nth(20)
        .click()
      const caret = ((await activeLine.textContent()) ?? '').trim()
      // Guard against a vacuous baseline: the caret must be in the BODY, not on the heading line.
      expect(caret, `parked caret ${label}`).toMatch(new RegExp(`^${label} line `))
      // Different offsets per tab: two tabs parked at the SAME offset cannot tell a restore apart
      // from a reset, and the clamp that used to zero the editor only shows when the outgoing tab
      // was scrolled. Real wheel gestures drive the scroll pipeline exactly like a user's.
      const box = await handle.page.locator('.cm-scroller').first().boundingBox()
      if (!box) throw new Error('the editor pane is not visible')
      await handle.page.mouse.move(box.x + 60, box.y + 60)
      await handle.page.mouse.wheel(0, wheelDelta)
      await waitForPanesToSettle(`parked panes ${label}`)
      const parked = await readPanes(handle.page)
      expect(parked.editor, `parked editor ${label}`).toBeGreaterThan(500)
      // Parked deep enough that "restored" and "back to the top" are unmistakably different.
      expect(projectPreview(parked), `parked preview ${label}`).toBeGreaterThan(150)
      expected[label] = { editor: parked.editor, caret }
    }

    for (let round = 0; round < 3; round += 1) {
      for (const [index, label] of [
        [0, 'A'],
        [1, 'B'],
      ] as const) {
        await tabs.nth(index).locator('span').first().click()
        await expect(activeLine).toHaveText(new RegExp(`^(# )?${label}`))
        await expect(activeLine).toHaveText(expected[label].caret)
        // Both panes are restored over several animation frames (per-tab editor offset, then the
        // preview projection), so the settled end state is polled instead of sampled once.
        await expect
          .poll(async () => Math.round((await readPanes(handle.page)).editor), {
            message: `editor ${label} round ${round}`,
          })
          .toBe(expected[label].editor)
        await expect
          .poll(
            async () => {
              const sample = await readPanes(handle.page)
              return Math.abs(sample.preview - projectPreview(sample))
            },
            { message: `preview ${label} round ${round}` },
          )
          .toBeLessThanOrEqual(24)
        // "Not back at the beginning" is the user-visible claim: the projection alone would also
        // hold for a preview parked at 0 above a document whose own top is 0.
        await expect
          .poll(async () => (await readPanes(handle.page)).preview, {
            message: `preview top ${label}`,
          })
          .toBeGreaterThan(100)
        // Stability: content that lands after the switch (the preview parses asynchronously) must
        // not drag either pane back to the top once the offsets are correct.
        const stable = await handle.page.evaluate(async () => {
          const ed = document.querySelector('.cm-scroller') as HTMLElement
          let el: HTMLElement | null = document.querySelector('article.markdown-preview')
          let pv: HTMLElement | null = null
          for (let i = 0; i < 5 && el; i += 1) {
            if (el.scrollHeight > el.clientHeight + 4) {
              pv = el
              break
            }
            el = el.parentElement
          }
          const out: Array<{ editor: number; preview: number }> = []
          for (let i = 0; i < 24; i += 1) {
            out.push({
              editor: Math.round(ed.scrollTop),
              preview: pv ? Math.round(pv.scrollTop) : -1,
            })
            await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
          }
          return out
        })
        expect(
          new Set(stable.map((sample) => sample.editor)),
          `editor drift ${label} round ${round}`,
        ).toEqual(new Set([expected[label].editor]))
        // The preview may move by a pixel while its layout settles; it must not jump to the top.
        for (const sample of stable) {
          expect(sample.preview, `preview drift ${label} round ${round}`).toBeGreaterThan(100)
        }
      }
    }
  })

  // Self-contained copies of the two documents the user actually reproduced with (the copies are
  // committed under e2e/fixtures/tab-viewport so the spec never reads the live docs at runtime).
  // The synthetic 200-line fixture above gives clean offsets; THIS case covers real headings,
  // code fences and wrapped prose, whose preview layout lands at different times.
  // Mutation record: removing the preview's `markContentChanged` made "real-doc preview top A"
  // fail with 0 (expected > 100); the implementation was restored exactly afterwards.
  test('real CONTEXT.md / CONTRIBUTING.md copies restore the caret and BOTH panes', async () => {
    const fixtureDir = fileURLToPath(new URL('../fixtures/tab-viewport/', import.meta.url))
    const names = ['context-doc.md', 'contributing-doc.md'] as const
    for (const name of names) {
      writeFileSync(join(scratch, name), readFileSync(join(fixtureDir, name)))
    }
    await handle.page.evaluate(
      async (files) => {
        // e2e-arrange-hook: deterministic fixture copies; tab titles and caret are asserted below
        await window.api.documents.importMany(files)
        // e2e-arrange-hook: refresh the sidebar after the fixture import
        ;(window as any).__queryClient.invalidateQueries({ queryKey: ['documents'] })
      },
      names.map((name) => join(scratch, name)),
    )

    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'context-doc.md')
    const b = findFixtureDoc(docs, 'contributing-doc.md')
    if (!a || !b) throw new Error('real-document fixture copies are missing')
    const docItem = (id: string) =>
      handle.page.locator(`[data-testid="doc-item"][data-doc-id="${id}"]`)
    await expect(docItem(a.id)).toBeVisible()
    await expect(docItem(b.id)).toBeVisible()
    await docItem(a.id).dblclick()
    await docItem(b.id).dblclick()
    const tabs = handle.page.getByTestId('tab-bar').getByRole('tab')
    await expect(tabs).toHaveCount(2)
    await handle.page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByRole('radio')
      .nth(1)
      .click()
    const activeLine = handle.page.locator('.cm-activeLine').first()
    const expected: Record<string, { editor: number; caret: string }> = {}
    for (const [index, label, caretLine, wheel] of [
      [0, 'A', 6, 2400],
      [1, 'B', 10, 3600],
    ] as const) {
      await tabs.nth(index).locator('span').first().click()
      await expect(handle.page.locator('article.markdown-preview')).toContainText('MarkFlow')
      // Click a BODY line in the visible top of the real document, then wheel the viewport deep —
      // the user's exact arrangement (Q2: editor wheel + caret click).
      await handle.page.locator('.cm-content .cm-line').nth(caretLine).click()
      const caret = ((await activeLine.textContent()) ?? '').trim()
      expect(caret, `parked caret ${label}`).not.toMatch(/^#/)
      expect(caret.length, `parked caret ${label}`).toBeGreaterThan(3)
      const box = await handle.page.locator('.cm-scroller').first().boundingBox()
      if (!box) throw new Error('the editor pane is not visible')
      await handle.page.mouse.move(box.x + 60, box.y + 60)
      await handle.page.mouse.wheel(0, wheel)
      await waitForPanesToSettle(`real-doc parked panes ${label}`)
      const parked = await readPanes(handle.page)
      expect(parked.editor, `parked editor ${label}`).toBeGreaterThan(500)
      expect(projectPreview(parked), `parked preview ${label}`).toBeGreaterThan(150)
      expected[label] = { editor: parked.editor, caret }
    }

    for (let round = 0; round < 2; round += 1) {
      for (const [index, label] of [
        [0, 'A'],
        [1, 'B'],
      ] as const) {
        await tabs.nth(index).locator('span').first().click()
        await expect(activeLine).toHaveText(expected[label].caret)
        await expect
          .poll(async () => (await readPanes(handle.page)).editor, {
            message: `real-doc editor ${label} round ${round}`,
          })
          .toBe(expected[label].editor)
        await expect
          .poll(
            async () => {
              const sample = await readPanes(handle.page)
              return Math.abs(sample.preview - projectPreview(sample))
            },
            { message: `real-doc preview ${label} round ${round}` },
          )
          .toBeLessThanOrEqual(24)
        await expect
          .poll(async () => (await readPanes(handle.page)).preview, {
            message: `real-doc preview top ${label}`,
          })
          .toBeGreaterThan(100)
      }
    }
  })

  test('F16: opening a workspace imports files into the sidebar but creates no tab', async () => {
    // e2e-act-exception: os-file-open-event: the OS file-open event has no DOM path
    await handle.electronApp.evaluate((electron: any, folder: string) => {
      electron.BrowserWindow.getAllWindows()[0]?.webContents.send('app:open-paths', [folder])
    }, scratch)
    const tabBar = handle.page.getByTestId('tab-bar')
    // The files are still imported so the user can pick one; only an explicit file selection
    // (or an explicit single-file input) creates a tab (ADR-0041 decision 8). Wait for the
    // sidebar row before asserting the tab count: an immediate zero would be vacuously true.
    await expect(handle.page.getByTestId('doc-item').first()).toBeVisible()
    await expect(tabBar.getByRole('tab')).toHaveCount(0)
  })

  test('F16: opening ONE Markdown file opens that file in the editor', async () => {
    // The regression this guards: keying the tab rule on the resolved root made a single-file open
    // (menu Open File, OS association, drop, cross-root Save As) import the file into the sidebar
    // and open NOTHING — the editor came up empty (ADR-0041 decision 8).
    // e2e-act-exception: os-file-open-event: the OS file-open event has no DOM path
    await handle.electronApp.evaluate(
      (electron: any, file: string) => {
        electron.BrowserWindow.getAllWindows()[0]?.webContents.send('app:open-paths', [file])
      },
      join(scratch, 'b.md'),
    )
    const tabBar = handle.page.getByTestId('tab-bar')
    await expect(tabBar.getByRole('tab')).toHaveCount(1)
    await expect(tabBar.getByRole('tab').first()).toContainText('b')
    // The named document is the one on screen, not merely a tab label.
    await expect(handle.page.locator('.cm-content')).toContainText('B')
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

  test('single-click sidebar files replace the unpinned tab', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).click()
    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(1)
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-unpinned="true"]')).toHaveCount(
      1,
    )

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${b.id}"]`).click()
    await expect(handle.page.getByTestId('tab-bar').getByRole('tab').first()).toContainText(b.title)
    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(1)
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-unpinned="true"]')).toHaveCount(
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
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-unpinned="true"]')).toHaveCount(
      1,
    )
  })

  test('a rendered Markdown link from a pinned tab opens a new unpinned tab', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).dblclick()
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-unpinned="true"]')).toHaveCount(
      0,
    )
    await expect(handle.page.locator('article.markdown-preview a[href="b.md"]')).toHaveCount(1)

    await handle.page.locator('article.markdown-preview a[href="b.md"]').click()

    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(2)
    await expect(handle.page.getByTestId('tab-bar').getByRole('tab').nth(1)).toContainText(b.title)
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-unpinned="true"]')).toHaveCount(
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
    // Put the caret on the blank second line so a reset to offset 0 is observable: the link
    // navigation must capture it into the source entry so Back can restore it (ADR-0042 §2).
    // The position mapping itself is locked by navigationHistory.test.ts.
    await handle.page.locator('.cm-content').first().click()
    await handle.page.keyboard.press('ArrowDown')
    const caret = handle.page.locator('.cm-activeLine').first()
    await expect(caret).toHaveText('')

    await handle.page.locator('article.markdown-preview a[href="b.md"]').click()
    await expect(tabBar.getByRole('tab').first()).toContainText(b.title)

    await handle.page.getByTestId('nav-back-btn').click()
    await expect(tabBar.getByRole('tab').first()).toContainText(a.title)
    await expect(tabBar.getByRole('tab')).toHaveCount(1)
    await expect(caret).toHaveText('')
  })

  test('ADR-0042: closing the active tab keeps its right neighbour active', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    // Pin a, open b as an unpinned tab, then close b: the neighbour (a) must become active.
    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).dblclick()
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-unpinned="true"]')).toHaveCount(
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

  test('double-click pins a tab; a later unpinned tab never replaces it', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${b.id}"]`).dblclick()
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-unpinned="true"]')).toHaveCount(
      0,
    )
    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).click()

    const tabBar = handle.page.getByTestId('tab-bar')
    await expect(tabBar.getByRole('tab')).toHaveCount(2)
    await expect(tabBar.locator('[data-unpinned="true"]')).toHaveCount(1)
    await expect(tabBar.getByRole('tab').nth(0)).toContainText(b.title)
    await expect(tabBar.getByRole('tab').nth(1)).toContainText(a.title)
  })

  test('editing an unpinned tab pins it before another unpinned tab opens', async () => {
    const docs: ListedDoc[] = await handle.page.evaluate(() => window.api.documents.list())
    const a = findFixtureDoc(docs, 'a.md')
    const b = findFixtureDoc(docs, 'b.md')
    if (!a || !b) throw new Error('fixture documents are missing')

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${a.id}"]`).click()
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-unpinned="true"]')).toHaveCount(
      1,
    )
    // e2e-arrange-hook: the behaviour under test is tab pinning, not the edit gesture
    await handle.page.evaluate((docId: string) => {
      ;(window as any).__uiStore.getState().reportUnsavedBuffer(docId, '# edited', 'a.md')
    }, a.id)

    await handle.page.locator(`[data-testid="doc-item"][data-doc-id="${b.id}"]`).click()
    await expect(handle.page.locator('[data-testid="tab-bar"] [role="tab"]')).toHaveCount(2)
    await expect(handle.page.locator('[data-testid="tab-bar"] [data-unpinned="true"]')).toHaveCount(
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
    // The recorded prompt is the synchronization point (a fixed sleep is a guess on a slow host).
    await expect.poll(async () => (await getConfirmCalls(handle)).length).toBe(1)
    // Cancel (response 0) vetoes the whole close.
    expect(handle.electronApp.windows().length).toBe(windowsBefore)
    const calls = await getConfirmCalls(handle)
    expect(calls).toHaveLength(1)
    expect(calls[0].message).toContain('unsaved changes')
  })

  test('repeated close requests merge into one prompt and one veto', async () => {
    // e2e-act-exception: native-dialog-response: OS dialog buttons cannot be driven by Playwright
    await installConfirmSpy(handle, { defaultResponse: 0, responses: [0], deferFirst: true })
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
    // Fire both close adapters while the aggregate prompt is held open (N9). This is the
    // user-visible counterpart of the `closeWorkspaceSession` unit test: a merged request must
    // share the first prompt instead of asking again after Cancel.
    const menuClick = handle.page.getByTestId('close-workspace-btn').click()
    await handle.electronApp.evaluate((electron: any) => {
      const win = electron.BrowserWindow.getAllWindows()[0]
      // e2e-act-exception: native-dialog-response: window close/X has no DOM equivalent
      win?.close()
    }, undefined)
    await menuClick
    await expect.poll(async () => (await getConfirmCalls(handle)).length).toBe(1)
    await releaseConfirm(handle, 0)
    // Wait until the confirm record STOPS growing instead of sleeping a fixed amount: a merged
    // request must not open a second prompt after the veto. Two consecutive equal readings mean
    // the app had time to record a late prompt and did not.
    let previous = -1
    await expect
      .poll(
        async () => {
          const count = (await getConfirmCalls(handle)).length
          const stable = count === previous ? count : -1
          previous = count
          return stable
        },
        { timeout: 5000 },
      )
      .toBe(1)
    expect(handle.electronApp.windows().length).toBe(windowsBefore)
    const calls = await getConfirmCalls(handle)
    expect(calls).toHaveLength(1)
    expect(calls[0].message).toContain('unsaved changes')
  })
})
