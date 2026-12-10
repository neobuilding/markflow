import { expect, type Page } from '@playwright/test'

/**
 * The document the app currently shows, as the USER sees it.
 *
 * "Which document is active" is a user-visible fact: the tab strip marks the active tab and the
 * preview renders its content. Reading the id out of the document store instead would assert an
 * implementation detail, which is exactly what the e2e layer must not do (ADR-0043 §2.1): the
 * store's shape is locked by the unit suite, the e2e suite locks what the user sees.
 *
 * The tab title is the document's file name without its extension — how the user names a
 * document in the tab strip.
 */
export async function activeTabTitle(page: Page): Promise<string> {
  const tab = page.getByTestId('tab-bar').locator('[role="tab"][aria-selected="true"]')
  await expect(tab).toHaveCount(1)
  return ((await tab.innerText()) ?? '').trim()
}

/**
 * The heading the preview renders, as the USER sees it.
 *
 * The preview is the only surface that shows a document that was opened WITHOUT a tab (the
 * arrange step of a spec can point the app at a document directly). It is the content the user
 * reads, so it proves "the app still shows this document" without naming an internal id.
 */
export async function previewHeading(page: Page): Promise<string> {
  const heading = page.locator('article.markdown-preview h1').first()
  await expect(heading).toBeVisible()
  return ((await heading.innerText()) ?? '').trim()
}

/**
 * The workspace folder the app currently shows, as the USER sees it.
 *
 * The sidebar's folder bar renders the workspace root's name. The name (not the absolute path)
 * is what the user reads, and the fixtures use distinct folder names.
 */
export async function workspaceFolderName(page: Page): Promise<string> {
  const bar = page.getByTestId('current-folder-bar')
  await expect(bar).toBeVisible()
  return ((await bar.innerText()) ?? '').trim()
}

/**
 * The documents the window's file tree shows, as the USER sees it.
 *
 * Read from the rendered rows instead of the document list the bridge returns: the tree only
 * lists the workspace's documents, so it is the observable proxy for "which documents does this
 * window own". The rows carry the path in the shape the store holds it (the host's separators on
 * Windows), so the comparison happens here, in one canonical shape.
 */
export async function visibleDocumentPaths(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-testid="doc-item"]')].map((row) =>
      (row.dataset.path ?? '').replace(/\\/g, '/'),
    ),
  )
}
