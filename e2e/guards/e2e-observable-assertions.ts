// Pure source-scanning helpers for the "no implementation-shaped e2e assertions" contract (ADR-0043).
// Not a test file: `vitest.config.ts` collects `e2e/**/*.test.ts`, which this name cannot match.
//
// The scanner is deliberately dependency-free: TypeScript 7's root module no longer exports
// `createSourceFile`, and importing the compiler API just to read a test file would make a guard
// about test hygiene depend on the toolchain it guards. It balances delimiters instead and skips
// comments, quoted strings and template literals so prose cannot masquerade as code.

import type { ApprovedFinding } from './boundary-categories'

export interface Finding {
  file: string
  testTitle: string
  line: number
  /** The expanded expression, whitespace-normalised. */
  expression: string
  token: string
  category?: string
  needsReview?: boolean
}

const INTERNAL_TOKENS: readonly { token: string; pattern: RegExp }[] = [
  {
    token: '__uiStore.getState()',
    pattern: /\b__uiStore\s*(?:\.\s*|\?\.\s*)getState\s*\(\s*\)/,
  },
  { token: '__tabs.getState()', pattern: /\b__tabs\s*(?:\.\s*|\?\.\s*)getState\s*\(\s*\)/ },
  { token: '__queryClient', pattern: /\b__queryClient\b/ },
  // A qualified chain is required: the reported target is what an approval names, and a bare
  // `window.api as any` inside an evaluate body is an arrange read, not a qualified chain. Making
  // the member optional would re-label every `const surface = await page.evaluate(...)` bridge
  // check as an unapproved `window.api` finding (verified in the second review).
  { token: 'window.api', pattern: /\bwindow\s*(?:\.\s*|\?\.\s*)api\s*(?:\.\s*|\?\.)/ },
  { token: 'getApplicationMenu()', pattern: /\bgetApplicationMenu\s*\(\s*\)/ },
  { token: 'window.__probe', pattern: /\bwindow\s*(?:\.\s*|\?\.\s*)__[A-Za-z_$][\w$]*/ },
  // A bare probe alias (`w.__probeP`, `(window as any).__p`) is a probe too. Require the name to
  // be followed by a delimiter so an ordinary `__`-suffixed variable is not flagged.
  {
    token: 'injected probe',
    pattern:
      /(?<![.\w$])__[A-Za-z_$][\w$]*(?=\s*(?:\.|\[|,|\)|\]|\s|$))|\b[A-Za-z_$][\w$]{0,2}\s*(?:\.\s*|\?\.\s*)__[A-Za-z_$][\w$]*/,
  },
  { token: 'localStorage', pattern: /\blocalStorage\b/ },
]

/**
 * The source ranges of the statements that carry an `e2e-arrange-hook` marker.
 *
 * An arrange step is not part of any asserted value: it only puts the app into the state the
 * test needs. Keeping it in the value graph would make every assertion that passes through an
 * arranging helper look like an assertion on the document store — a false positive that buries
 * the real ones (ADR-0043). The marker is the codebase's own way of saying "this is arrange",
 * so the scanner honours it instead of guessing from the shape of the call.
 */
function arrangeHookRanges(source: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = []
  const lines = source.split('\n')
  let offset = 0
  for (const line of lines) {
    const lineEnd = offset + line.length
    offset = lineEnd + 1
    if (!/^\s*\/\/\s*e2e-arrange-hook:/.test(line)) continue
    // The marked statement runs from the next code character until its brackets balance. It may
    // span several lines (`await page.evaluate(\n  ...,\n)`), so the scan continues across lines
    // while a bracket is still open.
    let depth = 0
    let opened = false
    let statementStart = -1
    let statementEnd = -1
    let cursor = lineEnd + 1
    while (cursor < source.length && statementEnd === -1) {
      const newline = source.indexOf('\n', cursor)
      const lineStop = newline === -1 ? source.length : newline
      for (let i = cursor; i < lineStop; i++) {
        const ch = source[i]
        if (statementStart === -1) {
          if (/\s/.test(ch)) continue
          statementStart = i
          continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
          depth++
          opened = true
          continue
        }
        if (ch === ')' || ch === ']' || ch === '}') {
          depth--
          if (depth === 0 && opened) {
            statementEnd = lineStop
            break
          }
          continue
        }
        if (depth === 0 && !opened && (ch === ';' || ch === ',')) {
          statementEnd = lineStop
          break
        }
      }
      if (statementEnd !== -1) break
      if (depth === 0 && !opened) {
        // No bracket was opened: the statement is this line only (ASI).
        statementEnd = lineStop
        break
      }
      cursor = lineStop + 1
    }
    if (statementStart !== -1 && statementEnd !== -1) {
      ranges.push({ start: statementStart, end: statementEnd })
    }
  }
  return ranges
}

