import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT } from './repo'
import { specFilesUnder } from './scan-specs'
import { ACT_EXCEPTION_CATEGORIES, BOUNDARY_CATEGORIES } from './boundary-categories'
import {
  ACT_SCAN_PATTERNS,
  findActCalls,
  isActOffender,
  unbackedPatterns,
} from './e2e-act-boundaries'

const spec = (body: string): string => `test('business behaviour', async () => {\n${body}\n})\n`
const file = 'e2e/app/example.e2e.spec.ts'
const calls = (body: string) => findActCalls(spec(body), file)

describe('ACT pattern registry', () => {
  it('has non-empty patterns with legal forms and unique ids', () => {
    expect(ACT_SCAN_PATTERNS.length).toBeGreaterThan(0)
    expect(new Set(ACT_SCAN_PATTERNS.map((p) => p.id)).size).toBe(ACT_SCAN_PATTERNS.length)
    for (const pattern of ACT_SCAN_PATTERNS) {
      expect(pattern.id.length).toBeGreaterThan(0)
      expect(['act-exception', 'arrange-hook', 'both']).toContain(pattern.allowed)
      expect(pattern.pattern.global).toBe(true)
    }
    expect(BOUNDARY_CATEGORIES.length).toBeGreaterThan(0)
    expect(ACT_EXCEPTION_CATEGORIES.length).toBeGreaterThan(0)
  })

  it('rejects a zero-hit pattern with no written exemption', () => {
    expect(unbackedPatterns(ACT_SCAN_PATTERNS, { setDirty: 2, setTheme: 0 })).toContain('setTheme')
    expect(unbackedPatterns(ACT_SCAN_PATTERNS, { setDirty: 2 })).not.toContain('setDirty')
    expect(
      unbackedPatterns(
        [{ id: 'x', pattern: /x/g, allowed: 'both', exemption: 'owner / review' }],
        {},
      ),
    ).toEqual([])
  })
})

