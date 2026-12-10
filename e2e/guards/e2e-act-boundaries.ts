// Pure scanner for the e2e ACT boundary contract (ADR-0043).
// Not a test file: `vitest.config.ts` collects `e2e/**/*.test.ts`, which this name cannot match.
//
// A call that triggers behaviour through an internal hook or native API must carry a marker on the
// line immediately above the FIRST line of its statement. A marker on the closing line of a
// multi-line call, or a single marker for a test containing several calls, does not count.

import { ACT_EXCEPTION_CATEGORIES } from './boundary-categories'
import { callStarts, lineOf, maskNonCode, testTitleAt } from './e2e-observable-assertions'

export type MarkerKind = 'act-exception' | 'arrange-hook'
export type PatternForm = MarkerKind | 'both'

export interface ActPattern {
  readonly id: string
  readonly pattern: RegExp
  readonly allowed: PatternForm
  /** When set, an act-exception marker must name one of these categories. */
  readonly allowedCategories?: readonly string[]
  /** A zero-hit pattern must be deleted or carry a written exemption (ADR-0043). */
  readonly exemption?: string
}

export interface ActMarker {
  readonly kind: MarkerKind
  readonly category?: string
  readonly reason: string
  readonly valid: boolean
}

export interface ActFinding {
  readonly file: string
  readonly testTitle: string
  readonly line: number
  readonly patternId: string
  readonly expression: string
  readonly marker?: ActMarker
  readonly needsReview?: boolean
}

// `.click()` is also the ordinary DOM gesture; the native pattern only fires when the same
// statement mentions an OS-menu accessor. A statement-scoped regex avoids flagging page clicks.
const NATIVE_MENU_CLICK_SOURCE = /\.click!?\s*\(\s*\)|\btarget\.click!?\s*\(\)/g