/** Blank the given ranges, keeping every offset and line break intact. */
function blankRanges(source: string, ranges: { start: number; end: number }[]): string {
  if (ranges.length === 0) return source
  const out = source.split('')
  for (const { start, end } of ranges) {
    for (let i = start; i < end && i < out.length; i++) {
      if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
    }
  }
  return out.join('')
}

/** Mask comments, strings and template literals while preserving offsets and line numbers. */
export function maskNonCode(source: string): string {
  const out = source.split('')
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to; i++) if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '
  }
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i)
      const stop = end === -1 ? source.length : end
      blank(i, stop)
      i = stop
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? source.length : end + 2
      blank(i, stop)
      i = stop
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      let j = i + 1
      // Keep the delimiters: test titles are read from the original source at the quote offset.
      while (j < source.length) {
        if (source[j] === '\\') {
          j += 2
          continue
        }
        if (source[j] === quote) break
        if (quote === '`' && source[j] === '$' && source[j + 1] === '{') {
          // A template expression is not part of the scanner's source language; skip it so a
          // `${}` that happens to contain an expect cannot masquerade as a finding. This is a
          // documented bypass (ADR-0043, Exemptions).
          let depth = 1
          j += 2
          while (j < source.length && depth > 0) {
            if (source[j] === '{') depth++
            else if (source[j] === '}') depth--
            j++
          }
          continue
        }
        j++
      }
      blank(i + 1, Math.min(j, source.length - 1))
      i = j < source.length ? j + 1 : source.length
      continue
    }
    if (ch === '/') {
      // A regex literal: distinguish it from division by the token that can precede it.
      let k = i - 1
      while (k >= 0 && /\s/.test(source[k])) k--
      const prev = k >= 0 ? source[k] : ''
      let word = ''
      while (k >= 0 && /[A-Za-z]/.test(source[k])) {
        word = source[k] + word
        k--
      }
      if (/[(,=:[!?{;]/.test(prev) || /^(return|typeof|case|throw)$/.test(word)) {
        let j = i + 1
        let inClass = false
        while (j < source.length) {
          if (source[j] === '\\') {
            j += 2
            continue
          }
          if (source[j] === '[') inClass = true
          else if (source[j] === ']') inClass = false
          else if (source[j] === '/' && !inClass) break
          else if (source[j] === '\n') break
          j++
        }
        // Blank the whole literal INCLUDING flags. Leaving `/pattern/i` as `           i` turns a
        // regex-flag character into a bare identifier, which `classifyArgument` reports as
        // `unresolved` — a phantom offender for every case-insensitive matcher (verified: 16 such
        // findings in clipboard/select-all-copy-fidelity). Flags are syntax, not a value.
        let after = j < source.length ? j + 1 : source.length
        if (source[j] === '/') {
          while (after < source.length && /[a-z]/.test(source[after])) after++
        }
        blank(i, after)
        i = after
        continue
      }
    }
    i++
  }
  return out.join('')
}

/** 1-based line number of an offset. */
export function lineOf(source: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i++) if (source[i] === '\n') line++
  return line
}

/** Offsets of every match of a global regex in masked source. */
export function callStarts(masked: string, pattern: RegExp): number[] {
  const re = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
  )
  const out: number[] = []
  for (const match of masked.matchAll(re)) out.push(match.index ?? 0)
  return out
}

/** Offset of the `)` balancing the `(` at `open`, or -1 when unbalanced. */
export function closingParen(masked: string, open: number): number {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '(') depth++
    else if (masked[i] === ')') {
      depth--
      if (depth === 0) return i
      if (depth < 0) return -1
    }
  }
  return -1
}

/** Split on a separator that is outside all brackets. */
export function splitTopLevel(text: string, separator = ','): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) depth--
    else if (ch === separator && depth === 0) {
      out.push(text.slice(start, i))
      start = i + 1
    }
  }
  out.push(text.slice(start))
  return out
}

/**
 * Expressions an arrow callback returns, or `[expression]` for a non-arrow argument.
 * Multi-statement bodies contribute every top-level `return`.
 */
