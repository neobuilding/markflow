import { describe, it, expect, vi } from 'vitest'
import hljs from 'highlight.js'
import { render, rewriteImageSrc, codeLangAttr } from './markdownPipeline'

const docId = 'doc-123'

describe('markdownPipeline — GFM', () => {
  it('renders task lists with checkboxes', () => {
    const { html } = render('- [ ] a\n- [x] b\n', docId)
    expect(html).toContain('type="checkbox"')
    expect(html).toContain('checked')
  })

  it('renders strikethrough as <s>', () => {
    const { html } = render('~~strike~~\n', docId)
    expect(html).toContain('<s>strike</s>')
  })

  it('renders tables', () => {
    const { html } = render('| a | b |\n|---|---|\n| 1 | 2 |\n', docId)
    // R6 (D-G): the top-level <table> now also carries data-line.
    expect(html).toContain('<table data-line="0">')
  })
})

describe('markdownPipeline — heading anchors', () => {
  // The four headings behind the reported bug, each with its hand-written TOC fragment. The
  // expected ids are literal (independent of the slug implementation) and mirror VS Code's
  // githubSlugifier output. A hand-written link resolves only if render-side id and click-side
  // fragment normalization land in the same space.
  it.each([
    ['第一部分：速查手册', '第一部分速查手册'],
    ['第二部分：诊断过程实录', '第二部分诊断过程实录'],
    ['第三部分：知识点循序渐进', '第三部分知识点循序渐进'],
    ['第四部分：命令总表与常见误区', '第四部分命令总表与常见误区'],
  ])('resolves the TOC link for "%s"', (heading, expectedId) => {
    const { html } = render(`## ${heading}\n\n[go](#${expectedId})\n`, docId)
    const headingId = html.match(/<h2[^>]*id="([^"]+)"/)?.[1]
    const href = html.match(/<a href="([^"]+)"/)?.[1]
    expect(headingId).toBe(expectedId)
    expect(href).toBeDefined()
    // Render-side check: the percent-encoded href decodes to the id the renderer produced.
    // Click-side slugify is locked separately in previewLinkNavigation.test.ts / headingSlug.test.ts.
    expect(decodeURIComponent(href!.slice(1))).toBe(headingId)
  })

  it('keeps underscores and strips punctuation so previously-working anchors do not regress', () => {
    const { html } = render('## foo_bar\n\n## Node.js\n', docId)
    expect(html).toContain('id="foo_bar"')
    expect(html).toContain('id="nodejs"')
  })

  it('gives duplicate headings unique ids', () => {
    const { html } = render('## Foo\n\n## Foo\n', docId)
    expect(html).toContain('id="foo"')
    expect(html).toContain('id="foo-1"')
  })
})

describe('markdownPipeline — local file links (ADR-0038 §3.1.3)', () => {
  it('emits an anchor with href for a file:/// target', () => {
    const { html } = render('[d](file:///C:/docs/note.md)\n', docId)
    expect(html).toContain('<a href="file:///C:/docs/note.md">d</a>')
  })

  it('emits an anchor with href for Windows drive paths', () => {
    expect(render('[d](C:/docs/note.md)\n', docId).html).toContain('href="C:/docs/note.md"')
    expect(render('[d](C:\\docs\\note.md)\n', docId).html).toContain('href="C:%5Cdocs%5Cnote.md"')
  })

  it('keeps refusing dangerous link destinations', () => {
    const { html } = render('[x](javascript:alert(1))\n[d](data:text/html,hi)\n', docId)
    expect(html).not.toContain('<a')
  })
})

