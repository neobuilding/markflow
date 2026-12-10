import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT } from './repo'
import { specFilesUnder } from './scan-specs'
import {
  ACT_EXCEPTION_CATEGORIES,
  APPROVED_FINDINGS,
  BOUNDARY_CATEGORIES,
  type ApprovedFinding,
} from './boundary-categories'
import {
  closingParen,
  findInternalStateAssertions,
  isApprovedBoundary,
  maskNonCode,
  parseEvaluateCall,
  splitTopLevel,
  targetMatches,
  testTitleAt,
} from './e2e-observable-assertions'

const spec = (body: string): string => `test('business behaviour', async () => {\n${body}\n})\n`

const approval = (overrides: Partial<ApprovedFinding> = {}): ApprovedFinding => ({
  file: 'e2e/app/example.e2e.spec.ts',
  testTitle: 'business behaviour',
  target: '__uiStore.getState().activeDocumentId',
  category: 'render-probe',
  owner: 'e2e owner',
  reviewCondition: 'phase 6 review',
  ...overrides,
})

describe('boundary category tables', () => {
  it('defines distinct, non-empty assertion and ACT category sets', () => {
    expect(BOUNDARY_CATEGORIES.length).toBeGreaterThan(0)
    expect(ACT_EXCEPTION_CATEGORIES.length).toBeGreaterThan(0)
    expect(new Set(BOUNDARY_CATEGORIES.map((c) => c.id)).size).toBe(BOUNDARY_CATEGORIES.length)
    expect(new Set(ACT_EXCEPTION_CATEGORIES.map((c) => c.id)).size).toBe(
      ACT_EXCEPTION_CATEGORIES.length,
    )
    expect(BOUNDARY_CATEGORIES.map((c) => c.id)).toContain('preload-bridge-surface')
    expect(ACT_EXCEPTION_CATEGORIES.map((c) => c.id)).toContain('process-quit')
  })

  it('keeps every approval complete and inside one declared category', () => {
    const categories = new Set(BOUNDARY_CATEGORIES.map((c) => c.id))
    for (const item of APPROVED_FINDINGS) {
      expect(item.file).toMatch(/\.e2e\.spec\.ts$/)
      expect(item.testTitle.length).toBeGreaterThan(0)
      expect(item.target.replace(/\s+/g, '')).toMatch(/[.[]|\(\)/)
      expect(categories.has(item.category)).toBe(true)
      expect(item.owner.length).toBeGreaterThan(0)
      expect(item.reviewCondition.length).toBeGreaterThan(0)
    }
    // An empty set is legal only while the Phase 2 migration has not landed; once it has, the
    // full-scan test asserts every entry still matches a real finding.
    expect(Array.isArray(APPROVED_FINDINGS)).toBe(true)
  })

  // D19: an approval is granted per REQUIREMENT, not per finding. `isApprovedBoundary` matches
  // with `.some()` and a target is a qualified-chain PREFIX, so one entry already covers every
  // finding that reads the same bridge member inside the same test. A repeated triple therefore
  // grants nothing extra and only hides a hand-edited table from review.
  it('never lists the same file, test title and target twice', () => {
    const seen = new Set<string>()
    const duplicates: string[] = []
    for (const item of APPROVED_FINDINGS) {
      const key = `${item.file}|${item.testTitle}|${item.target}`
      if (seen.has(key)) duplicates.push(key)
      seen.add(key)
    }
    expect(duplicates).toEqual([])
  })
})

describe('source scanning primitives', () => {
  it('masks comments and strings without changing line numbers', () => {
    const source = "const a = '// not a comment'\n// expect(__uiStore.getState().x)\nconst b = 1"
    const masked = maskNonCode(source)
    expect(masked.split('\n')).toHaveLength(3)
    expect(masked).not.toContain('not a comment')
    expect(findInternalStateAssertions(spec('expect(1).toBe(1)'), 'x.e2e.spec.ts')).toEqual([])
  })

  it('balances nested calls and splits only top-level arguments', () => {
    const source = 'expect.poll(async () => { return f(1, g(2, 3)); }, "reason")'
    const open = source.indexOf('(')
    expect(closingParen(source, open)).toBe(source.lastIndexOf(')'))
    expect(splitTopLevel('a, f(b, c), d')).toHaveLength(3)
  })

  it('marks a dynamically composed test title as needsReview', () => {
    const source = 'test(`state ${mode}`, () => { expect(1).toBe(1) })'
    const masked = maskNonCode(source)
    const title = testTitleAt(source, masked, source.indexOf('expect'))
    expect(title.needsReview).toBe(true)
  })
})

describe('findInternalStateAssertions', () => {
  it('finds a direct internal-state assertion', () => {
    const source = spec("expect(__uiStore.getState().activeDocumentId).toBe('a.md')")
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.map((f) => f.token)).toContain('__uiStore.getState()')
    expect(findings[0].testTitle).toBe('business behaviour')
    expect(findings[0].line).toBe(2)
  })

  it('follows a variable transit', () => {
    const source = spec(
      'const state = await page.evaluate(() => __tabs.getState())\nexpect(state.tabs.length).toBe(1)',
    )
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(
      findings.some((f) =>
        f.expression.replace(/\s+/g, '').includes('await__tabs.getState().tabs.length'),
      ),
    ).toBe(true)
  })

  it('follows a same-file helper and a destructured value', () => {
    const source = [
      'async function storedTheme() { return __uiStore.getState().theme }',
      "test('business behaviour', async () => {",
      '  const { activeDocumentId } = await page.evaluate(() => __uiStore.getState())',
      '  expect(await storedTheme()).toBe("dark")',
      '  expect(activeDocumentId).toBe("a.md")',
      '})',
    ].join('\n')
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.some((f) => f.expression.includes('__uiStore.getState().theme'))).toBe(true)
    expect(
      findings.some((f) => f.expression.includes('__uiStore.getState().activeDocumentId')),
    ).toBe(true)
  })

  it('follows a helper declared BELOW the test, as a file-level helper', () => {
    // A helper at the bottom of the file is callable from every test. If the scanner stopped at
    // the test boundary it would never see the internal read and the spec would stay green.
    // The helper is reached through a const on purpose: the name only enters the expression in
    // the SECOND expansion pass, so a scanner that forgets the helper after the first pass
    // would miss the read.
    const source = [
      "test('business behaviour', async () => {",
      '  const path = await storedPath()',
      '  expect(path).toBe("a.md")',
      '})',
      '',
      'async function storedPath(): Promise<string> {',
      '  const doc = await window.api.documents.list()',
      '  return doc[0].filePath',
      '}',
    ].join('\n')
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.length).toBeGreaterThan(0)
    expect(findings[0].token).toBe('window.api')
  })

  it('does not let a const nested in another declaration overwrite an unrelated parameter', () => {
    // `target` is declared inside the evaluate callback below. It must not be substituted into
    // the helper's own `(target) =>` parameter, which would smuggle a bridge read into the
    // reported expression and hide the real problem.
    const source = [
      "test('business behaviour', async () => {",
      '  const ids = await page.evaluate(async () => {',
      '    const target = await window.api.documents.import("x.md")',
      '    return { targetId: target.id }',
      '  })',
      '  expect(await rowIdByPath(page, "x.md")).toBeNull()',
      '})',
      '',
      'async function rowIdByPath(page: Page, absPath: string): Promise<string | null> {',
      '  return page.evaluate((target) => {',
      '    const el = [...document.querySelectorAll("div")].find((e) => e.textContent === target)',
      '    return el?.id ?? null',
      '  }, absPath)',
      '}',
    ].join('\n')
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings).toEqual([])
  })

  it('treats an e2e-arrange-hook statement as arrange, not as the asserted value', () => {
    // The arrange step is allowed to touch the store; the assertion is about the file that the
    // export produced. The arrange statement must not become part of the asserted value.
    const source = [
      "test('business behaviour', async () => {",
      '  const written = await exportedHtml()',
      '  expect(written).toContain("Exported")',
      '})',
      '',
      'async function exportedHtml(): Promise<string> {',
      '  const path = await openFixture()',
      '  return path',
      '}',
      '',
      'async function openFixture(): Promise<string> {',
      '  await page.evaluate(() => {',
      '    const w = window as any',
      '    // e2e-arrange-hook: deterministic fixture for the behaviour under test',
      '    w.__uiStore.getState().setActiveDocumentId("id")',
      '  })',
      '  return "out.html"',
      '}',
    ].join('\n')
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings).toEqual([])
  })

  it('blanks a multi-line arrange statement completely', () => {
    // The marked statement spans four lines; a partial blank would leave the bridge read in the
    // reported expression.
    const source = [
      "test('business behaviour', async () => {",
      '  const written = await exportedHtml()',
      '  expect(written).toContain("Exported")',
      '})',
      '',
      'async function exportedHtml(): Promise<string> {',
      '  const path = await openFixture()',
      '  return path',
      '}',
      '',
      'async function openFixture(): Promise<string> {',
      '  // e2e-arrange-hook: deterministic fixture for the behaviour under test',
      '  const id = await page.evaluate(',
      '    (f) => window.api.documents.import(f).then((d: any) => d.id),',
      '    "fixture.md",',
      '  )',
      '  return id',
      '}',
    ].join('\n')
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings).toEqual([])
  })

  it('finds multi-line and multi-statement expect.poll callbacks', () => {
    const source = spec(
      [
        'await expect.poll(',
        '  async () => {',
        '    const id = await page.evaluate(() => __uiStore.getState().activeDocumentId)',
        '    return id',
        '  },',
        "  'draft stays open',",
        ').toBe("a.md")',
      ].join('\n'),
    )
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.length).toBeGreaterThan(0)
    expect(findings[0].expression).toContain('__uiStore.getState().activeDocumentId')
  })

  it('does not report a DOM assertion or a string/trailing-comment decoy', () => {
    const source = spec(
      [
        "expect(page.getByRole('tab', { name: 'a.md' })).toHaveAttribute('aria-selected', 'true')",
        'const note = "__uiStore.getState().dirty"',
        'expect(true).toBe(true) // expect(__tabs.getState().tabs.length)',
      ].join('\n'),
    )
    expect(findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')).toEqual([])
  })

  it('flags a dynamic test title for review instead of silently skipping it', () => {
    const source = 'test(`dirty ${mode}`, () => { expect(__uiStore.getState().dirty).toBe(true) })'
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.length).toBeGreaterThan(0)
    expect(findings[0].needsReview).toBe(true)
    expect(
      isApprovedBoundary(findings[0], [approval({ target: '__uiStore.getState().dirty' })]),
    ).toBe(false)
  })

  it('follows a same-file helper declared with a TypeScript return type', () => {
    const source = [
      'async function storedMode(): Promise<string> { return __uiStore.getState().viewMode }',
      "test('business behaviour', async () => { expect(await storedMode()).toBe('split') })",
    ].join('\n')
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.some((f) => f.expression.includes('__uiStore.getState().viewMode'))).toBe(true)
  })

  it('unwraps evaluate called on any renderer handle', () => {
    const source = spec(
      [
        'const mode = await destination.evaluate(() => __uiStore.getState().viewMode)',
        'expect(mode).toBe("split")',
      ].join('\n'),
    )
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.some((f) => f.expression.includes('__uiStore.getState().viewMode'))).toBe(true)
  })

  it('detects window.localStorage reads', () => {
    const findings = findInternalStateAssertions(
      spec('expect(Object.keys(window.localStorage)).toEqual([])'),
      'e2e/app/example.e2e.spec.ts',
    )
    expect(findings.map((f) => f.token)).toContain('localStorage')
  })

  it('finds an internal read hidden in a derived multi-statement callback', () => {
    const source = spec(
      [
        'await expect.poll(async () => {',
        '  const state = __uiStore.getState()',
        '  return state.activeDocumentId',
        '}, "draft stays open").toBe("a.md")',
      ].join('\n'),
    )
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.some((f) => f.expression.includes('__uiStore.getState()'))).toBe(true)
  })

  // P1.1: a block-bodied evaluate callback is part of the initializer, not a helper arrow.
  it('follows a block-bodied evaluate result through a cast alias', () => {
    const source = spec(
      [
        'const state = await page.evaluate(() => {',
        '  const w = window as any',
        '  return { dirty: w.__uiStore.getState().dirty }',
        '})',
        'expect(state.dirty).toBe(true)',
      ].join('\n'),
    )
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.some((f) => f.expression.includes('__uiStore.getState().dirty'))).toBe(true)
  })

  // P1.2: non-null and optional-chained evaluate handles with a block body (only the const
  // transit can expose the internal read when unwrapEvaluate handles these shapes).
  it('unwraps evaluate on ! and ?. handles and on a multi-member handle', () => {
    for (const handle of ['destination!.evaluate', 'handle?.evaluate', 'win.page().evaluate']) {
      const source = spec(
        [
          `const mode = await ${handle}(async () => {`,
          '  const s = __uiStore.getState()',
          '  return s.viewMode',
          '})',
          'expect(mode).toBe("split")',
        ].join('\n'),
      )
      const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
      expect(
        findings.some((f) => f.expression.includes('__uiStore.getState()')),
        handle,
      ).toBe(true)
    }
  })

  // P1.2: lock the parser itself so a regression in handle shapes is red even when const
  // expansion happens to expose the same token without unwrapping.
  it('parses non-null, optional and call-segment evaluate handles', () => {
    for (const handle of ['destination!.evaluate', 'handle?.evaluate', 'win.page().evaluate']) {
      const parsed = parseEvaluateCall(`const mode = await ${handle}(() => __uiStore.getState())`)
      expect(parsed, handle).toBeDefined()
      expect(parsed!.bodies.join(' '), handle).toContain('__uiStore.getState()')
    }
  })

  // P1.3: a nested `.filter((k) => ...)` arrow must not hide the localStorage read before it.
  it('finds a localStorage read before a nested filter arrow', () => {
    const findings = findInternalStateAssertions(
      spec('expect(Object.keys(window.localStorage).filter((k) => /search/i.test(k))).toEqual([])'),
      'e2e/app/example.e2e.spec.ts',
    )
    expect(findings.map((f) => f.token)).toContain('localStorage')
  })

  // P1.4: optional-chained store reads and cast-prefixed or bare probe aliases.
  it('finds optional-chained store reads and probe aliases', () => {
    const chained = findInternalStateAssertions(
      spec('expect(w.__uiStore?.getState().dirty).toBe(true)'),
      'e2e/app/example.e2e.spec.ts',
    )
    expect(chained.map((f) => f.token)).toContain('__uiStore.getState()')
    for (const body of [
      'expect((window as any).__p.rootWidths).toHaveLength(1)',
      'expect(w.__probeP).toBe(true)',
    ]) {
      const findings = findInternalStateAssertions(spec(body), 'e2e/app/example.e2e.spec.ts')
      expect(findings.length, body).toBeGreaterThan(0)
      expect(['window.__probe', 'injected probe'], body).toContain(findings[0].token)
    }
  })

  // P1.8: a `window as any` alias must collapse to `window` before token matching.
  it('normalises a window-as-any alias in an expect argument', () => {
    const source = spec(
      ['const w = window as any', 'expect(w.api.app.getTheme()).toBe("dark")'].join('\n'),
    )
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.map((f) => f.token)).toContain('window.api')
  })

  // P1.5: an internal value on the matcher side is the same implementation-shaped assertion.
  it('finds an internal value passed to the matcher', () => {
    const source = spec(
      [
        'const before = await page.evaluate(() => window.api.app.getTheme())',
        "expect(['light', 'dark']).toContain(before)",
      ].join('\n'),
    )
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.some((f) => f.token === 'window.api')).toBe(true)
  })

  // P1.5: unknown argument shapes are surfaced for review instead of passing silently.
  it('marks an unresolvable expect argument as needsReview', () => {
    const findings = findInternalStateAssertions(
      spec('expect(unknownExternalValue).toBe(true)'),
      'e2e/app/example.e2e.spec.ts',
    )
    expect(findings).toHaveLength(1)
    expect(findings[0].needsReview).toBe(true)
    expect(findings[0].token).toBe('needsReview')
    expect(isApprovedBoundary(findings[0], APPROVED_FINDINGS)).toBe(false)
    expect(
      findInternalStateAssertions(
        spec("expect(page.getByRole('tab', { name: 'a.md' })).toBeVisible()"),
        'e2e/app/example.e2e.spec.ts',
      ),
    ).toEqual([])
  })

  // A regex `.test(k)` call must not be mistaken for a `test(...)` declaration boundary.
  it('keeps scope across a regex literal that calls .test()', () => {
    const findings = findInternalStateAssertions(
      spec(
        [
          'const persisted = await page.evaluate(() =>',
          '  Object.keys(window.localStorage).filter((k) => /search|view/i.test(k)),',
          ')',
          'expect(persisted).toHaveLength(0)',
        ].join('\n'),
      ),
      'e2e/app/example.e2e.spec.ts',
    )
    expect(findings.map((f) => f.token)).toContain('localStorage')
  })

  // Same-name consts in different tests must not shadow the in-scope declaration.
  it('uses the in-scope declaration when a later test redeclares the same name', () => {
    const source = [
      "test('first', async () => { const value = page.locator('.a'); expect(value).toBeVisible() })",
      "test('second', async () => { const value = await page.evaluate(() => __uiStore.getState().dirty); expect(value).toBe(true) })",
    ].join('\n')
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings).toHaveLength(1)
    expect(findings[0].testTitle).toBe('second')
    expect(findings[0].expression).toContain('__uiStore.getState()')
  })
})