export function argumentExpressions(argument: string): string[] {
  const text = argument.trim()
  // Anchor at offset 0: a nested arrow such as `.filter((k) => ...)` must not be mistaken for
  // the callback's own arrow, otherwise everything before it (e.g. `window.localStorage`) is lost.
  const arrow = /^(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+?)?\s*=>/.exec(text)
  if (!arrow || arrow.index !== 0) return text ? [text] : []
  const afterArrow = arrow.index + arrow[0].length
  let cursor = afterArrow
  while (cursor < text.length && /\s/.test(text[cursor])) cursor++
  if (text[cursor] !== '{') {
    const body = text.slice(afterArrow).trim()
    return body ? [body] : []
  }
  const bodyStart = cursor
  const out: string[] = []
  let depth = 0
  let i = bodyStart
  for (; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  const body = text.slice(bodyStart + 1, i)
  let inner = 0
  let start = 0
  for (let j = 0; j < body.length; j++) {
    const ch = body[j]
    if ('([{'.includes(ch)) inner++
    else if (')]}'.includes(ch)) inner--
    else if (
      inner === 0 &&
      /\breturn\b/.test(body.slice(j, j + 7)) &&
      /\b/.test(body[j + 6] ?? ' ')
    ) {
      let end = j + 6
      while (end < body.length && body[end] !== ';' && body[end] !== '\n') end++
      out.push(body.slice(j + 7, end).trim())
      j = end
      start = end
    }
  }
  void start
  // Fail closed: a derived return can hide an internal read in an earlier statement.
  return [...out, body].filter(Boolean)
}

interface Definition<T> {
  value: T
  index: number
  /**
   * True when the declaration sits INSIDE another definition's text (a helper body, or the value
   * of another declaration). Such a name belongs to that inner scope only: an expect argument can
   * never reference it, and substituting it textually would collide with an unrelated parameter
   * of the same name somewhere else in the file.
   */
  nested?: boolean
}

/** A name can be declared in several tests; keep every declaration so scope filtering is exact. */
type DefinitionList<T> = Definition<T>[]

interface Definitions {
  consts: Map<string, DefinitionList<string>>
  functions: Map<string, DefinitionList<{ params: string[]; body: string }>>
  /** Every name assigned or bound anywhere in the file; an unresolved bare identifier is not one. */
  knownNames: Set<string>
}

function addDefinition<T>(
  map: Map<string, DefinitionList<T>>,
  name: string,
  definition: Definition<T>,
): void {
  const list = map.get(name)
  if (list) list.push(definition)
  else map.set(name, [definition])
}

function expressionUntilTerminator(masked: string, from: number): string {
  let depth = 0
  for (let i = from; i < masked.length; i++) {
    const ch = masked[i]
    if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) {
      if (depth === 0) return masked.slice(from, i)
      depth--
    } else if (ch === ';' && depth === 0) return masked.slice(from, i)
    else if (ch === '\n' && depth === 0) {
      // Without a semicolon, a line ends its expression unless it explicitly continues.
      const line = masked.slice(from, i)
      if (!/[([{,=+?:]\s*$|\b(?:await|return|then)\s*$|=>\s*$/.test(line))
        return masked.slice(from, i)
    }
  }
  return masked.slice(from)
}

/**
 * True only when an initializer is `await? <handle>.evaluate(<arrow>)`. Such a block-bodied arrow
 * belongs to the evaluate call, not to the const name: the whole initializer must be kept as a
 * const so `unwrapEvaluate` can expand it later. A root-level arrow helper (e.g.
 * `const activeId = () => page.evaluate(...)`) is a function and stays in `functions`.
 */
function isEvaluateInitializer(expr: string): boolean {
  return /^(?:await\s+)?(?:[A-Za-z_$][\w$]*|\([^()]*\)|[A-Za-z_$][\w$]*\([^()]*\))!?(?:\s*(?:\.\s*|\?\.\s*)(?:[A-Za-z_$][\w$]*|\([^()]*\)|[A-Za-z_$][\w$]*\([^()]*\))!?)*\s*(?:\.\s*|\?\.\s*)evaluate\s*\(/.test(
    expr,
  )
}

function collectDefinitions(masked: string): Definitions {
  const consts = new Map<string, DefinitionList<string>>()
  const functions = new Map<string, DefinitionList<{ params: string[]; body: string }>>()
  const knownNames = new Set<string>()
  // The text extent of every declaration, so a declaration that lives inside another one can be
  // recognised and excluded from the substitutable set.
  const spans: { start: number; end: number; def: Definition<unknown> }[] = []
  const constRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g
  const destructureRe = /\bconst\s*\{\s*([^}]+)\}\s*=\s*/g
  const functionRe =
    /\b(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>{}]+>)?\s*\(([^)]*)\)\s*(?::\s*[^{;]+?)?\s*\{/g

  for (const match of masked.matchAll(constRe)) {
    const expr = expressionUntilTerminator(masked, match.index! + match[0].length).trim()
    if (isEvaluateInitializer(expr)) {
      const def: Definition<string> = { value: expr, index: match.index! }
      addDefinition(consts, match[1], def)
      spans.push({
        start: match.index!,
        end: match.index! + match[0].length + expr.length,
        def: def as Definition<unknown>,
      })
      continue
    }
    // Anchor at offset 0, exactly like `argumentExpressions`: a wrapper such as
    // `const value = readVia(() => { return __uiStore.getState().dirty })` has a nested arrow that
    // must NOT turn `value` into a function definition. Otherwise `expect(value)` cannot be
    // expanded and the internal read is missed. Evaluate initializers were already filtered above.
    const arrow = /^(?:async\s*)?(?:\(([^)]*)\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+?)?\s*=>/.exec(expr)
    if (arrow && arrow.index === 0) {
      const bodyStart = expr.indexOf('{', arrow.index + arrow[0].length - 1)
      if (bodyStart !== -1) {
        const def: Definition<{ params: string[]; body: string }> = {
          value: {
            params: splitTopLevel(arrow[1] ?? '')
              .map((p) => p.trim())
              .filter(Boolean),
            body: expr.slice(bodyStart),
          },
          index: match.index!,
        }
        addDefinition(functions, match[1], def)
        spans.push({
          start: match.index!,
          end: match.index! + match[0].length + expr.length,
          def: def as Definition<unknown>,
        })
        continue
      }
    }
    const def: Definition<string> = { value: expr, index: match.index! }
    addDefinition(consts, match[1], def)
    spans.push({
      start: match.index!,
      end: match.index! + match[0].length + expr.length,
      def: def as Definition<unknown>,
    })
  }
  for (const match of masked.matchAll(destructureRe)) {
    const expr = expressionUntilTerminator(masked, match.index! + match[0].length).trim()
    for (const name of splitTopLevel(match[1], ',')) {
      const key = name.split(':').pop()!.trim()
      if (!key) continue
      const def: Definition<string> = { value: `${expr}.${key}`, index: match.index! }
      addDefinition(consts, key, def)
      spans.push({
        start: match.index!,
        end: match.index! + match[0].length + expr.length,
        def: def as Definition<unknown>,
      })
    }
  }
  for (const match of masked.matchAll(functionRe)) {
    let depth = 0
    let end = match.index! + match[0].length - 1
    for (let i = end; i < masked.length; i++) {
      if (masked[i] === '{') depth++
      else if (masked[i] === '}') {
        depth--
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    const def: Definition<{ params: string[]; body: string }> = {
      value: {
        params: splitTopLevel(match[2])
          .map((p) => p.trim())
          .filter(Boolean),
        body: masked.slice(match.index! + match[0].length - 1, end + 1),
      },
      index: match.index!,
    }
    addDefinition(functions, match[1], def)
    spans.push({ start: match.index!, end: end + 1, def: def as Definition<unknown> })
  }
  // A declaration inside another declaration's text belongs to that inner scope. It must not be
  // substituted into an expect argument: the argument cannot reference it, and a same-named
  // parameter elsewhere in the file would silently receive its value — a false positive that also
  // destroys the readability of the reported expression.
  for (const list of consts.values()) {
    for (const def of list) {
      def.nested = spans.some(
        (span) =>
          span.def !== (def as Definition<unknown>) &&
          span.start <= def.index &&
          def.index < span.end,
      )
    }
  }
  // `knownNames` is deliberately FILE-WIDE, not scope-filtered: a name that is bound anywhere in
  // the spec is a name the scanner cannot prove to be an external value, and flagging it would
  // drown the report in false positives (the same helper used by two tests, a fixture constant
  // declared in a sibling test). The fail-closed direction is preserved by the opposite rule:
  // a bare identifier with NO binding anywhere in the file is `unresolved` and must be reviewed.
  for (const match of masked.matchAll(constRe)) knownNames.add(match[1])
  for (const match of masked.matchAll(/\bconst\s*\{\s*([^}]+)\}\s*=\s*/g)) {
    for (const name of splitTopLevel(match[1], ',')) {
      const key = name
        .split(':')
        .pop()!
        .trim()
        .replace(/^\.\.\./, '')
      if (/^[A-Za-z_$][\w$]*$/.test(key)) knownNames.add(key)
    }
  }
  for (const match of masked.matchAll(/\b(?:const|let|var)\s*\[\s*([^\]]+)\]\s*=\s*/g)) {
    for (const name of splitTopLevel(match[1], ',')) {
      const key = name.trim().replace(/^\.\.\./, '')
      if (/^[A-Za-z_$][\w$]*$/.test(key)) knownNames.add(key)
    }
  }
  // `for (const label of labels)` / `for (const [k, v] of entries)` bindings have no `=` and are
  // therefore missed by the assignment rule. They are ordinary loop values, not internal reads.
  for (const match of masked.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+([^)\s]+)/g)) {
    for (const key of match[1].split(',')) {
      const name = key.trim().replace(/^[{[]|[}\]]$/g, '')
      if (/^[A-Za-z_$][\w$]*$/.test(name)) knownNames.add(name)
    }
  }
  // Imports are test fixtures/helpers, not application state. A name imported from another module
  // cannot be resolved by a same-file scanner, so treating it as `unresolved` would flag every
  // `expect(importedConstant)` (e.g. `ALL_INLINE_AT`) as review noise.
  for (const match of masked.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"]/g)) {
    for (const item of splitTopLevel(match[1], ',')) {
      const name = item
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/)
        .pop()!
        .trim()
      if (/^[A-Za-z_$][\w$]*$/.test(name)) knownNames.add(name)
    }
  }
  for (const list of functions.values()) {
    for (const fn of list) {
      for (const param of fn.value.params) {
        const name = param.replace(/[=:].*$/, '').match(/[A-Za-z_$][\w$]*/)?.[0]
        if (name) knownNames.add(name)
      }
    }
  }
  for (const match of masked.matchAll(/(?<![=!<>+\-*/%])\b([A-Za-z_$][\w$]*)\s*=(?!=|>)\s*/g)) {
    knownNames.add(match[1])
  }
  return { consts, functions, knownNames }
}