export const ACT_SCAN_PATTERNS: readonly ActPattern[] = [
  { id: 'reportUnsavedBuffer', pattern: /\breportUnsavedBuffer\s*\(/g, allowed: 'both' },
  { id: 'setDirty', pattern: /\bsetDirty\s*\(/g, allowed: 'both' },
  { id: 'closeDocument', pattern: /\bcloseDocument\s*\(/g, allowed: 'both' },
  { id: 'documents.write', pattern: /\bdocuments\s*\.\s*(?:saveAs|delete)\s*\(/g, allowed: 'both' },
  { id: 'closeWorkspace', pattern: /\bcloseWorkspace\s*\(/g, allowed: 'both' },
  { id: 'setExportReady', pattern: /\bsetExportReady\s*\(/g, allowed: 'both' },
  { id: 'setPrinting', pattern: /\bsetPrinting\s*\(/g, allowed: 'both' },
  {
    id: 'export.print',
    pattern: /\bexport\s*\.\s*print\s*\(/g,
    allowed: 'act-exception',
    allowedCategories: ['native-print-dialog'],
  },
  {
    id: 'export.write',
    pattern: /\bexport\s*\.\s*(?:embedImages|write)\s*\(/g,
    allowed: 'act-exception',
    allowedCategories: ['native-dialog-response'],
  },
  { id: 'setTheme', pattern: /\bsetTheme\s*\(/g, allowed: 'both' },
  { id: 'setLanguage', pattern: /\bsetLanguage\s*\(/g, allowed: 'both' },
  { id: 'setNewDocOpen', pattern: /\bsetNewDocOpen\s*\(/g, allowed: 'both' },
  { id: 'setSearchOpen', pattern: /\bsetSearchOpen\s*\(/g, allowed: 'both' },
  { id: 'setJustSaved', pattern: /\bsetJustSaved\s*\(/g, allowed: 'both' },
  { id: 'setEditable', pattern: /\bsetEditable\s*\(/g, allowed: 'both' },
  { id: 'setActiveDocumentId', pattern: /\bsetActiveDocumentId\s*\(/g, allowed: 'both' },
  { id: 'setViewMode', pattern: /\bsetViewMode\s*\(/g, allowed: 'both' },
  {
    id: 'menu.setState',
    pattern: /\bmenu\s*\.\s*set[A-Z]\w*\s*\(/g,
    allowed: 'act-exception',
    allowedCategories: ['native-menu-api'],
  },
  {
    id: 'crossWindowDrag',
    pattern: /\b(?:beginDrag|moveToWindow)\s*\(/g,
    allowed: 'act-exception',
  },
  { id: 'openInNewWindow', pattern: /\bopenInNewWindow\s*\(/g, allowed: 'both' },
  {
    id: 'appOpenPaths',
    pattern: /\bwebContents\s*\.\s*send\s*\(/g,
    allowed: 'act-exception',
    allowedCategories: ['os-file-open-event'],
  },
  { id: 'installConfirmSpy', pattern: /\binstallConfirmSpy\s*\(/g, allowed: 'both' },
  {
    id: 'windowClose',
    // Any BrowserWindow handle can close a window (`w`, `browserWindow`, `extra`, …). Restrict the
    // name to a known window-shaped binding OR a `windows()` iteration result; `page.close()` and
    // `context.close()` are Playwright gestures, not the native close handler, so they stay out.
    pattern:
      /\b(?:BrowserWindow|win|second|extra|[A-Za-z_$][\w$]*(?:Window|window|Win|win))\s*\??\.\s*close\s*\(/g,
    allowed: 'both',
    allowedCategories: ['native-dialog-response'],
  },
  { id: 'appQuit', pattern: /\bapp\s*\.\s*quit\s*\(\s*\)/g, allowed: 'act-exception' },
  {
    id: 'clipboardWrite',
    pattern: /\bclipboard\s*\.\s*write(?:Image|Svg|Text)\s*\(/g,
    allowed: 'act-exception',
  },
  {
    id: 'nativeMenuClick',
    pattern: NATIVE_MENU_CLICK_SOURCE,
    allowed: 'act-exception',
    allowedCategories: ['native-menu-api'],
  },
]

/**
 * True when the statement drives an OS menu rather than the page.
 *
 * `target.click()` alone is not enough evidence — the variable name is generic — so the pattern
 * accepts it only together with menu-shaped context. Besides the canonical `getMenuItemById` /
 * `Menu` / `submenu` spellings, any `getApplicationMenu()` call or a local handle bound from one
 * (`appMenu.items[0].click()`) is native too. A plain DOM `someTarget.click()` still fails closed.
 */
function isNativeMenuStatement(statement: string): boolean {
  return /getApplicationMenu|getMenuItemById|submenu|\bmenuItem\b|\.items\s*\[|\bMenu\b|\btarget\s*=|\btarget\.click/.test(
    statement,
  )
}

/** Start index of the statement containing `index` (masked source). */
export function statementStart(masked: string, index: number): number {
  const starts: number[] = [0]
  for (let i = 0; i < masked.length; i++) if (masked[i] === '\n') starts.push(i + 1)
  let line = starts.findIndex(
    (start, i) => start <= index && (i + 1 === starts.length || starts[i + 1] > index),
  )
  // A statement that opened a call or an arrow body on the previous line continues here; a
  // preceding marker comment is masked to blanks and never becomes part of the statement.
  while (line > 0) {
    const previous = masked.slice(starts[line - 1], starts[line] - 1).trim()
    if (!/[([{,=]\s*$|\b(?:await|return|then)\s*$|=>\s*$/.test(previous)) break
    line--
  }
  return starts[line]
}

function rawLine(source: string, line: number): string {
  return source.split(/\r?\n/)[line - 1] ?? ''
}

export function parseMarker(source: string, statementLine: number): ActMarker | undefined {
  const line = rawLine(source, statementLine - 1)
  const act = /^\s*\/\/\s*e2e-act-exception:\s*([A-Za-z][\w-]*)\s*:\s*(\S.*?)\s*$/.exec(line)
  if (act) {
    const category = act[1]
    return {
      kind: 'act-exception',
      category,
      reason: act[2],
      valid: ACT_EXCEPTION_CATEGORIES.some((item) => item.id === category) && act[2].length > 0,
    }
  }
  const arrange = /^\s*\/\/\s*e2e-arrange-hook:\s*(\S.*?)\s*$/.exec(line)
  if (arrange) return { kind: 'arrange-hook', reason: arrange[1], valid: arrange[1].length > 0 }
  return undefined
}

/** All ACT-pattern calls in one spec, with their immediately preceding marker (if any). */
export function findActCalls(source: string, filename: string): ActFinding[] {
  const masked = maskNonCode(source)
  const findings: ActFinding[] = []
  const push = (start: number, pattern: ActPattern): void => {
    const statement = statementStart(masked, start)
    const line = lineOf(source, statement)
    const { title, needsReview } = testTitleAt(source, masked, statement)
    findings.push({
      file: filename,
      testTitle: title,
      line,
      patternId: pattern.id,
      expression: masked
        .slice(statement, Math.min(start + 80, masked.length))
        .replace(/\s+/g, ' ')
        .trim(),
      marker: parseMarker(source, line),
      needsReview,
    })
  }
  for (const pattern of ACT_SCAN_PATTERNS) {
    if (pattern.id === 'nativeMenuClick') {
      for (const start of callStarts(masked, NATIVE_MENU_CLICK_SOURCE)) {
        const statement = statementStart(masked, start)
        if (isNativeMenuStatement(masked.slice(statement, start + 40))) push(start, pattern)
      }
      continue
    }
    for (const start of callStarts(masked, pattern.pattern)) {
      // A local helper's declaration is not an ACT call; its body's calls are marked separately.
      if (/\bfunction\s*$/.test(masked.slice(Math.max(0, start - 12), start))) continue
      push(start, pattern)
    }
  }
  return findings.sort((a, b) => a.line - b.line || a.patternId.localeCompare(b.patternId))
}

/** Patterns that matched nothing and have no written exemption (a vacuous guard). */
export function unbackedPatterns(
  patterns: readonly ActPattern[],
  hitCounts: Readonly<Record<string, number>>,
): string[] {
  return patterns
    .filter((pattern) => (hitCounts[pattern.id] ?? 0) === 0 && !pattern.exemption)
    .map((p) => p.id)
}

/** A finding is an offender unless it has a valid marker of an allowed form. */
export function isActOffender(
  finding: ActFinding,
  patterns: readonly ActPattern[] = ACT_SCAN_PATTERNS,
): boolean {
  const pattern = patterns.find((item) => item.id === finding.patternId)
  if (!pattern || !finding.marker) return true
  if (!finding.marker.valid) return true
  if (
    finding.marker.kind === 'act-exception' &&
    pattern.allowedCategories &&
    !pattern.allowedCategories.includes(finding.marker.category ?? '')
  )
    return true
  return !(pattern.allowed === 'both' || pattern.allowed === finding.marker.kind)
}