describe('markdownPipeline — math (katex)', () => {
  it('renders inline $...$', () => {
    const { html } = render('Inline $E=mc^2$ end\n', docId)
    expect(html).toContain('class="katex"')
  })

  it('renders block $$...$$ as katex-display (not inside <p>)', () => {
    const { html } = render('Para\n\n$$x=1$$\n', docId)
    expect(html).toContain('katex-display')
    expect(html.indexOf('<p>Para</p>')).toBeLessThan(html.indexOf('katex-display'))
  })

  it('does not treat currency $ as math', () => {
    const { html } = render('It costs $5 and $10 today.\n', docId)
    expect(html).not.toContain('katex')
  })

  it('does not treat adjacent-digit currency $5…$10 as math', () => {
    const { html } = render('我买了苹果花了$5又买了橘子花了$10。\n', docId)
    expect(html).not.toContain('katex')
  })

  it('leaves brackets-delimited \\(E = mc^2\\) as plain text (not connected)', () => {
    const { html } = render('\\(E = mc^2\\)\n', docId)
    expect(html).not.toContain('katex')
    expect(html).toContain('(E = mc^2)')
  })

  it('renders $5^2 = 25$ as math', () => {
    const { html } = render('Inline $5^2 = 25$ end\n', docId)
    expect(html).toContain('class="katex"')
  })

  it('renders bmatrix matrix as math', () => {
    const { html } = render('$\\begin{bmatrix}a&b\\\\c&d\\end{bmatrix}$\n', docId)
    expect(html).toContain('class="katex"')
  })

  // Both spellings ship in the demo docs. The lone `=` line is exactly the shape a setext
  // heading parser misreads as an h1; texmath must consume the whole $$ block either way.
  const matrixWithLoneEquals = String.raw`\begin{bmatrix}
a & b \\
c & d
\end{bmatrix}
\begin{bmatrix}
x \\
y
\end{bmatrix}
=
\begin{bmatrix}
ax + by \\
cx + dy
\end{bmatrix}`
  const matrixWithJoinedEquals = String.raw`\begin{bmatrix}
a & b \\
c & d
\end{bmatrix}
\begin{bmatrix}
x \\
y
\end{bmatrix} = \begin{bmatrix}
ax + by \\
cx + dy
\end{bmatrix}`

  it.each([
    ['the = sits on its own line', matrixWithLoneEquals],
    ['the = is joined to the adjacent matrix', matrixWithJoinedEquals],
  ])('renders the three-matrix product as one display formula when %s', (_name, body) => {
    const { html } = render(`$$\n${body}\n$$\n`, docId)
    // MathML elements are a standard assertion target; KaTeX's internal HTML classes are not.
    expect(html.match(/katex-display/g) ?? []).toHaveLength(1)
    expect(html.match(/<mtable/g) ?? []).toHaveLength(3)
    expect(html.match(/<mo>=<\/mo>/g) ?? []).toHaveLength(1)
    expect(html).not.toContain('<h1')
  })

  it('does not render $x$ inside a fenced code block as math', () => {
    const { html } = render('```\n$x$\n```\n', docId)
    expect(html).not.toContain('katex')
  })

  it('does not render $x$ inside inline code as math', () => {
    const { html } = render('code `$x$` here\n', docId)
    expect(html).not.toContain('katex')
  })

  it('does not render inner-spaced $ E = mc^2 $ (leading/trailing space) as math', () => {
    const { html } = render('Inline $ E = mc^2 $ end\n', docId)
    expect(html).not.toContain('katex')
  })

  it('renders inline $$x=1$$ as display-mode math (math_inline_double)', () => {
    const { html } = render('Text $$x=1$$ more\n', docId)
    expect(html).toContain('katex-display')
  })
})

describe('markdownPipeline — mermaid slot extraction', () => {
  it('replaces ```mermaid with a placeholder and collects source', () => {
    const { html, mermaid } = render('```mermaid\nflowchart TD\nA-->B\n```\n', docId)
    expect(html).toContain('data-mermaid-slot="0"')
    expect(mermaid).toHaveLength(1)
    expect(mermaid[0].slot).toBe(0)
    expect(mermaid[0].code).toContain('flowchart TD')
    expect(typeof mermaid[0].hash).toBe('string')
    expect(mermaid[0].hash.length).toBeGreaterThan(0)
  })

  it('collects multiple mermaid blocks with distinct slots', () => {
    const src = '```mermaid\na\n```\n\n```mermaid\nb\n```\n'
    const { mermaid } = render(src, docId)
    expect(mermaid).toHaveLength(2)
    expect(mermaid[0].slot).toBe(0)
    expect(mermaid[1].slot).toBe(1)
  })
})

describe('markdownPipeline — GitHub alerts & containers', () => {
  it('renders > [!NOTE] as markdown-alert', () => {
    const { html } = render('> [!NOTE]\n> Hello\n', docId)
    expect(html).toContain('markdown-alert')
    expect(html).toContain('markdown-alert-note')
  })

  it('renders :::warning container as <div class="warning">', () => {
    const { html } = render(':::warning\nCareful\n:::\n', docId)
    // R6 (D-G): the top-level container <div> now also carries data-line; assert both
    // attributes regardless of renderer emission order.
    expect(html).toMatch(/<div(?=[^>]*class="warning")(?=[^>]*data-line="0")/)
  })
})

