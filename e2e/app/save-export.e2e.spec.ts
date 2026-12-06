import { expect, test, type Page } from '@playwright/test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AppHandle, closeApp, launchApp, waitForAppReady } from '../helpers/launch'
import { mkTempDir } from '../helpers/temp'

// Long enough for franc's statistical detector to be confident.
const ZH =
  '我们生活在一个充满变化的时代。技术的进步正在深刻地影响着每一个人的日常生活。学习新知识、适应新环境，已经成为现代人不可或缺的能力。'

// One app launch for the whole file: these scenarios are independent of each other (each export
// opens its own document and derives its own target path), so they share the app instance and
// keep their assertions in labelled steps. Nothing here is asserted twice.
test.describe('save and export', () => {
  let handle: AppHandle
  let scratch: string
  test.beforeAll(async () => {
    handle = await launchApp()
    scratch = mkTempDir('markflow-e2e-')
  })
  test.afterAll(async () => {
    await closeApp(handle)
  })

  async function createViaButton(page: Page) {
    await page.getByTestId('new-document-btn').click()
    await expect(page.locator('.cm-content')).toBeVisible()
  }

  // Find the most recently created document id via the main process.
  //
  // The bridge read is an ARRANGE step: it only locates the document the Save-As action works
  // on. The assertion is about the file that lands on disk, not about the id, so the read must
  // not become part of the asserted value (ADR-0043).
  async function latestDocId(page: Page): Promise<string> {
    // e2e-arrange-hook: deterministic fixture for the behaviour under test
    return page.evaluate(() => {
      const w = window as any
      return w.api.documents.list().then((list: any[]) => list[list.length - 1]?.id ?? '')
    })
  }

  // Open a real .md file (so the export dialog can derive a target path from
  // doc.filePath) and activate it through the REAL UI store.
  async function openDiskDoc(page: Page, content: string, name: string): Promise<string> {
    const file = join(scratch, `${name}.md`)
    writeFileSync(file, content, 'utf-8')
    // e2e-arrange-hook: deterministic fixture for the behaviour under test
    const id = await page.evaluate(
      (f) => window.api.documents.import(f).then((d: any) => d.id),
      file,
    )
    await page.evaluate((docId) => {
      const w = window as any
      // e2e-arrange-hook: deterministic fixture for the behaviour under test
      w.__uiStore.getState().setActiveDocumentId(docId)
      // e2e-arrange-hook: deterministic fixture for the behaviour under test
      w.__queryClient.invalidateQueries({ queryKey: ['documents'] })
    }, id)
    await expect(page.locator('.cm-content')).toBeVisible()
    return file
  }

  // Drive the REAL Export-as-HTML dialog (toolbar button -> dialog -> Export) and
  // return the path it wrote. `franc` is lazy-loaded inside this path, so this is
  // the only place the <html lang> resolution is exercised end to end.
  async function exportViaDialog(page: Page, mdPath: string): Promise<string> {
    // The preview must have parsed first: export reuses its sanitized HTML and the
    // raw markdown (for lang detection), both stashed by MarkdownPreview.
    await expect(page.locator('.markdown-preview p').first()).toBeVisible({ timeout: 30_000 })

    const htmlPath = mdPath.replace(/\.md$/i, '.html')
    await page.getByTestId('export-btn').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()

    // The derived target path must be filled in; if it were empty, clicking Export
    // would open the NATIVE save picker and the test would hang.
    await expect(dialog.locator('input[readonly]')).toHaveValue(htmlPath, { timeout: 15_000 })

    await dialog.getByRole('button', { name: 'Export' }).click()
    await expect
      .poll(() => existsSync(htmlPath), {
        timeout: 30_000,
        message: 'exported html was not written',
      })
      .toBe(true)
    // The dialog closes on success.
    await expect(dialog).toBeHidden({ timeout: 15_000 })
    return htmlPath
  }

  test('save and export write real files and resolve <html lang> end to end', async () => {
    const { page } = handle
    await waitForAppReady(page)

    await test.step('Save As writes the document to disk and records the path', async () => {
      await createViaButton(page)
      const id = await latestDocId(page)

      // Write into the test's own tracked scratch dir, not the temp root: this file is
      // e2e-owned garbage and goes away with the scratch dir, leaving no stray files.
      const outPath = join(scratch, 'save-as.md')
      await page.evaluate(
        (args) => {
          const w = window as any
          // e2e-act-exception: native-dialog-response: the native file picker cannot be driven by Playwright
          return w.api.documents.saveAs(args.id, args.path, {
            title: 'SaveTest',
            content: '# Save Test\n\nHello from e2e.',
          })
        },
        { id, path: outPath },
      )

      expect(existsSync(outPath)).toBe(true)
      const onDisk = readFileSync(outPath, 'utf-8')
      expect(onDisk).toContain('Hello from e2e.')
    })

    await test.step('export to HTML writes a standalone file via the main process', async () => {
      // Same ownership rule as above: keep the artifact inside the tracked scratch dir.
      const outPath = join(scratch, 'export-target.html')
      await page.evaluate((targetPath) => {
        const w = window as any
        const html =
          '<!doctype html><html><head><title>x</title></head><body><h1>Exported</h1></body></html>'
        // e2e-act-exception: native-dialog-response: the native save dialog cannot be driven by Playwright
        return (
          w.api.export
            .embedImages(html)
            // e2e-act-exception: native-dialog-response: the native save dialog cannot be driven by Playwright
            .then((embedded: string) => w.api.export.write(targetPath, embedded, true))
        )
      }, outPath)

      expect(existsSync(outPath)).toBe(true)
      const written = readFileSync(outPath, 'utf-8')
      expect(written).toContain('Exported')
    })

    await test.step('exported HTML carries a detected <html lang> (zh-CN)', async () => {
      const mdPath = await openDiskDoc(page, `# 中文标题\n\n${ZH}\n`, 'lang-detect')
      const htmlPath = await exportViaDialog(page, mdPath)

      const written = readFileSync(htmlPath, 'utf-8')
      expect(written).toContain('<html lang="zh-CN"')
      expect(written).toContain(ZH)
    })

    // ADR 0019: the preview bakes mermaid LAZILY (one placeholder at a time, on scroll), but
    // an export must contain the WHOLE document. Before ADR 0019 the exporter read the same
    // canonical HTML and silently wrote empty `<div data-mermaid-slot="0">` blocks — every
    // diagram vanished from the exported file (and from print, which shares the builder).
    await test.step('exported HTML carries the baked mermaid diagram (ADR 0019)', async () => {
      const mdPath = await openDiskDoc(
        page,
        '# Diagram\n\nA paragraph.\n\n```mermaid\ngraph TD\n  A[Start] --> B[End]\n```\n',
        'mermaid-export',
      )
      // Sanity: the diagram really renders in this build (a broken mermaid chunk would make
      // the export assertion below pass vacuously if we asserted only on the placeholder).
      // Preview mermaid bakes lazily via IntersectionObserver, so scroll the slot into view first —
      // without this it would not bake when it starts below the fold on a short window.
      await page.locator('[data-mermaid-slot="0"]').scrollIntoViewIfNeeded()
      await expect(page.locator('[data-mermaid-slot="0"] svg')).toBeVisible({ timeout: 30_000 })

      const htmlPath = await exportViaDialog(page, mdPath)
      const written = readFileSync(htmlPath, 'utf-8')
      expect(written).toContain('<svg')
      // The placeholder must be FILLED, not left empty: `<div …slot="0"…><svg …>`.
      expect(written).toMatch(/<div[^>]*data-mermaid-slot="0"[^>]*>\s*<svg/)
    })

    await test.step('frontmatter lang wins over content detection in the exported HTML', async () => {
      // Body is clearly Chinese, but an explicit `lang: ja` must win.
      const mdPath = await openDiskDoc(page, `---\nlang: ja\n---\n\n${ZH}\n`, 'lang-frontmatter')
      const htmlPath = await exportViaDialog(page, mdPath)

      const written = readFileSync(htmlPath, 'utf-8')
      expect(written).toContain('<html lang="ja"')
      expect(written).toContain(ZH)
    })
  })
})