describe('ACT markers', () => {
  it('accepts a legal boundary exception on the statement line', () => {
    const found = calls(
      '// e2e-act-exception: native-print-dialog: no UI switch exists\nawait setPrinting(true)',
    )
    expect(found).toHaveLength(1)
    expect(isActOffender(found[0])).toBe(false)
  })

  it('accepts an arrange marker and keeps it distinct from a boundary exception', () => {
    const found = calls('// e2e-arrange-hook: pin a clean fixture\nawait setDirty(false)')
    expect(found[0].marker?.kind).toBe('arrange-hook')
    expect(isActOffender(found[0])).toBe(false)
  })

  it('rejects a missing marker, a wrong category and an empty reason', () => {
    expect(isActOffender(calls('await setDirty(true)')[0])).toBe(true)
    const wrong = calls('// e2e-act-exception: not-a-category: reason\nawait setDirty(true)')
    expect(isActOffender(wrong[0])).toBe(true)
    const empty = calls('// e2e-act-exception: native-print-dialog:\nawait setPrinting(true)')
    expect(isActOffender(empty[0])).toBe(true)
  })

  it('rejects a marker on the wrong line and accepts one above a multi-line call', () => {
    const late = calls(
      'await setDirty(\n  // e2e-act-exception: native-dialog-response: reason\n  true,\n)',
    )
    expect(isActOffender(late[0])).toBe(true)
    const early = calls('// e2e-arrange-hook: deterministic fixture\nawait setDirty(\n  true,\n)')
    expect(isActOffender(early[0])).toBe(false)
  })

  it('ignores calls mentioned in strings and comments', () => {
    const found = calls(
      ['const note = "setDirty(true)"', '// await setDirty(true)', 'expect(true).toBe(true)'].join(
        '\n',
      ),
    )
    expect(found).toEqual([])
  })

  it('matches the wildcard menu.set* form only with an exception marker', () => {
    const marked = calls(
      '// e2e-act-exception: native-menu-api: renderer cannot drive menu state\nawait menu.setEditable(true)',
    )
    expect(marked.some((f) => f.patternId === 'menu.setState')).toBe(true)
    expect(isActOffender(marked.find((f) => f.patternId === 'menu.setState')!)).toBe(false)
    const arrange = calls('// e2e-arrange-hook: fixture\nawait menu.setEditable(true)')
    expect(isActOffender(arrange.find((f) => f.patternId === 'menu.setState')!)).toBe(true)
  })

  it('scans every real spec with no unmarked call and no vacuous pattern', () => {
    const specs = specFilesUnder(join(ROOT, 'e2e'))
    expect(specs.length).toBeGreaterThan(20)
    const findings = specs.flatMap((file) => {
      const rel = relative(ROOT, file).replace(/\\/g, '/')
      return findActCalls(readFileSync(file, 'utf-8'), rel)
    })
    expect(findings.length).toBeGreaterThan(100)
    const offenders = findings.filter((finding) => isActOffender(finding))
    expect(offenders.map((f) => `${f.file}:${f.line} ${f.patternId}`)).toEqual([])
    const counts: Record<string, number> = {}
    for (const finding of findings) counts[finding.patternId] = (counts[finding.patternId] ?? 0) + 1
    expect(unbackedPatterns(ACT_SCAN_PATTERNS, counts)).toEqual([])
  })

  it('rejects a category that does not match the ACT call', () => {
    const wrong = calls(
      [
        '// e2e-act-exception: native-dialog-response: no DOM path',
        "await webContents.send('app:open-paths', [folder])",
      ].join('\n'),
    )
    expect(wrong.some((f) => f.patternId === 'appOpenPaths')).toBe(true)
    expect(isActOffender(wrong.find((f) => f.patternId === 'appOpenPaths')!)).toBe(true)
    const right = calls(
      [
        '// e2e-act-exception: os-file-open-event: no DOM path',
        "await webContents.send('app:open-paths', [folder])",
      ].join('\n'),
    )
    expect(isActOffender(right.find((f) => f.patternId === 'appOpenPaths')!)).toBe(false)
  })

  it('requires a native-dialog-response category for window close and accepts teardown hooks', () => {
    const wrong = calls('// e2e-act-exception: native-menu-api: reason\nawait extra.close()')
    expect(isActOffender(wrong.find((f) => f.patternId === 'windowClose')!)).toBe(true)
    const right = calls(
      '// e2e-act-exception: native-dialog-response: OS close handler\nawait extra.close()',
    )
    expect(isActOffender(right.find((f) => f.patternId === 'windowClose')!)).toBe(false)
    const teardown = calls(
      '// e2e-arrange-hook: teardown closes extra test windows\nawait extra.close()',
    )
    expect(isActOffender(teardown.find((f) => f.patternId === 'windowClose')!)).toBe(false)
  })

  it('separates print transactions from the native save-dialog export calls', () => {
    const printed = calls(
      '// e2e-act-exception: native-print-dialog: no UI switch exists\nawait export.print(html)',
    )
    expect(printed.find((f) => f.patternId === 'export.print')).toBeDefined()
    expect(isActOffender(printed.find((f) => f.patternId === 'export.print')!)).toBe(false)
    const wrongCategory = calls(
      '// e2e-act-exception: native-dialog-response: wrong\nawait export.print(html)',
    )
    expect(isActOffender(wrongCategory.find((f) => f.patternId === 'export.print')!)).toBe(true)
    const written = calls(
      '// e2e-act-exception: native-dialog-response: native save dialog\nawait export.write(path, html, true)',
    )
    expect(isActOffender(written.find((f) => f.patternId === 'export.write')!)).toBe(false)
    expect(
      isActOffender(
        calls('// e2e-act-exception: native-print-dialog: wrong\nawait export.write(path)').find(
          (f) => f.patternId === 'export.write',
        )!,
      ),
    ).toBe(true)
  })

  it('recognises a target.click!() native menu item call', () => {
    const found = calls(
      [
        '// e2e-act-exception: native-menu-api: OS menu item cannot be clicked by Playwright',
        'target.click!()',
      ].join('\n'),
    )
    const native = found.filter((f) => f.patternId === 'nativeMenuClick')
    expect(native).toHaveLength(1)
    expect(isActOffender(native[0])).toBe(false)
  })

  it('recognises an OS menu click but not an ordinary page click', () => {
    const found = calls(
      [
        '// e2e-act-exception: native-menu-api: OS menu cannot be clicked by Playwright',
        "await Menu.getApplicationMenu()?.getMenuItemById('select-all')?.click()",
        "await page.getByTestId('new-document-btn').click()",
      ].join('\n'),
    )
    const native = found.filter((f) => f.patternId === 'nativeMenuClick')
    expect(native).toHaveLength(1)
    expect(isActOffender(native[0])).toBe(false)
  })

  it('recognises a native menu click through a local handle without the Menu name', () => {
    const found = calls(
      [
        '// e2e-act-exception: native-menu-api: OS menu cannot be clicked by Playwright',
        'await getApplicationMenu()?.items[0].click()',
        '// e2e-act-exception: native-menu-api: OS menu cannot be clicked by Playwright',
        'await appMenu.items[1].click()',
      ].join('\n'),
    )
    const native = found.filter((f) => f.patternId === 'nativeMenuClick')
    expect(native).toHaveLength(2)
    expect(native.every((f) => !isActOffender(f))).toBe(true)
  })

  it('recognises a window close through a generic window handle', () => {
    const found = calls(
      [
        '// e2e-act-exception: native-dialog-response: OS close handler is not a DOM gesture',
        'await browserWindow.close()',
      ].join('\n'),
    )
    const close = found.filter((f) => f.patternId === 'windowClose')
    expect(close).toHaveLength(1)
    expect(isActOffender(close[0])).toBe(false)
  })
})