describe('full e2e assertion scan', () => {
  it('leaves no unapproved implementation-shaped assertion and no stale approval', () => {
    const specs = specFilesUnder(join(ROOT, 'e2e'))
    expect(specs.length).toBeGreaterThan(20)
    const findings = specs.flatMap((file) => {
      const rel = relative(ROOT, file).replace(/\\/g, '/')
      return findInternalStateAssertions(readFileSync(file, 'utf-8'), rel)
    })
    const offenders = findings.filter((finding) => !isApprovedBoundary(finding, APPROVED_FINDINGS))
    expect(offenders.map((f) => `${f.file}:${f.line} ${f.token} ${f.expression}`)).toEqual([])
    for (const item of APPROVED_FINDINGS) {
      expect(
        findings.some(
          (f) =>
            f.file === item.file &&
            f.testTitle === item.testTitle &&
            !f.needsReview &&
            targetMatches(f.expression, item.target),
        ),
        `stale approval: ${item.file} / ${item.testTitle} / ${item.target}`,
      ).toBe(true)
    }
  })
})

describe('isApprovedBoundary', () => {
  it('matches only file + stable title + qualified target', () => {
    const finding = findInternalStateAssertions(
      spec('expect(window.api.tabs.list()).toHaveLength(1)'),
      'e2e/app/example.e2e.spec.ts',
    )[0]
    expect(finding).toBeDefined()
    const approved = approval({
      target: 'window.api.tabs.list()',
      category: 'preload-bridge-surface',
    })
    expect(isApprovedBoundary(finding, [approved])).toBe(true)
    expect(isApprovedBoundary(finding, [approval({ target: 'window.api.documents.list()' })])).toBe(
      false,
    )
    expect(isApprovedBoundary(finding, [approval({ file: 'e2e/app/other.e2e.spec.ts' })])).toBe(
      false,
    )
    expect(isApprovedBoundary(finding, [approval({ testTitle: 'another behaviour' })])).toBe(false)
  })

  it('never approves a family through a prefix target', () => {
    const finding = findInternalStateAssertions(
      spec('expect(window.api.tabs.list()).toHaveLength(1)'),
      'e2e/app/example.e2e.spec.ts',
    )[0]
    expect(finding).toBeDefined()
    expect(isApprovedBoundary(finding, [approval({ target: 'window.api.' })])).toBe(false)
  })
})