// A handle may use `!`, `?.`, a cast prefix, or several member accesses (`destination!.evaluate`,
// `handle?.evaluate`, `(page as Page).evaluate`). The final arrow is part of the match so an
// ordinary `evaluate(helper)` call is not silently unwrapped.
const EVALUATE_CALL_SOURCE = String.raw`(?:[A-Za-z_$][\w$]*|\([^()]*\)|[A-Za-z_$][\w$]*\([^()]*\))!?(?:\s*(?:\.\s*|\?\.\s*)(?:[A-Za-z_$][\w$]*|\([^()]*\)|[A-Za-z_$][\w$]*\([^()]*\))!?)*\s*(?:\.\s*|\?\.\s*)evaluate\s*\(\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+?)?\s*=>`

interface EvaluateCall {
  index: number
  open: number
  close: number
  bodies: string[]
}

/**
 * Locate the first `evaluate(<arrow>)` call in `text` and return the arrow bodies it carries.
 *
 * Exported so the guard's own fixture can lock the handle shapes directly: a regression in the
 * pattern must be red even when const expansion happens to expose the same internal token
 * without unwrapping (see the `parses non-null, optional and call-segment evaluate handles`
 * case in the guard test).
 */
export function parseEvaluateCall(text: string): EvaluateCall | undefined {
  const match = new RegExp(EVALUATE_CALL_SOURCE, 'g').exec(text)
  if (!match) return undefined
  // The open paren belonging to `evaluate`, not one inside a cast or the arrow's parameter list.
  const open = match.index + match[0].indexOf('(', match[0].lastIndexOf('evaluate'))
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')') {
      depth--
      if (depth === 0) {
        return {
          index: match.index,
          open,
          close: i,
          bodies: argumentExpressions(text.slice(open + 1, i)),
        }
      }
    }
  }
  return undefined
}

