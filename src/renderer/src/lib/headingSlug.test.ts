import { describe, it, expect } from 'vitest'
import { slugifyHeading, normalizeHeadingFragment } from './headingSlug'

// Expected values are the published github-slugger@2.0.0 output (the rule VS Code also copies),
// not recomputed from the implementation. An independent source of truth lets these cases catch
// a drift in the slug rule.
describe('slugifyHeading', () => {
  it('keeps CJK letters and strips the fullwidth colon (reported bug)', () => {
    expect(slugifyHeading('第一部分：速查手册')).toBe('第一部分速查手册')
  })

  it('lowercases ASCII and strips ASCII punctuation', () => {
    expect(slugifyHeading('Hello, World!')).toBe('hello-world')
  })

  it('keeps underscores and hyphens so pre-existing anchors do not regress', () => {
    expect(slugifyHeading('foo_bar')).toBe('foo_bar')
    expect(slugifyHeading('A_B-C')).toBe('a_b-c')
  })

  it('replaces each whitespace character with its own hyphen', () => {
    expect(slugifyHeading('A  B')).toBe('a--b')
    expect(slugifyHeading('  padded  ')).toBe('padded')
  })

  it('strips a trailing period so #node.js links resolve to the nodejs heading', () => {
    expect(slugifyHeading('Node.js')).toBe('nodejs')
  })

  it('maps a colon-free fragment to the heading that keeps the fullwidth colon', () => {
    // The hand-written TOC drops U+FF1A from the fragment while the heading text keeps it.
    expect(slugifyHeading('第二部分：诊断过程实录')).toBe('第二部分诊断过程实录')
    expect(slugifyHeading('第二部分诊断过程实录')).toBe('第二部分诊断过程实录')
  })

  it('normalizes a hand-written fragment case-insensitively', () => {
    expect(slugifyHeading('Foo_Bar')).toBe('foo_bar')
  })

  // The shipped examples/demo.*.md TOCs are committed with hand-written fragments — they are a
  // contract: each `[text](#anchor)` must resolve to the `## heading` it points at. Pairs below
  // are copied from those files (EN and zh-CN share the structure). A slug drift breaks every
  // demo TOC link, so lock the full set rather than a sample.
  it.each([
    ['Markdown Feature Demo', 'markdown-feature-demo'],
    ['Markdown 功能演示', 'markdown-功能演示'],
    ['📊 Table support', '-table-support'],
    ['📊 表格支持', '-表格支持'],
    ['✅ Task lists', '-task-lists'],
    ['✅ 任务列表', '-任务列表'],
    ['📐 Math', '-math'],
    ['📐 数学公式', '-数学公式'],
    ['🔷 Mermaid flowchart', '-mermaid-flowchart'],
    ['🔷 Mermaid 流程图', '-mermaid-流程图'],
    ['🔷 Mermaid sequence diagram', '-mermaid-sequence-diagram'],
    ['🔷 Mermaid 时序图', '-mermaid-时序图'],
    ['🔷 Mermaid gantt', '-mermaid-gantt'],
    ['🔷 Mermaid 甘特图', '-mermaid-甘特图'],
    ['🔷 Mermaid pie', '-mermaid-pie'],
    ['🔷 Mermaid 饼图', '-mermaid-饼图'],
    ['💻 Code highlight demo', '-code-highlight-demo'],
    ['💻 代码高亮演示', '-代码高亮演示'],
    ['Python', 'python'],
    ['JavaScript', 'javascript'],
    ['SQL', 'sql'],
    ['Shell', 'shell'],
    ['📝 Blockquotes', '-blockquotes'],
    ['📝 引用块', '-引用块'],
    ['Multi-level nested quotes', 'multi-level-nested-quotes'],
    ['多层嵌套引用', '多层嵌套引用'],
    ['🎯 Admonitions', '-admonitions'],
    ['🎯 提示块（Admonitions）', '-提示块admonitions'],
    ['📋 Definition lists', '-definition-lists'],
    ['📋 定义列表', '-定义列表'],
    ['🔗 Abbreviation support', '-abbreviation-support'],
    ['🔗 缩写支持', '-缩写支持'],
    ['📸 Images', '-images'],
    ['📸 图片', '-图片'],
    ['Happy Coding! 🎉', 'happy-coding-'],
  ])('resolves the shipped demo TOC link for "%s"', (heading, anchor) => {
    expect(slugifyHeading(heading)).toBe(anchor)
  })

  // github-slugger semantics that a hand-written `[\p{L}\p{N}\s_-]` whitelist misses. Expected
  // values are the official package output (code-point verified against github-slugger@2.0.0).
  // These are the RED cases for adopting the shared dependency: they fail with the local regex.
  // Note: slug() preserves combining marks as-is ( decomposed `cafe\u0301` stays decomposed ) —
  // it does NOT NFC-normalize; the point is that the mark is not dropped like the local regex did.
  it('keeps combining marks, strips fullwidth space and tab (github-slugger semantics)', () => {
    expect(slugifyHeading('cafe\u0301')).toBe('cafe\u0301')
    expect(slugifyHeading('中文　标题')).toBe('中文标题')
    expect(slugifyHeading('x\ty')).toBe('xy')
  })
})

describe('normalizeHeadingFragment', () => {
  it('decodes a percent-encoded fragment then slugifies it to the heading id', () => {
    // The href reaches the DOM percent-encoded (markdown-it); the heading id is the raw slug.
    expect(normalizeHeadingFragment(encodeURIComponent('第一部分：速查手册'))).toBe(
      '第一部分速查手册',
    )
    expect(normalizeHeadingFragment('Foo_Bar')).toBe('foo_bar')
  })

  it('leaves a malformed percent escape untouched instead of throwing or mutating it', () => {
    // Preserves resolvePreviewLink's malformed-escape contract: it cannot match a real id anyway.
    expect(normalizeHeadingFragment('%E0%A4%A')).toBe('%E0%A4%A')
  })
})
