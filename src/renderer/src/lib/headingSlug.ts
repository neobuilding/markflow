import { slug } from 'github-slugger'

// Single source of truth for heading anchor ids and in-document fragment links.
//
// Why one module: the preview click handler intercepts EVERY link (`preventDefault()`, ADR-0038
// §3.1 decision 1) to stop Chromium navigating the Electron shell away from the app. VS Code lets the
// browser handle in-document `#fragment` links natively; we deliberately do NOT, because a native
// jump would resolve the fragment against the app-shell URL and risk the whole-window navigation
// this interception exists to prevent. So a native fragment jump never happens here — we must find
// the target element ourselves by matching the decoded fragment against heading ids. If the
// renderer's slugify and the click handler's normalization disagree by even one character, the
// link is silently dead: no error, no navigation. Keeping BOTH sides in this one module makes that
// contract impossible to drift.
//
// The slug rule is github-slugger's (the same rule VS Code copies into its own preview). We reuse
// the published package rather than maintain a local regex: the rule is not ours to define, and a
// hand-written whitelist drifts on edge characters (combining marks, fullwidth space, tab) — locked
// by tests. The exact algorithm is the dependency's concern, not this module's or the ADR's; do not
// restate it here. The DOM id is the raw Unicode slug (no percent-encoding); the click path decodes
// the href fragment first, then feeds it through this same function.

/** Generate the DOM `id` for a heading and normalize a link fragment into the same space. */
export function slugifyHeading(text: string): string {
  // slug() does not trim leading/trailing whitespace (it turns them into hyphens), while a
  // heading's rendered text is conceptually trimmed before it becomes an id. Keep trim here.
  return slug(text.trim())
}

/**
 * Normalize a link's href fragment for matching against a heading id. The href carries percent
 * escapes (markdown-it percent-encodes non-ASCII characters in the href), so decode before
 * slugifying. A malformed escape (e.g. `%E0%A4%A`) is left untouched rather than slugified: it
 * cannot match any real heading id anyway, and preserving it keeps the "malformed escapes do not
 * throw or mutate" contract of resolvePreviewLink intact.
 */
export function normalizeHeadingFragment(encodedFragment: string): string {
  try {
    return slugifyHeading(decodeURIComponent(encodedFragment))
  } catch {
    return encodedFragment
  }
}