function unwrapEvaluate(expression: string): string {
  let out = expression
  for (let pass = 0; pass < 8; pass++) {
    const call = parseEvaluateCall(out)
    if (!call) break
    out = out.slice(0, call.index) + (call.bodies.join(' ; ') || ' ') + out.slice(call.close + 1)
  }
  return out
}

function expand(
  expression: string,
  defs: Definitions,
  depth = 0,
  seen = new Set<string>(),
  transit: string[] = [],
): string {
  if (depth >= 8) return expression // cycle guard, not a repository invariant (ADR-0043)
  const nextSeen = new Set(seen)
  let out = unwrapEvaluate(expression)
  for (const [name, candidates] of defs.functions) {
    if (nextSeen.has(name)) continue
    let used = false
    for (const fn of candidates) {
      const re = new RegExp(`(?<![.\\w$])${name}\\s*\\(`, 'g')
      for (const match of [...out.matchAll(re)].reverse()) {
        const open = match.index! + match[0].length - 1
        const close = closingParen(out, open)
        if (close === -1) continue
        const args = splitTopLevel(out.slice(open + 1, close))
        let replacement = fn.value.body
        fn.value.params.forEach((param, i) => {
          // Parameters can carry TS annotations or defaults; only a plain identifier is safe in a regex.
          const name = param.replace(/[=:].*$/, '').match(/[A-Za-z_$][\w$]*/)?.[0]
          if (!name) return
          replacement = replacement.replace(new RegExp(`\\b${name}\\b`, 'g'), args[i]?.trim() ?? '')
        })
        // The helper's BODY is recorded separately from the value it returns: an internal read
        // usually sits in a statement the returned value merely points at
        // (`const docs = await window.api.documents.list(); return docs.map(...)`). Inlining the
        // body into the value would hide that read behind the helper call; keeping it out of the
        // value keeps the reported expression readable.
        transit.push(replacement)
        const returns = argumentExpressions(`() => ${replacement}`).join(' ; ')
        out =
          out.slice(0, match.index!) +
          expand(returns, defs, depth + 1, nextSeen, transit) +
          out.slice(close + 1)
        used = true
      }
    }
    // Only a helper that this expression ACTUALLY calls may be remembered. A helper whose name
    // is not in the expression yet must stay available: the const pass below can bring the name
    // in (a const holds the helper CALL), and only the next pass can expand its body. Marking
    // it as seen here silently dropped that transit — a false green.
    if (used) nextSeen.add(name)
  }
  for (const [name, candidates] of defs.consts) {
    if (nextSeen.has(name)) continue
    const nameRe = new RegExp(`(?<![.\\w$])${name}\\b`, 'g')
    if (nameRe.test(out)) {
      out = out.replace(nameRe, candidates[candidates.length - 1].value)
      nextSeen.add(name)
    }
  }
  return out === expression ? out : expand(out, defs, depth + 1, nextSeen, transit)
}