describe('markdownPipeline — syntax highlighting', () => {
  it('highlights a fenced code block with a known language', () => {
    const { html } = render('```js\nconst x = 1;\n```\n', docId)
    expect(html).toContain('class="hljs"')
  })

  it('auto-detects highlighting for a code block with an unknown language', () => {
    const { html } = render('```unknowndef\nconst x = 1;\n```\n', docId)
    expect(html).toContain('class="hljs"')
  })

  // the preview context menu reads the language from data-lang
  it('exposes the fence language as data-lang', () => {
    const { html } = render('```js\nconst x = 1;\n```\n', docId)
    expect(html).toContain('data-lang="js"')
  })

  it('omits data-lang when the fence carries no language', () => {
    const { html } = render('```\nconst x = 1;\n```\n', docId)
    expect(html).not.toContain('data-lang')
  })

  it('escapes a hostile fence language before it reaches the attribute', () => {
    // The info string is user-authored: without escaping it could break out of the
    // attribute and inject markup.
    expect(codeLangAttr('a" onload="x')).toBe(' data-lang="a&quot; onload=&quot;x"')
    expect(codeLangAttr('a<b>&c')).toBe(' data-lang="a&lt;b&gt;&amp;c"')
  })
})

describe('markdownPipeline — frontmatter', () => {
  it('strips YAML frontmatter from preview', () => {
    const { html } = render('---\ntitle: x\n---\n\n# Body\n', docId)
    expect(html).not.toContain('title: x')
    expect(html).toContain('<h1')
  })
})

describe('markdownPipeline — image rewrite (appdoc://)', () => {
  it('rewrites relative images to appdoc://<docId>/<rel>', () => {
    const { html } = render('![x](pic.png)\n', docId)
    expect(html).toContain('src="appdoc://doc-123/pic.png"')
  })

  it('leaves https: images untouched', () => {
    const { html } = render('![y](https://e.com/a.png)\n', docId)
    expect(html).toContain('src="https://e.com/a.png"')
  })

  it('leaves appdoc: images untouched', () => {
    const { html } = render('![z](appdoc://other/p.png)\n', docId)
    expect(html).toContain('src="appdoc://other/p.png"')
  })

  it('leaves data: images untouched', () => {
    const { html } = render('![d](data:image/png;base64,AAA)\n', docId)
    expect(html).toContain('src="data:image/png;base64,AAA"')
  })

  it('does NOT rewrite relative images when docId is null', () => {
    const { html } = render('![x](pic.png)\n', null)
    expect(html).toContain('src="pic.png"')
    expect(html).not.toContain('appdoc://')
  })
})

describe('markdownPipeline — remote image referrerpolicy (R4)', () => {
  it('adds referrerpolicy="no-referrer" to https images', () => {
    const { html } = render('![y](https://e.com/a.png)\n', docId)
    expect(html).toContain('referrerpolicy="no-referrer"')
    expect(html).toContain('src="https://e.com/a.png"')
  })

  it('adds referrerpolicy="no-referrer" to http images too', () => {
    const { html } = render('![y](http://e.com/a.png)\n', docId)
    expect(html).toContain('referrerpolicy="no-referrer"')
    expect(html).toContain('src="http://e.com/a.png"')
  })

  it('does not add referrerpolicy to a local (rewritten) image', () => {
    const { html } = render('![y](pic.png)\n', docId)
    expect(html).not.toContain('referrerpolicy')
    expect(html).toContain(`src="appdoc://${docId}/pic.png"`)
  })
})

describe('markdownPipeline — image with a missing/empty src', () => {
  it('renders an empty src unchanged and adds no referrerpolicy', () => {
    // `![x]()` yields an empty src: there is nothing to rewrite, and it is not remote,
    // so the token must be emitted untouched.
    const { html } = render('![x]()\n', docId)
    expect(html).toContain('src=""')
    expect(html).not.toContain('appdoc://')
    expect(html).not.toContain('referrerpolicy')
  })

  it('treats a null/undefined src as empty in the pure rewriter', () => {
    // Mirrors the `src ?? ''` fallbacks used by the image renderer rule when
    // attrGet('src') returns null (attribute absent).
    expect(rewriteImageSrc(null, docId)).toBe('')
    expect(rewriteImageSrc(undefined, docId)).toBe('')
    expect(rewriteImageSrc(null, null)).toBe('')
  })
})

describe('markdownPipeline — raw HTML passthrough', () => {
  it('passes raw HTML through to the sanitize step', () => {
    const { html } = render('<div onclick="x()">hi</div>\n', docId)
    expect(html).toContain('<div')
  })
})