// Regression locks for the second-review fixes. Each fixture would pass silently (no finding or a
// green classification) if the corresponding scanner fix were reverted.
describe('second-review scanner edge cases', () => {
  it('marks an unresolved bare identifier on the matcher side as needsReview', () => {
    const findings = findInternalStateAssertions(
      spec("expect(['light', 'dark']).toContain(unknownMatcher)"),
      'e2e/app/example.e2e.spec.ts',
    )
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ token: 'needsReview', needsReview: true })
    expect(findings[0].expression).toBe('unknownMatcher')
  })

  it('keeps a DOM-locator matcher assertion green', () => {
    expect(
      findInternalStateAssertions(
        spec("expect(page.getByRole('tab', { name: 'a.md' })).toBeVisible()"),
        'e2e/app/example.e2e.spec.ts',
      ),
    ).toEqual([])
  })

  it('keeps a bare window.api arrange read out of the findings', () => {
    // A qualified chain is the approval target. A bare `window.api as any` inside an evaluate
    // body is an arrange read, not an assertion target; the app-launch exposure check is a
    // `window.api.documents?.…` qualified chain with its own approval.
    expect(
      findInternalStateAssertions(
        spec(
          'const surface = await page.evaluate(() => window.api as any); expect(surface).toBeDefined()',
        ),
        'e2e/app/example.e2e.spec.ts',
      ).map((f) => f.token),
    ).not.toContain('window.api')
  })

  it('expands a const holding a block-bodied callback wrapper', () => {
    const findings = findInternalStateAssertions(
      spec(
        [
          'const value = readVia(() => { return __uiStore.getState().dirty })',
          'expect(value).toBe(true)',
        ].join('\n'),
      ),
      'e2e/app/example.e2e.spec.ts',
    )
    expect(findings.some((f) => f.token === '__uiStore.getState()')).toBe(true)
  })

  it('does not let a test options object truncate the test body scope', () => {
    // A const in test A holding an internal read must NOT be expanded into test B. With the old
    // `indexOf('{')` body detection the options object ended the block early and `leaked` became
    // file-level, producing a false finding in test B.
    const source = [
      "test('a', { timeout: 5000 }, async () => {",
      'const leaked = await page.evaluate(() => window.api.app.getTheme())',
      'expect(leaked).toBe("dark")',
      '})',
      "test('b', { timeout: 5000 }, async () => {",
      'expect(leaked).toBe("dark")',
      '})',
    ].join('\n')
    const findings = findInternalStateAssertions(source, 'e2e/app/example.e2e.spec.ts')
    expect(findings.filter((f) => f.testTitle === 'b').map((f) => f.token)).toEqual([])
  })
})