/** Collapse a `window as any` alias so `w.api` and `window.api` share one token shape. */
function normaliseCasts(expression: string): string {
  return expression
    .replace(/\(\s*window\s+as\s+any\s*\)/g, 'window')
    .replace(/\bwindow\s+as\s+any\b/g, 'window')
}

/**
 * Expand a single expect argument to the shape the token patterns understand.
 *
 * `transit` collects the bodies of the helpers the value passed through. A helper body is where
 * an internal read usually hides (`const docs = await window.api...; return docs.map(...)`), so the
 * caller inspects it as well as the expanded value.
 */
function resolveArgument(expression: string, scoped: Definitions, transit: string[]): string {
  return normaliseCasts(expand(expression, scoped, 0, new Set(), transit))
}

/** The nearest enclosing `test(...)` title, with a `needsReview` marker for dynamic titles. */
export function testTitleAt(
  source: string,
  masked: string,
  index: number,
): { title: string; needsReview: boolean } {
  let best: { index: number; quote: number } | null = null
  for (const match of masked.matchAll(/(?<![.\w$])test\s*\(\s*(['"`])/g)) {
    if (match.index! >= index) break
    best = { index: match.index!, quote: match.index! + match[0].length - 1 }
  }
  if (!best) return { title: '<no test>', needsReview: true }
  const quote = source[best.quote]
  let end = best.quote + 1
  while (end < source.length && source[end] !== quote) {
    if (source[end] === '\\') end++
    end++
  }
  const title = source.slice(best.quote + 1, end)
  return { title, needsReview: title.includes('${') || title.includes('`') }
}

export type ArgumentClass =
  'literal' | 'dom-locator' | 'known-observable' | 'internal' | 'unresolved'

// Values every Playwright/Node spec can name without declaring them. They are trusted as
// "not an unresolved internal value" so that `expect(page).toBeDefined()` and friends do not
// turn into review noise; a name outside this set and outside the file's own bindings is
// reported as `unresolved` (D16).
const KNOWN_GLOBALS = new Set([
  'page',
  'handle',
  'browser',
  'context',
  'electronApp',
  'true',
  'false',
  'null',
  'undefined',
])

const OBSERVABLE_CALL =
  /\.(?:textContent|innerText|innerHTML|count|getAttribute|inputValue|isVisible|isChecked|isEnabled|title|url|boundingBox|evaluate|first|last|nth|filter|allTextContents)\s*\(|document\.activeElement|getComputedStyle|getSelection|visibilityState|\.length\b|\.join\s*\(/

/**
 * Classify an expect argument at the scanner's boundary. `unresolved` is deliberately narrow: a
 * bare identifier with no definition in scope is a shape the scanner cannot prove safe, so it is
 * surfaced for review instead of passing silently (D16). Computed chains default to observable —
 * they are the normal shape of a Playwright value read.
 */
export function classifyArgument(expression: string, scoped: Definitions): ArgumentClass {
  const resolved = resolveArgument(expression, scoped, [])
  const text = resolved.trim()
  if (INTERNAL_TOKENS.some(({ pattern }) => pattern.test(text))) return 'internal'
  if (/^(?:-?\d+(?:\.\d+)?|true|false|null|undefined|['"`]|\[|\{|\/)/.test(text)) return 'literal'
  if (
    /\bpage\s*\.|\.getBy(?:Role|TestId|Text|Label|Placeholder|Title|AltText)\s*\(|\.locator\s*\(|\.frameLocator\s*\(/.test(
      text,
    )
  )
    return 'dom-locator'
  if (OBSERVABLE_CALL.test(text)) return 'known-observable'
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    const name = expression.trim()
    if (!scoped.knownNames.has(name) && !KNOWN_GLOBALS.has(name)) return 'unresolved'
  }
  return 'known-observable'
}

/**
 * Arguments of the matcher call following `expect(...)`, e.g. `before` in `.toContain(before)`.
 *
 * `rest` starts one character AFTER `expectClose`, so the matcher's opening paren sits at
 * `expectClose + 1 + match.index + match[0].length - 1`. Using `expectClose + match[0].length - 1`
 * points one character too early and yields `(before` (with the paren), which no longer matches
 * the bare-identifier `unresolved` check in `classifyArgument` — silently defeating fail-closed.
 * `.resolves` / `.rejects` are accepted as modifiers for the same reason.
 */
export function matcherArguments(masked: string, expectClose: number): string[] {
  const rest = masked.slice(expectClose + 1, expectClose + 400)
  const match =
    /^\s*\.\s*(?:not\s*\.\s*)?(?:resolves\s*\.\s*|rejects\s*\.\s*)?\.?[A-Za-z_$][\w$]*\s*\(/.exec(
      rest,
    )
  if (!match) return []
  const open = expectClose + 1 + match.index! + match[0].length - 1
  if (masked[open] !== '(') return []
  const close = closingParen(masked, open)
  if (close === -1) return []
  return splitTopLevel(masked.slice(open + 1, close))
}

/** Index of the `}` that matches the `{` at `open`, or -1. */
function matchingBrace(masked: string, open: number): number {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '{') depth++
    else if (masked[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * The blocks of the `test(...)` declarations in a spec, in source order.
 *
 * The distinction this buys is the difference between "declared inside one test" and "declared
 * at file level". A file-level helper is callable from EVERY test, so it must be expanded for
 * every test that calls it — otherwise a helper declared at the bottom of the file hides an
 * internal read behind a call the scanner never follows, which is a false green (the scanner's
 * highest risk). A declaration inside another test's block is out of scope here.
 */
function testBlocks(masked: string): { start: number; end: number }[] {
  const blocks: { start: number; end: number }[] = []
  for (const match of masked.matchAll(/(?<![.\w$])test\s*\(/g)) {
    const callStart = match.index ?? 0
    const open = masked.indexOf('(', callStart)
    if (open === -1) continue
    const callClose = closingParen(masked, open)
    if (callClose === -1) continue
    // `test('x', { timeout: 5000 }, async () => { … })` has an options object before the body.
    // Scan only the arguments region for `=> {` so the options `{` is never mistaken for the body.
    const args = masked.slice(open + 1, callClose)
    const arrow = /=>\s*\{/g
    let body = -1
    for (const hit of args.matchAll(arrow)) {
      body = open + 1 + hit.index! + hit[0].length - 1
      break
    }
    if (body === -1) {
      const firstBrace = masked.indexOf('{', open + 1)
      if (firstBrace !== -1 && firstBrace < callClose) body = firstBrace
    }
    const end = body === -1 ? callClose : matchingBrace(masked, body)
    if (end === -1) continue
    blocks.push({ start: callStart, end })
  }
  return blocks
}

/** All implementation-shaped values read by `expect` in one spec file. */
export function findInternalStateAssertions(source: string, filename: string): Finding[] {
  // Arrange steps are not part of any asserted value, so they are removed before the value graph
  // is built. The reported line numbers still come from the untouched source.
  const masked = maskNonCode(blankRanges(source, arrangeHookRanges(source)))
  const defs = collectDefinitions(masked)
  const blocks = testBlocks(masked)
  const ownerOf = (index: number): number =>
    blocks.findIndex((block) => index >= block.start && index <= block.end)
  const findings: Finding[] = []
  for (const start of callStarts(masked, /\bexpect\s*(?:\.\s*(?:poll|soft))?\s*\(/g)) {
    const open = masked.indexOf('(', start)
    const close = closingParen(masked, open)
    if (close === -1) continue
    const currentOwner = ownerOf(start)
    const inScope = (index: number): boolean => {
      const owner = ownerOf(index)
      // A file-level declaration is usable by every test.
      if (owner === -1) return true
      // A declaration inside another test is not reachable from here.
      if (owner !== currentOwner) return false
      // Inside this test: only a declaration that precedes the assertion can be referenced by it.
      return index < close
    }
    const scoped: Definitions = {
      consts: new Map(
        [...defs.consts]
          .map(
            ([name, list]) =>
              [name, list.filter((def) => !def.nested && inScope(def.index))] as const,
          )
          .filter(([, list]) => list.length > 0),
      ),
      functions: new Map(
        [...defs.functions]
          .map(([name, list]) => [name, list.filter((def) => inScope(def.index))] as const)
          .filter(([, list]) => list.length > 0),
      ),
      knownNames: defs.knownNames,
    }
    const { title, needsReview } = testTitleAt(source, masked, start)
    const args = [
      ...splitTopLevel(masked.slice(open + 1, close)),
      ...matcherArguments(masked, close),
    ]
    const seen = new Set<string>()
    for (const argument of args) {
      for (const expression of argumentExpressions(argument)) {
        const transit: string[] = []
        const expanded = resolveArgument(expression, scoped, transit)
        const classification = classifyArgument(expression, scoped)
        // One finding per expression: tokens are ordered specific → generic, so the first match is
        // the most informative one and the same value is never counted twice.
        let matched = INTERNAL_TOKENS.find(({ pattern }) => pattern.test(expanded))
        // The value may reach the internal read only through a helper body. Report the helper
        // body in that case: it carries the qualified chain an approval has to name, while the
        // expanded value alone would not.
        let reported = expanded
        if (!matched) {
          for (const body of transit) {
            const found = INTERNAL_TOKENS.find(({ pattern }) => pattern.test(body))
            if (!found) continue
            matched = found
            reported = body
            break
          }
        }
        if (classification !== 'unresolved' && !matched) continue
        const key = `${normalise(reported)}|${classification}`
        if (seen.has(key)) continue
        seen.add(key)
        findings.push({
          file: filename,
          testTitle: title,
          line: lineOf(source, start),
          expression: normalise(reported),
          token: matched?.token ?? 'needsReview',
          needsReview: needsReview || classification === 'unresolved',
        })
      }
    }
  }
  return findings
}

const normalise = (value: string): string => value.replace(/\s+/g, ' ').trim()

/** A target must be a whole qualified chain, never a fragment of a longer member path. */
export function targetMatches(expression: string, target: string): boolean {
  const actual = normalise(expression)
  const expected = normalise(target)
  if (!expected) return false
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![\\w$])${escaped}(?=[.([?;,)\\s]|$)`)
  return re.test(actual)
}

/** An assertion is allowed only as a full file + test title + qualified target match. */
export function isApprovedBoundary(
  finding: Finding,
  approvals: readonly ApprovedFinding[],
): boolean {
  if (finding.needsReview) return false
  return approvals.some(
    (approval) =>
      approval.file === finding.file &&
      approval.testTitle === finding.testTitle &&
      targetMatches(finding.expression, approval.target) &&
      approval.category.length > 0,
  )
}