describe('markdownPipeline — source-line mapping (R6 / D-G)', () => {
  it('tags each top-level block with its 0-based source line as data-line', () => {
    const md = ['# Title', '', 'A paragraph.', '', '- one', '- two', '', '> quote'].join('\n')
    const { html } = render(md, docId)
    expect(html).toMatch(/<h1[^>]*data-line="0"/)
    expect(html).toMatch(/<p[^>]*data-line="2"/)
    expect(html).toMatch(/<ul[^>]*data-line="4"/)
    expect(html).toMatch(/<blockquote[^>]*data-line="7"/)
    // exactly the 4 top-level blocks are tagged — nested list items / inner paragraphs are not
    expect((html.match(/data-line=/g) || []).length).toBe(4)
  })

  it('tags a fenced code block (pre) with its starting line', () => {
    const { html } = render('intro\n\n```js\nconst x = 1;\n```\n', docId)
    expect(html).toMatch(/<pre[^>]*data-line="2"/)
    // Exactly ONE data-line on the <pre>: the core ruler also sets the attr on the fence
    // token, but the fence renderer emits a raw string (never renderToken), so it must not
    // leak a duplicate. Guards against a double `data-line="2" data-line="2"`.
    const preTag = html.match(/<pre[^>]*>/)?.[0] ?? ''
    expect((preTag.match(/data-line=/g) || []).length).toBe(1)
  })

  it('tags a table and a custom container open as top-level blocks', () => {
    const md = ['| a | b |', '|---|---|', '| 1 | 2 |', '', ':::warning', 'Careful', ':::'].join(
      '\n',
    )
    const { html } = render(md, docId)
    expect(html).toMatch(/<table[^>]*data-line="0"/)
    // Order-independent: the table is at source line 0, the container at line 4.
    expect(html).toMatch(/<div(?=[^>]*class="warning")(?=[^>]*data-line="4")/)
  })

  it('keeps mermaid placeholder divs tagged with data-line too', () => {
    const { html } = render('```mermaid\nA-->B\n```\n', docId)
    const m = html.match(/<div[^>]*data-mermaid-slot="0"[^>]*>/)
    expect(m).toBeTruthy()
    expect(m![0]).toContain('data-line="0"')
  })

  it('does NOT tag nested list items or their inner paragraphs with data-line', () => {
    const { html } = render('- one\n  - nested\n', docId)
    // The outer <ul> is tagged; the <li> items and the inner <p> must not be.
    expect(html).toMatch(/<ul[^>]*data-line=/)
    expect(html).not.toMatch(/<li[^>]*data-line=/)
    expect(html).not.toMatch(/<p[^>]*data-line=/)
  })

  it('does NOT tag a fenced code block nested inside a container (only top-level blocks)', () => {
    const md = [':::warning', '```js', 'const x = 1;', '```', ':::'].join('\n')
    const { html } = render(md, docId)
    // The container <div> (top-level) carries data-line...
    expect(html).toMatch(/<div(?=[^>]*class="warning")(?=[^>]*data-line="0")/)
    // ...but the nested <pre> must NOT (it is not a level-0 block).
    expect(html).not.toMatch(/<pre[^>]*data-line=/)
  })
})

describe('markdownPipeline — rewriteImageSrc (pure)', () => {
  it('rewrites a relative src to appdoc://<docId>/<rel>', () => {
    expect(rewriteImageSrc('pic.png', 'doc-9')).toBe('appdoc://doc-9/pic.png')
  })

  it('strips a leading ./ from the relative path', () => {
    expect(rewriteImageSrc('./sub/pic.png', 'doc-9')).toBe('appdoc://doc-9/sub/pic.png')
  })

  it('leaves a null/undefined src as an empty relative (no rewrite)', () => {
    expect(rewriteImageSrc(null, 'doc-9')).toBe('')
    expect(rewriteImageSrc(undefined, 'doc-9')).toBe('')
  })

  it('leaves https: src untouched (caller adds referrerpolicy)', () => {
    expect(rewriteImageSrc('https://e.com/a.png', 'doc-9')).toBe('https://e.com/a.png')
  })

  it('leaves data:/appdoc: src untouched', () => {
    expect(rewriteImageSrc('data:image/png;base64,AAA', 'doc-9')).toBe('data:image/png;base64,AAA')
    expect(rewriteImageSrc('appdoc://other/p.png', 'doc-9')).toBe('appdoc://other/p.png')
  })

  it('does not rewrite relative images when docId is null', () => {
    expect(rewriteImageSrc('pic.png', null)).toBe('pic.png')
  })
})

describe('markdownPipeline — highlightAuto fallback', () => {
  it('degrades to escaped plain text when highlightAuto throws', () => {
    const spy = vi.spyOn(hljs, 'highlightAuto')
    spy.mockImplementation(() => {
      throw new Error('boom')
    })
    try {
      const { html } = render('```\nconst x = 1;\n```\n', docId)
      expect(html).toContain('class="hljs"')
      expect(html).toContain('const x = 1;')
    } finally {
      spy.mockRestore()
    }
  })
})
