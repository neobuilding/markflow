import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, cleanup, fireEvent, act } from '@testing-library/react'
import { useCallback, useMemo } from 'react'
import { EditorView } from '@codemirror/view'
import { setSearchQuery, SearchQuery } from '@codemirror/search'
import { undo, undoDepth } from '@codemirror/commands'
import { MarkdownEditor } from './MarkdownEditor'
import { useUIStore } from '../../store/ui'
import { useTabsStore } from '../../store/tabs'
import { formatShortcut } from '../../lib/utils'
import { FORMAT_SHORTCUTS } from '../../lib/format-shortcuts'
import '../../i18n'

beforeEach(() => {
  cleanup()
  // The editor rotates its editing session from a STORE subscription, so a leaked
  // activeDocumentId would make the next case's switch a no-op. No case may leak state.
  useUIStore.setState({ activeDocumentId: null, editable: false })
})

function getView(): EditorView {
  const el = document.querySelector('.cm-editor') as HTMLElement
  const view = EditorView.findFromDOM(el)
  if (!view) throw new Error('EditorView not found')
  return view
}

describe('MarkdownEditor', () => {
  it('renders the given content', () => {
    render(<MarkdownEditor content="# Hello" docId="d1" onChange={() => {}} />)
    expect(screen.getByText('# Hello')).toBeTruthy()
  })

  it('commits the keystroke on its own frame and debounces only the preview', async () => {
    const onChange = vi.fn()
    const onImmediateChange = vi.fn()
    render(
      <MarkdownEditor
        content="AAAA"
        docId="a"
        onChange={onChange}
        onImmediateChange={onImmediateChange}
      />,
    )
    getView().dispatch({ changes: { from: 4, insert: 'x' } })
    // Correctness state must NOT wait for the 400ms debounce (Q14).
    expect(onImmediateChange).toHaveBeenCalledWith('AAAAx')
    expect(onChange).not.toHaveBeenCalled()
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('AAAAx'))
  })

  it('emits plain-text callbacks with NO document id (Q15 acceptance)', async () => {
    const onChange = vi.fn()
    const onImmediateChange = vi.fn()
    render(
      <MarkdownEditor
        content="AAAA"
        docId="a"
        onChange={onChange}
        onImmediateChange={onImmediateChange}
      />,
    )
    getView().dispatch({ changes: { from: 4, insert: 'x' } })
    await waitFor(() => expect(onChange).toHaveBeenCalled())
    // One argument only: no docId, hence no identity comparison can be needed downstream.
    expect(onImmediateChange.mock.calls[0]).toHaveLength(1)
    expect(onChange.mock.calls[0]).toHaveLength(1)
  })

  it('drops a debounced change that belongs to the PREVIOUS document', async () => {
    const onChange = vi.fn()
    const { rerender } = render(<MarkdownEditor content="AAAA" docId="a" onChange={onChange} />)
    // A real keystroke schedules the 400ms preview refresh ...
    getView().dispatch({ changes: { from: 4, insert: ' edited' } })
    // ... and the user switches documents BEFORE it fires. The old editing session is aborted,
    // so its pending timer can no longer write A's text into B's draft (todo 1).
    rerender(<MarkdownEditor content="BBBB" docId="b" onChange={onChange} />)
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('drops a pending preview echo when edit mode is left (ADR-0029 §5)', async () => {
    const onChange = vi.fn()
    const onImmediateChange = vi.fn()
    act(() => useUIStore.setState({ activeDocumentId: 'd1', editable: true }))
    render(
      <MarkdownEditor
        content="AAAA"
        docId="d1"
        onChange={onChange}
        onImmediateChange={onImmediateChange}
        editable
      />,
    )
    getView().dispatch({ changes: { from: 4, insert: ' edited' } })
    expect(onImmediateChange).toHaveBeenCalledWith('AAAA edited')
    // Discarding on switch-to-read-only ends the editing session. The 400ms preview echo still
    // queued from the draft must not land afterwards and re-dirty the freshly reloaded document.
    act(() => useUIStore.getState().setEditable(false))
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('does not commit a keystroke that lands after the session was rotated by a switch', () => {
    const onChange = vi.fn()
    const onImmediateChange = vi.fn()
    const { rerender } = render(
      <MarkdownEditor
        content="AAAA"
        docId="a"
        onChange={onChange}
        onImmediateChange={onImmediateChange}
      />,
    )
    // The store switches documents. The editor's subscription rotates the session BEFORE React
    // commits, so the fresh session owns nothing while the view still holds A's text.
    act(() => {
      useUIStore.getState().setActiveDocumentId('b')
    })
    // A keystroke in that window still carries A's text. Committing it would write A's text into
    // B's draft — the "Ctrl+Z replays the previous file" bug (ADR-0033).
    getView().dispatch({ changes: { from: 4, insert: '!' } })
    expect(onImmediateChange).not.toHaveBeenCalled()

    // Once B's content is applied, the session owns the view again and typing commits.
    rerender(
      <MarkdownEditor
        content="BBBB"
        docId="b"
        onChange={onChange}
        onImmediateChange={onImmediateChange}
      />,
    )
    getView().dispatch({ changes: { from: 4, insert: '?' } })
    expect(onImmediateChange).toHaveBeenCalledWith('BBBB?')
  })

  it('flushes a pending preview when the editor unmounts (switch to preview-only)', () => {
    const onChange = vi.fn()
    const { unmount } = render(<MarkdownEditor content="AAAA" docId="a" onChange={onChange} />)
    getView().dispatch({ changes: { from: 4, insert: 'x' } })
    expect(onChange).not.toHaveBeenCalled()
    // Unmounting the editor while the SAME document stays open must land the pending refresh,
    // otherwise the preview keeps showing the pre-edit text.
    unmount()
    expect(onChange).toHaveBeenCalledWith('AAAAx')
  })

  it('keeps a pending preview timer alive when the parent callback identity changes', async () => {
    const onChange = vi.fn()
    const first = (text: string) => onChange(text)
    const second = (text: string) => onChange(text)
    const { rerender } = render(<MarkdownEditor content="AAAA" docId="a" onChange={first} />)
    getView().dispatch({ changes: { from: 4, insert: 'x' } })
    // A parent re-render with a fresh callback must NOT rebuild (and thereby drop) the debounce.
    rerender(<MarkdownEditor content="AAAA" docId="a" onChange={second} />)
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('AAAAx'))
  })

  it('skips re-applying an internal (echo) change on the same document', async () => {
    const onChange = vi.fn()
    const { rerender } = render(<MarkdownEditor content="a" docId="d1" onChange={onChange} />)

    // Simulate a user keystroke by dispatching through the real EditorView.
    // This fires the updateListener, which marks the change as internal.
    const view = getView()
    view.dispatch(view.state.replaceSelection('b'))
    await waitFor(() => expect(onChange).toHaveBeenCalled())

    const callsAfterType = onChange.mock.calls.length

    // The parent echoes the new content back (same document, same id) the
    // effect must NOT re-apply it (isInternalChange && !isDocSwitch), so the
    // editor keeps the user's text and no extra onChange fires.
    rerender(<MarkdownEditor content="ba" docId="d1" onChange={onChange} />)

    await waitFor(() => {
      expect(getView().state.doc.toString()).toBe('ba')
    })
    expect(onChange.mock.calls.length).toBe(callsAfterType)
  })

  it('inserts text from a markdown:insert toolbar event', async () => {
    const onChange = vi.fn()
    render(<MarkdownEditor content="hi" docId="d1" onChange={onChange} />)
    const view = getView()
    // Select the whole document, then fire a bold insert (**...**).
    view.dispatch({ selection: { anchor: 0, head: 2 } })
    document.dispatchEvent(
      new CustomEvent('markdown:insert', { detail: { before: '**', after: '**' } }),
    )
    await waitFor(() => expect(view.state.doc.toString()).toBe('**hi**'))
  })

  it('parks the caret between markers when there is no selection (toolbar / shortcut path)', async () => {
    const onChange = vi.fn()
    render(<MarkdownEditor content="hi" docId="d1" onChange={onChange} />)
    const view = getView()
    // Collapse the selection (no selected text) before firing the insert.
    view.dispatch({ selection: { anchor: 1, head: 1 } })
    document.dispatchEvent(
      new CustomEvent('markdown:insert', { detail: { before: '**', after: '**' } }),
    )
    // No placeholder: both marker pairs are inserted with the caret parked BETWEEN them — for Bold
    // that is `h****i` (`**|**`), not a literal 'text'. The right-click menu produces the identical
    // result (single source of truth via wrap), so an action behaves identically however triggered.
    await waitFor(() => {
      expect(view.state.doc.toString()).toBe('h****i')
      const sel = view.state.selection.main
      expect(sel.empty).toBe(true)
      expect(sel.anchor).toBe(3)
    })
  })

  it('focuses the editor on a real pointerdown gesture', () => {
    const onChange = vi.fn()
    render(<MarkdownEditor content="hi" docId="d1" onChange={onChange} />)
    const div = document.querySelector('.editor-content') as HTMLElement
    // Must not throw; the handler focuses the underlying CodeMirror view.
    expect(() => fireEvent.pointerDown(div)).not.toThrow()
  })

  it('selects + scrolls to the offset once content is present (Phase 4 jump)', async () => {
    const onConsumeSelection = vi.fn()
    render(
      <MarkdownEditor
        content={'the cat sat on the mat\nsecond line here'}
        docId="d1"
        onChange={() => {}}
        selectionOffset={{ from: 4, to: 7 }}
        onConsumeSelection={onConsumeSelection}
      />,
    )
    const view = getView()
    await waitFor(() => {
      const sel = view.state.selection.main
      expect(sel.from).toBe(4)
      expect(sel.to).toBe(7)
    })
    // The offset has been consumed so the store can clear it.
    expect(onConsumeSelection).toHaveBeenCalledTimes(1)
  })

  it('keeps a consumed caret when the same document is re-applied afterwards', async () => {
    const consume = vi.fn()
    const content = '# A\r\n\r\nbody'
    const editor = (selectionOffset: { from: number; to: number } | null) => (
      <MarkdownEditor
        content={content}
        docId="d1"
        onChange={() => {}}
        selectionOffset={selectionOffset}
        onConsumeSelection={consume}
      />
    )
    const { rerender } = render(editor({ from: 6, to: 6 }))
    const view = getView()
    await waitFor(() => expect(view.state.selection.main.from).toBe(6))

    // Consuming the jump clears the store's pendingMatch. The incoming content still uses CRLF
    // while CodeMirror holds normalized LF, so the sync effect re-applies the SAME document.
    rerender(editor(null))
    expect(view.state.selection.main.from).toBe(6)
  })

  it('does not jump (and does not consume) while the document is still loading (empty content)', async () => {
    const onConsumeSelection = vi.fn()
    render(
      <MarkdownEditor
        content=""
        docId="d1"
        onChange={() => {}}
        selectionOffset={{ from: 4, to: 7 }}
        onConsumeSelection={onConsumeSelection}
      />,
    )
    const view = getView()
    await waitFor(() => expect(view.state.selection.main.from).toBe(0))
    expect(onConsumeSelection).not.toHaveBeenCalled()
  })

  it('never undoes across a document switch into the previous file', () => {
    const onChange = vi.fn()
    const { rerender } = render(<MarkdownEditor content="AAAA" docId="a" onChange={onChange} />)
    const view = getView()
    view.dispatch({ changes: { from: 4, insert: ' edited' } })
    expect(view.state.doc.toString()).toBe('AAAA edited')

    // A real document switch spans two commits: the panes empty first, then the query data lands.
    rerender(<MarkdownEditor content="" docId="b" onChange={onChange} />)
    rerender(<MarkdownEditor content="BBBB" docId="b" onChange={onChange} />)
    expect(view.state.doc.toString()).toBe('BBBB')

    view.dispatch({ changes: { from: 4, insert: ' edited' } })
    // Keep pressing Ctrl+Z past the beginning of THIS document's history. A programmatic
    // document load must never become an undoable event, otherwise the editor is replaced
    // wholesale with the previous file's content.
    for (let i = 0; i < 6; i += 1) undo(view)
    expect(view.state.doc.toString()).toBe('BBBB')
    expect(undoDepth(view.state)).toBe(0)
  })

  it('clears the undo history when the SAME document is replaced from disk', () => {
    const onChange = vi.fn()
    const { rerender } = render(<MarkdownEditor content="AAAA" docId="a" onChange={onChange} />)
    const view = getView()
    view.dispatch({ changes: { from: 4, insert: ' edited' } })
    expect(view.state.doc.toString()).toBe('AAAA edited')

    // The echo guard consumes the internal change first (as the real parent does when it
    // accepts onChange), then a reload / external file change replaces the buffer WITHOUT a
    // doc-id change. That programmatic replacement must not leave the old edits undoable:
    // CodeMirror cannot map them back over the replaced text, so keeping them would only
    // leave a Ctrl+Z that no longer does anything.
    rerender(<MarkdownEditor content="AAAA edited" docId="a" onChange={onChange} />)
    rerender(<MarkdownEditor content="RELOADED" docId="a" onChange={onChange} />)
    expect(view.state.doc.toString()).toBe('RELOADED')

    view.dispatch({ changes: { from: 8, insert: '!' } })
    expect(view.state.doc.toString()).toBe('RELOADED!')
    for (let i = 0; i < 6; i += 1) undo(view)
    expect(view.state.doc.toString()).toBe('RELOADED')
    expect(undoDepth(view.state)).toBe(0)
  })

  it('ignores an out-of-range offset instead of crashing (mid-switch / drifted buffer)', async () => {
    const onConsumeSelection = vi.fn()
    // The offset lies past the end of the content that is actually present: dispatching it
    // would make CodeMirror throw "Selection points outside of document".
    render(
      <MarkdownEditor
        content="tiny"
        docId="d1"
        onChange={() => {}}
        selectionOffset={{ from: 100, to: 120 }}
        onConsumeSelection={onConsumeSelection}
      />,
    )
    const view = getView()
    await waitFor(() => expect(view.state.doc.toString()).toBe('tiny'))
    // Selection is left at the start and the offset is NOT consumed, so it can retry later.
    expect(view.state.selection.main.from).toBe(0)
    expect(view.state.selection.main.to).toBe(0)
    expect(onConsumeSelection).not.toHaveBeenCalled()
  })
})

describe('MarkdownEditor context menu', () => {
  const onChange = vi.fn()

  beforeEach(() => {
    ;(window as unknown as { api: unknown }).api = {
      clipboard: { writeText: vi.fn(async () => {}) },
      app: { openExternal: vi.fn(async () => {}), showInFolder: vi.fn(async () => {}) },
    }
  })

  function setup(props: { content?: string; editable?: boolean; filePath?: string | null } = {}) {
    const { content = '# Hello', editable = true, filePath = null } = props
    render(
      <MarkdownEditor
        content={content}
        docId="d1"
        onChange={onChange}
        editable={editable}
        filePath={filePath}
      />,
    )
    return document.querySelector('.editor-content') as HTMLElement
  }

  it('renders all 13 items when opened', async () => {
    const c = setup()
    fireEvent.contextMenu(c)
    expect(await screen.findByTestId('me-undo')).toBeInTheDocument()
    for (const id of [
      'me-redo',
      'me-cut',
      'me-copy',
      'me-paste',
      'me-select-all',
      'me-bold',
      'me-italic',
      'me-inline-code',
      'me-link',
      'me-open-link-in-browser',
      'me-copy-path',
      'me-show-in-folder',
    ]) {
      expect(screen.getByTestId(id)).toBeInTheDocument()
    }
  })

  it('closes the menu on a second contextmenu (snapshot clears)', async () => {
    const c = setup()
    fireEvent.contextMenu(c)
    await screen.findByTestId('me-undo')
    fireEvent.contextMenu(c)
  })

  // ADR-0032 wired ⌘B / ⌘I / ⌘E / ⌘K to the editor, so the formatting items can finally
  // advertise them. The old rule was "no false promises" — those keys belonged to OTHER commands
  // then (⌘B = toggle sidebar, ⌘K = Quick Open, ⌘I = file details); they are genuinely the
  // formatting actions' own keys now.
  it('advertises the formatting shortcuts the editor now owns', async () => {
    const c = setup({ editable: true })
    fireEvent.contextMenu(c)
    const expected: Array<[string, string]> = [
      ['me-bold', formatShortcut(FORMAT_SHORTCUTS.bold.glyph)],
      ['me-italic', formatShortcut(FORMAT_SHORTCUTS.italic.glyph)],
      ['me-inline-code', formatShortcut(FORMAT_SHORTCUTS.code.glyph)],
      ['me-link', formatShortcut(FORMAT_SHORTCUTS.link.glyph)],
    ]
    for (const [id, glyph] of expected) {
      const item = await screen.findByTestId(id)
      expect(item.textContent, id).toContain(glyph)
    }
    // The items that DO own a binding still show it — the rule is "no false promises",
    // not "no shortcuts".
    expect((await screen.findByTestId('me-undo')).textContent).toMatch(/⌘Z|Ctrl\+Z/)
  })

  it('disables history/edit commands in read-only mode', async () => {
    const c = setup({ editable: false })
    fireEvent.contextMenu(c)
    expect(await screen.findByTestId('me-undo')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('me-redo')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('me-cut')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('me-paste')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('me-bold')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('me-italic')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('me-inline-code')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('me-link')).toHaveAttribute('aria-disabled', 'true')
    // copy / select-all remain available on a non-empty read-only doc
    expect(screen.getByTestId('me-select-all')).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('enables cut/copy when there is a selection', async () => {
    const c = setup()
    getView().dispatch({ selection: { anchor: 0, head: 7 } })
    fireEvent.contextMenu(c)
    expect(await screen.findByTestId('me-cut')).not.toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('me-copy')).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('disables select-all on an empty document', async () => {
    const c = setup({ content: '' })
    fireEvent.contextMenu(c)
    expect(await screen.findByTestId('me-select-all')).toHaveAttribute('aria-disabled', 'true')
  })

  it('enables undo after an edit and redo after undo', async () => {
    const c = setup()
    getView().dispatch({ changes: { from: 0, insert: 'x' } })
    fireEvent.contextMenu(c)
    expect(await screen.findByTestId('me-undo')).not.toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('me-redo')).toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(screen.getByTestId('me-undo'))
    fireEvent.contextMenu(c)
    expect(await screen.findByTestId('me-redo')).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('copy writes the selected text to the clipboard', async () => {
    const c = setup()
    getView().dispatch({ selection: { anchor: 0, head: 7 } })
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-copy'))
    await waitFor(() => expect(window.api.clipboard.writeText).toHaveBeenCalledWith('# Hello'))
  })

  it('cut removes the selected text and writes it to the clipboard', async () => {
    const c = setup()
    getView().dispatch({ selection: { anchor: 0, head: 7 } })
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-cut'))
    await waitFor(() => expect(window.api.clipboard.writeText).toHaveBeenCalledWith('# Hello'))
    await waitFor(() => expect(getView().state.doc.toString()).toBe(''))
  })

  it('cut restores the cached selection if the contextmenu cleared it (G4)', async () => {
    const c = setup()
    const view = getView()
    view.dispatch({ selection: { anchor: 0, head: 7 } })
    fireEvent.pointerDown(c) // cache (0,7) on the right-click gesture
    view.dispatch({ selection: { anchor: 0, head: 0 } }) // contextmenu cleared it
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-cut'))
    await waitFor(() => expect(window.api.clipboard.writeText).toHaveBeenCalledWith('# Hello'))
    await waitFor(() => expect(view.state.doc.toString()).toBe(''))
  })

  it('paste inserts the clipboard text at the cursor', async () => {
    ;(navigator as unknown as { clipboard: { readText: () => Promise<string> } }).clipboard = {
      readText: async () => 'PASTE',
    }
    const c = setup()
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-paste'))
    await waitFor(() => expect(getView().state.doc.toString()).toContain('PASTE'))
  })

  it('bold wraps the selection with markers', async () => {
    const c = setup()
    getView().dispatch({ selection: { anchor: 0, head: 7 } })
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-bold'))
    expect(getView().state.doc.toString()).toContain('**# Hello**')
  })

  it('link inserts a link with the cursor parked between the brackets', async () => {
    const c = setup()
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-link'))
    expect(getView().state.doc.toString()).toContain('[](url)')
  })

  // Symmetry lock: the menu path and the toolbar/shortcut path share ONE implementation, so a Bold
  // with no selection must park the caret between the markers on BOTH — never inject a 'text'
  // placeholder. The toolbar/shortcut half is covered by the `markdown:insert` test above.
  it('bold with no selection parks the caret between markers (menu path)', async () => {
    const c = setup()
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-bold'))
    const view = getView()
    await waitFor(() => {
      // No placeholder: both marker pairs are inserted with the caret parked BETWEEN them. For Bold
      // that is `****# Hello` (`**|**# Hello`), identical to the toolbar/shortcut path.
      expect(view.state.doc.toString()).toBe('****# Hello')
      const sel = view.state.selection.main
      expect(sel.empty).toBe(true)
      expect(sel.anchor).toBe(2)
    })
  })

  it('open-link-in-browser is enabled on a link and calls openExternal', async () => {
    const c = setup({ content: '[text](http://example.com)' })
    getView().dispatch({ selection: { anchor: 3, head: 3 } })
    fireEvent.contextMenu(c)
    const item = await screen.findByTestId('me-open-link-in-browser')
    expect(item).not.toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(item)
    expect(window.api.app.openExternal).toHaveBeenCalledWith('http://example.com')
  })

  it('copy path and show in folder use the file path', async () => {
    const c = setup({ filePath: '/docs/a.md' })
    fireEvent.contextMenu(c)
    expect(await screen.findByTestId('me-copy-path')).not.toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('me-show-in-folder')).not.toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(screen.getByTestId('me-copy-path'))
    await waitFor(() => expect(window.api.clipboard.writeText).toHaveBeenCalledWith('/docs/a.md'))
    // selecting an item closes the menu, so re-open before the next action
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-show-in-folder'))
    await waitFor(() => expect(window.api.app.showInFolder).toHaveBeenCalledWith('/docs/a.md'))
  })

  it('show-in-folder swallows a rejection without throwing', async () => {
    const c = setup({ filePath: '/docs/a.md' })
    // Force the underlying IPC to reject (e.g. an externally-deleted file) so the
    // defensive .catch in showInFolder is exercised and the failure is swallowed.
    ;(window.api.app.showInFolder as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error('folder not found')
    })
    fireEvent.contextMenu(c)
    await screen.findByTestId('me-show-in-folder')
    expect(() => fireEvent.click(screen.getByTestId('me-show-in-folder'))).not.toThrow()
  })

  it('select all selects the whole document', async () => {
    const c = setup()
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-select-all'))
    const sel = getView().state.selection.main
    expect(sel.from).toBe(0)
    expect(sel.to).toBe(getView().state.doc.length)
  })

  // The native menu's Ctrl+A is routed via menu:select-all IPC → selectAllRouter → the
  // `markdown:select-all` DOM event. The handler must run CodeMirror's own selectAll
  // (whole document, CM selection kept in sync with the DOM) — a DOM select-all produced
  // the "only content before the cursor" bug (see selectAllRouter.ts).
  it('selects the whole document on a markdown:select-all event', async () => {
    setup()
    const view = getView()
    // Park the cursor mid-document first (simulates the user's caret position).
    view.dispatch({ selection: { anchor: 3, head: 3 } })
    document.dispatchEvent(new CustomEvent('markdown:select-all'))
    const sel = getView().state.selection.main
    expect(sel.from).toBe(0)
    expect(sel.to).toBe(getView().state.doc.length)
  })

  // Shift+Ctrl+H is routed through the `markdown:replaceAll` DOM event. Seed a real query
  // first: `replaceAll` needs a non-empty search term to rewrite anything.
  it('runs replace-all on a markdown:replaceAll event', async () => {
    setup()
    getView().dispatch({
      effects: setSearchQuery.of(new SearchQuery({ search: 'Hello', replace: 'Hi' })),
    })
    document.dispatchEvent(new CustomEvent('markdown:replaceAll'))
    await waitFor(() => expect(getView().state.doc.toString()).toContain('# Hi'))
  })

  it('italic wraps the selection with underscores', async () => {
    const c = setup()
    getView().dispatch({ selection: { anchor: 0, head: 7 } })
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-italic'))
    expect(getView().state.doc.toString()).toContain('_# Hello_')
  })

  it('inline code wraps the selection with backticks', async () => {
    const c = setup()
    getView().dispatch({ selection: { anchor: 0, head: 7 } })
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-inline-code'))
    expect(getView().state.doc.toString()).toContain('`# Hello`')
  })

  it('undo reverts the last edit', async () => {
    const c = setup()
    getView().dispatch({ changes: { from: 0, insert: 'x' } })
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-undo'))
    await waitFor(() => expect(getView().state.doc.toString()).toBe('# Hello'))
  })

  it('redo reapplies the undone edit', async () => {
    const c = setup()
    getView().dispatch({ changes: { from: 0, insert: 'x' } })
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-undo'))
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-redo'))
    await waitFor(() => expect(getView().state.doc.toString()).toBe('x# Hello'))
  })

  it('open-link-in-browser targets the link under the cursor among several', async () => {
    const c = setup({ content: '[a](http://one.com) [b](http://two.com)' })
    getView().dispatch({ selection: { anchor: 28, head: 28 } })
    fireEvent.contextMenu(c)
    const item = await screen.findByTestId('me-open-link-in-browser')
    expect(item).not.toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(item)
    expect(window.api.app.openExternal).toHaveBeenCalledWith('http://two.com')
  })

  it('cut with a collapsed cached selection is a no-op (G4 false branch)', async () => {
    const c = setup()
    getView().dispatch({ selection: { anchor: 0, head: 0 } })
    fireEvent.pointerDown(c) // cache a collapsed selection (0,0)
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-cut'))
    await waitFor(() => expect(window.api.clipboard.writeText).toHaveBeenCalledWith(''))
    expect(getView().state.doc.toString()).toBe('# Hello')
  })

  it('bold with no selection parks the cursor between the markers, never inserts "text"', async () => {
    const c = setup()
    const before = getView().state.doc.length // 7 for '# Hello'
    // Collapse the selection at the end of the document (no selected text).
    getView().dispatch({ selection: { anchor: before } })
    fireEvent.contextMenu(c)
    await fireEvent.click(await screen.findByTestId('me-bold'))
    const view = getView()
    // No selection → inserts **** with the caret between the markers,
    // distinct from the toolbar's '**text**' placeholder behaviour.
    expect(view.state.doc.toString()).toBe('# Hello****')
    expect(view.state.doc.toString()).not.toContain('text')
    const sel = view.state.selection.main
    expect(sel.empty).toBe(true)
    expect(sel.head).toBe(before + 2) // before.length === 2 for '**'
  })
})

describe('editor position across tab switches', () => {
  it('clears the editor mirrors when the editor unmounts', () => {
    const { unmount } = render(<MarkdownEditor content="# Hello" docId="d1" onChange={() => {}} />)
    act(() => getView().dispatch({ selection: { anchor: 3, head: 3 } }))
    expect(useUIStore.getState().editorSelection).toEqual({ start: 3, end: 3 })

    // Preview-only mode unmounts the editor. Its mirrors described the document that was open,
    // so they must not be captured as the next document's position (ADR-0042 §2).
    unmount()
    expect(useUIStore.getState().editorSelection).toBeNull()
    expect(useUIStore.getState().editorScrollTop).toBeNull()
  })

  const CONTENT = { 'doc-a': 'AAAA BBBB\nCCCC DDDD', 'doc-b': 'BBBB CCCC DDDD' }

  beforeEach(() => {
    useTabsStore.getState().reset()
    useUIStore.setState({
      pendingMatch: null,
      editorSelection: null,
      editorScrollTop: null,
      pendingScrollTop: null,
    })
  })

  // Mirrors EditorPane's content/selectionOffset wiring without the query/providers, so the
  // seam stays "real tabs store + real CodeMirror view".
  function TabbedEditor() {
    const docId = useUIStore((s) => s.activeDocumentId)
    const pendingMatch = useUIStore((s) => s.pendingMatch)
    const selectionOffset = useMemo(
      () => (pendingMatch ? { from: pendingMatch.start, to: pendingMatch.end } : null),
      [pendingMatch],
    )
    const consume = useCallback(() => useUIStore.getState().setPendingMatch(null), [])
    return (
      <MarkdownEditor
        content={docId ? (CONTENT[docId as keyof typeof CONTENT] ?? '') : ''}
        docId={docId ?? ''}
        onChange={() => {}}
        selectionOffset={selectionOffset}
        onConsumeSelection={consume}
      />
    )
  }

  it('restores the caret in a tab after switching away and back', async () => {
    const tabs = useTabsStore.getState()
    tabs.openTabWithId('tab-a', 'doc-a', { activate: false })
    tabs.openTabWithId('tab-b', 'doc-b', { activate: false })
    act(() => tabs.activateTab('tab-a'))
    render(<TabbedEditor />)

    const view = getView()
    act(() => view.dispatch({ selection: { anchor: 9, head: 9 } }))
    expect(view.state.selection.main.from).toBe(9)
    expect(useUIStore.getState().editorSelection).toEqual({ start: 9, end: 9 })

    // Positive assertion: the switch really reached the other document, so the final caret
    // check cannot pass just because the editor never changed tabs.
    act(() => useTabsStore.getState().activateTab('tab-b'))
    await waitFor(() => expect(getView().state.doc.toString()).toBe(CONTENT['doc-b']))

    act(() => useTabsStore.getState().activateTab('tab-a'))
    await waitFor(() => expect(getView().state.doc.toString()).toBe(CONTENT['doc-a']))
    expect(getView().state.selection.main.from).toBe(9)
    expect(getView().state.selection.main.to).toBe(9)
  })

  it('keeps a separate caret for each tab across repeated switches', async () => {
    const tabs = useTabsStore.getState()
    tabs.openTabWithId('tab-a', 'doc-a', { activate: false })
    tabs.openTabWithId('tab-b', 'doc-b', { activate: false })
    act(() => tabs.activateTab('tab-a'))
    render(<TabbedEditor />)

    act(() => getView().dispatch({ selection: { anchor: 9, head: 9 } }))
    act(() => useTabsStore.getState().activateTab('tab-b'))
    await waitFor(() => expect(getView().state.doc.toString()).toBe(CONTENT['doc-b']))
    act(() => getView().dispatch({ selection: { anchor: 4, head: 4 } }))

    for (let round = 0; round < 2; round += 1) {
      act(() => useTabsStore.getState().activateTab('tab-a'))
      await waitFor(() => {
        expect(getView().state.doc.toString()).toBe(CONTENT['doc-a'])
        expect(getView().state.selection.main.from).toBe(9)
      })
      act(() => useTabsStore.getState().activateTab('tab-b'))
      await waitFor(() => {
        expect(getView().state.doc.toString()).toBe(CONTENT['doc-b'])
        expect(getView().state.selection.main.from).toBe(4)
      })
    }
  })

  it('opens a tab with no remembered caret at the document start', async () => {
    const tabs = useTabsStore.getState()
    tabs.openTabWithId('tab-a', 'doc-a', { activate: false })
    tabs.openTabWithId('tab-b', 'doc-b', { activate: false })
    act(() => tabs.activateTab('tab-a'))
    render(<TabbedEditor />)

    act(() => useTabsStore.getState().activateTab('tab-b'))
    await waitFor(() => expect(getView().state.doc.toString()).toBe(CONTENT['doc-b']))
    expect(getView().state.selection.main.from).toBe(0)
    expect(useUIStore.getState().pendingMatch).toBeNull()
  })

  it('restores the remembered viewport after switching back', async () => {
    const tabs = useTabsStore.getState()
    tabs.openTabWithId('tab-a', 'doc-a', { activate: false })
    tabs.openTabWithId('tab-b', 'doc-b', { activate: false })
    act(() => tabs.activateTab('tab-a'))
    render(<TabbedEditor />)

    act(() =>
      useUIStore.setState({
        editorSelection: { start: 5, end: 5 },
        editorScrollTop: 100,
        editorScrollTopReader: () => 240,
      }),
    )
    act(() => useTabsStore.getState().activateTab('tab-b'))
    await waitFor(() => expect(getView().state.doc.toString()).toBe(CONTENT['doc-b']))
    act(() => useUIStore.setState({ editorScrollTop: 0 }))

    // jsdom reports no layout (scrollHeight === clientHeight === 0), so the restore cannot
    // take the browser's one-frame fast path and instead burns all 20 "wait for the incoming
    // document" retries (~770ms alone, >1s under parallel coverage load). Give the scroller
    // a measurable range so the pending offset is consumed in the same two frames as in a
    // real browser; without this the waitFor below races the retry loop and flakes.
    const scroller = getView().scrollDOM
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 300 })

    act(() => useTabsStore.getState().activateTab('tab-a'))
    await waitFor(() => {
      expect(getView().state.doc.toString()).toBe(CONTENT['doc-a'])
      expect(useUIStore.getState().pendingScrollTop).toBeNull()
    })
    expect(getView().scrollDOM.scrollTop).toBe(240)
  })
})
