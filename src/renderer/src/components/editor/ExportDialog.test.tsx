import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { ExportDialog } from './ExportDialog'
import { DIALOG_DEFAULT_CSS, defaultDialogRect } from '../../lib/exportDialogGeometry'
import { useUIStore } from '../../store/ui'
import type { Document } from '../../types'

import '../../i18n'

const doc: Document = {
  id: 'a',
  title: 'My Note',
  folderPath: '/docs',
  content: '# hi',
  filePath: '/docs/a.md',
  encoding: 'utf-8',

  encodingConfidence: 1,
  createdAt: 1,
  updatedAt: 1,
  wordCount: 1,
}

const exportDocument = vi.fn(async () => {})
const getExportHtml = vi.fn<() => string | null>(() => '<h1>hi</h1>')
// C20 ⑨: the preview renders the export's parts; the fake carries one recognisable marker per
// part so the test can tell "the export's own stylesheet" from "the app's styling".
const buildExportParts = vi.fn(async (opts: { theme: 'light' | 'dark' }) => ({
  theme: opts.theme,
  lang: 'en',
  body: '<h1>hi</h1>',
  css: '.markdown-body{color:#111111}',
  fontCss: '@font-face{font-family:Probe;src:url(data:font/woff;base64,AA)}',
  rootVars: '  --md-pre-bg: #edf2f9;',
  containerCss: 'padding:24px;',
  printCss: '@media print{.markdown-body hr{display:block}}',
}))

vi.mock('../../hooks/useDocuments', () => ({
  // Mirror the real hook: no active document means no data. This keeps the
  // "no document open" branch of the default-path effect reachable in tests.
  // `__mockDocument` lets a case supply a DIFFERENT document object without changing the
  // active id, so the geometry-reset scope can be exercised with a fresh reference.
  useDocument: (id: string | null) => ({
    data: id ? ((globalThis as any).__mockDocument ?? doc) : undefined,
  }),
}))
vi.mock('../../lib/export', () => ({
  exportDocument: (...a: unknown[]) => (globalThis as any).__exportDocument(...a),
  resolveTheme: (choice: string, ui: string) => (choice === 'current' ? ui : choice),
  // C20 ⑨: the export preview renders the export's own parts in a shadow root.
  buildExportParts: (...a: unknown[]) => (globalThis as any).__buildExportParts(...a),
}))
vi.mock('../../lib/exportStore', () => ({
  getExportHtml: () => (globalThis as any).__getExportHtml(),
  setExportHtml: () => {},
  setExportContent: () => {},
  // ADR 0019: the export dialog bakes every diagram before writing, so it also reads the
  // stashed mermaid sources.
  getExportMermaidSlots: () => (globalThis as any).__getExportMermaidSlots?.() ?? [],
  setExportMermaidSlots: () => {},
}))

beforeEach(() => {
  ;(globalThis as any).__exportDocument = exportDocument
  ;(globalThis as any).__getExportHtml = getExportHtml
  ;(globalThis as any).__buildExportParts = buildExportParts
  useUIStore.getState().setExportOpen(false)
  useUIStore.getState().setActiveDocumentId('a')
  useUIStore.getState().setTheme('light')
  useUIStore.getState().setExporting(false)
  // C20 add ⑦: the export cache's readiness is mirrored in the store; the "ready" case is the
  // default for the existing assertions (the not-ready path has its own test below).
  useUIStore.getState().setExportReady(true)
  ;(globalThis as any).__mockDocument = doc
  ;(window as unknown as { api: unknown }).api = {
    dialog: { saveHtmlFile: vi.fn(async () => '/out.html') },
    documents: {
      stat: vi.fn(async () => ({ exists: false })),
      watch: vi.fn(async () => {}),
      unwatch: vi.fn(async () => {}),
    },
  }
  exportDocument.mockReset()
  getExportHtml.mockReturnValue('<h1>hi</h1>')
})

afterEach(() => {
  cleanup()
  delete (globalThis as any).__mockDocument
})

describe('ExportDialog', () => {
  it('renders nothing when closed', () => {
    const { container } = render(<ExportDialog />)
    expect(container.firstChild).toBeNull()
  })

  it('shows the export controls when open', async () => {
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    expect(await screen.findByText('Export as HTML')).toBeInTheDocument()
    expect(screen.getByText('Theme')).toBeInTheDocument()
    expect(screen.getByText(/Inline images/i)).toBeInTheDocument()
  })

  it("renders the export preview in a shadow root with the export's styles (C20 ⑨)", async () => {
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    const host = await screen.findByTestId('export-preview')
    await waitFor(() => expect(host.shadowRoot?.querySelector('.markdown-body')).not.toBeNull())
    const root = host.shadowRoot!
    // The preview must show the export's styling, not the app's: the export's sheet is inlined
    // into the shadow root.
    expect(root.querySelector('style')?.textContent).toContain('.markdown-body{color:#111111}')
    // S1: a shadow root does not register fonts, so the @font-face rules must live in the HOST
    // document instead.
    expect(document.getElementById('markflow-export-preview-fonts')?.textContent).toContain(
      '@font-face',
    )
    // S2: `body` does not match inside a shadow root, so the container declarations are applied
    // to the preview container.
    expect(root.querySelector('.export-preview-container')).not.toBeNull()
  })

  it('the theme select comes from the shared Select primitive (one focus ring, 36px)', async () => {
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    const select = await screen.findByRole('combobox')
    expect(select.className).toContain('focus-ring')
    expect(select.className).toContain('h-9')
    // The hand-rolled 1px ring this used to carry.
    expect(select.className).not.toContain('focus:ring-1')
  })

  it('re-renders the preview when the theme choice changes (C20 ⑨)', async () => {
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    const host = await screen.findByTestId('export-preview')
    await waitFor(() => expect(host.shadowRoot?.querySelector('.markdown-body')).not.toBeNull())
    expect(host.shadowRoot!.querySelector('.markdown-body')!.getAttribute('data-theme')).toBe(
      'light',
    )
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'dark' } })
    await waitFor(() =>
      expect(host.shadowRoot!.querySelector('.markdown-body')!.getAttribute('data-theme')).toBe(
        'dark',
      ),
    )
  })

  it('runs the export when confirm is clicked', async () => {
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    // wait for the default target path to be populated by the open effect
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    const exportBtn = screen.getByRole('button', { name: 'Export' })
    fireEvent.click(exportBtn)
    await waitFor(() => expect(exportDocument).toHaveBeenCalled())
    expect(useUIStore.getState().exportOpen).toBe(false)
  })

  it('disables the export button while the document is still rendering (C20 补 ⑦ / E12)', async () => {
    // The export cache still holds the PREVIOUS document's HTML during a switch or a pending
    // parse, so the button must be disabled (and say so) instead of writing the wrong file.
    useUIStore.getState().setExportReady(false)
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    const exportBtn = screen.getByRole('button', { name: 'Preparing…' })
    expect(exportBtn).toBeDisabled()
    expect(exportDocument).not.toHaveBeenCalled()
  })

  it('enables the export button once the document has rendered', async () => {
    useUIStore.getState().setExportReady(true)
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled()
  })

  it('prompts for overwrite when the target already exists', async () => {
    ;(
      window as unknown as {
        api: {
          dialog: { saveHtmlFile: (path?: string) => Promise<string> }
          documents: {
            stat: () => Promise<{ exists: boolean }>
            watch: () => Promise<void>
            unwatch: () => Promise<void>
          }
        }
      }
    ).api = {
      dialog: { saveHtmlFile: vi.fn(async () => '/out.html') },
      documents: {
        stat: vi.fn(async () => ({ exists: true })),
        watch: vi.fn(async () => {}),
        unwatch: vi.fn(async () => {}),
      },
    }
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    const exportBtn = screen.getByRole('button', { name: 'Export' })
    fireEvent.click(exportBtn)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Overwrite' })).toBeInTheDocument(),
    )
    // choose overwrite
    fireEvent.click(screen.getByRole('button', { name: 'Overwrite' }))
    await waitFor(() =>
      expect(exportDocument).toHaveBeenCalledWith(expect.objectContaining({ overwrite: true })),
    )
  })

  it('switches the theme choice', async () => {
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'dark' } })
    expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument()
  })

  it('toggles inline images', async () => {
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    const checkbox = screen.getByRole('checkbox')
    expect(checkbox).toBeChecked()
    fireEvent.click(checkbox)
    expect(checkbox).not.toBeChecked()
  })

  it('picks a path when none is selected, then exports', async () => {
    useUIStore.getState().setActiveDocumentId(null)
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    // Let the open effect settle first: with no active document it leaves
    // targetPath null, so the click below goes through the picker instead of
    // racing the deferred default-path assignment.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    const exportBtn = screen.getByRole('button', { name: 'Export' })
    // First click only picks the path (handleConfirm returns early when targetPath is null);
    // the second click performs the actual export.
    fireEvent.click(exportBtn)
    await waitFor(() => expect(screen.getByDisplayValue('/out.html')).toBeInTheDocument())
    fireEvent.click(exportBtn)
    await waitFor(() => expect(exportDocument).toHaveBeenCalled())
  })

  it('shows an error when export fails', async () => {
    exportDocument.mockRejectedValueOnce(new Error('boom'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    await waitFor(() => expect(screen.getByText(/failed/i)).toBeInTheDocument())
    errorSpy.mockRestore()
  })

  it('exports when stat read fails (treated as not exists)', async () => {
    ;(
      window as unknown as {
        api: {
          dialog: { saveHtmlFile: (path?: string) => Promise<string> }
          documents: {
            stat: () => Promise<{ exists: boolean }>
            watch: () => Promise<void>
            unwatch: () => Promise<void>
          }
        }
      }
    ).api = {
      dialog: { saveHtmlFile: vi.fn(async () => '/out.html') },
      documents: {
        stat: vi.fn(async () => {
          throw new Error('no')
        }),
        watch: vi.fn(async () => {}),
        unwatch: vi.fn(async () => {}),
      },
    }
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    await waitFor(() => expect(exportDocument).toHaveBeenCalled())
  })

  it('builds a default path from the title when there is no file path', async () => {
    const original = doc.filePath
    doc.filePath = ''
    try {
      useUIStore.getState().setExportOpen(true)
      render(<ExportDialog />)
      // defaultHtmlPath falls back to `${title}.html` when docPath is empty.
      await waitFor(() => expect(screen.getByDisplayValue('My Note.html')).toBeInTheDocument())
    } finally {
      doc.filePath = original
    }
  })

  it('cancels the export from the main dialog', async () => {
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(useUIStore.getState().exportOpen).toBe(false)
  })

  it('cancels the overwrite prompt without exporting', async () => {
    ;(
      window as unknown as {
        api: {
          dialog: { saveHtmlFile: (path?: string) => Promise<string> }
          documents: {
            stat: () => Promise<{ exists: boolean }>
            watch: () => Promise<void>
            unwatch: () => Promise<void>
          }
        }
      }
    ).api = {
      dialog: { saveHtmlFile: vi.fn(async () => '/out.html') },
      documents: {
        stat: vi.fn(async () => ({ exists: true })),
        watch: vi.fn(async () => {}),
        unwatch: vi.fn(async () => {}),
      },
    }
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Overwrite' })).toBeInTheDocument(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    // Cancelling the overwrite prompt keeps the dialog open and does not export.
    expect(exportDocument).not.toHaveBeenCalled()
    expect(useUIStore.getState().exportOpen).toBe(true)
  })

  it('ignores an unwatch failure during export', async () => {
    ;(
      window as unknown as {
        api: {
          dialog: { saveHtmlFile: (path?: string) => Promise<string> }
          documents: {
            stat: () => Promise<{ exists: boolean }>
            watch: () => Promise<void>
            unwatch: () => Promise<void>
          }
        }
      }
    ).api = {
      dialog: { saveHtmlFile: vi.fn(async () => '/out.html') },
      documents: {
        stat: vi.fn(async () => ({ exists: false })),
        watch: vi.fn(async () => {}),
        unwatch: vi.fn(async () => {
          throw new Error('no')
        }),
      },
    }
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    await waitFor(() => expect(exportDocument).toHaveBeenCalled())
  })

  it('falls back to "Untitled.html" when there is no file path and no title', async () => {
    const originalPath = doc.filePath
    const originalTitle = doc.title
    doc.filePath = ''
    doc.title = ''
    try {
      useUIStore.getState().setExportOpen(true)
      render(<ExportDialog />)
      // defaultHtmlPath('', '') → `${'' || 'Untitled'}.html` === 'Untitled.html'
      await waitFor(() => expect(screen.getByDisplayValue('Untitled.html')).toBeInTheDocument())
    } finally {
      doc.filePath = originalPath
      doc.title = originalTitle
    }
  })

  it('surfaces an error when picking the path fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    ;(
      window as unknown as {
        api: {
          dialog: { saveHtmlFile: (path?: string) => Promise<string> }
          documents: {
            stat: () => Promise<{ exists: boolean }>
            watch: () => Promise<void>
            unwatch: () => Promise<void>
          }
        }
      }
    ).api = {
      dialog: {
        saveHtmlFile: vi.fn(async () => {
          throw new Error('picker cancelled')
        }),
      },
      documents: {
        stat: vi.fn(async () => ({ exists: false })),
        watch: vi.fn(async () => {}),
        unwatch: vi.fn(async () => {}),
      },
    }
    useUIStore.getState().setActiveDocumentId(null)
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    // activeDocumentId is null → useEffect sets targetPath to null.
    const exportBtn = screen.getByRole('button', { name: 'Export' })
    fireEvent.click(exportBtn)
    // handleConfirm with no targetPath picks a path; the picker throws and is swallowed.
    await waitFor(() => expect(exportDocument).not.toHaveBeenCalled())
    errorSpy.mockRestore()
  })

  it('seeds the picker from the document when choosing a path', async () => {
    const saveHtmlFile = vi.fn(async () => '/picked.html')
    const apiWindow = window as unknown as {
      api: { dialog: Record<string, unknown>; documents: Record<string, unknown> }
    }
    apiWindow.api.dialog.saveHtmlFile = saveHtmlFile
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    // The "Choose" button runs handlePickPath directly, seeding the dialog from the document.
    fireEvent.click(screen.getByRole('button', { name: /choose/i }))
    await waitFor(() => expect(saveHtmlFile).toHaveBeenCalledWith('/docs/a.html'))
    await waitFor(() => expect(screen.getByDisplayValue('/picked.html')).toBeInTheDocument())
  })

  it('keeps the path empty when the picker is cancelled', async () => {
    const saveHtmlFile = vi.fn(async () => null)
    const apiWindow = window as unknown as {
      api: { dialog: Record<string, unknown>; documents: Record<string, unknown> }
    }
    apiWindow.api.dialog.saveHtmlFile = saveHtmlFile
    useUIStore.getState().setActiveDocumentId(null)
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    // The picker returns nothing (user cancelled) → no path is set and nothing is written.
    await waitFor(() => expect(saveHtmlFile).toHaveBeenCalled())
    expect(exportDocument).not.toHaveBeenCalled()
  })

  it('shows the busy label while the export is in flight', async () => {
    const pending = new Promise<void>(() => {})
    exportDocument.mockReturnValue(pending as unknown as Promise<void>)
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    const exportBtn = screen.getByRole('button', { name: 'Export' })
    fireEvent.click(exportBtn)
    await waitFor(() => expect(screen.getByText('Exporting…')).toBeInTheDocument())
  })

  it('copies the full target path via the right-click menu', async () => {
    const writeText = vi.fn()
    ;(window as unknown as { api: unknown }).api = {
      ...(window as unknown as { api: { dialog: unknown; documents: unknown } }).api,
      clipboard: { writeText },
      dialog: { saveHtmlFile: vi.fn(async () => '/out.html') },
      documents: { stat: vi.fn(async () => ({ exists: false })), watch: vi.fn(), unwatch: vi.fn() },
    }
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    fireEvent.contextMenu(screen.getByDisplayValue('/docs/a.html'))
    fireEvent.click(await screen.findByTestId('exp-copy-full-path'))
    expect(writeText).toHaveBeenCalledWith('/docs/a.html')
  })

  it('copies an empty string when there is no target path', async () => {
    const writeText = vi.fn()
    ;(window as unknown as { api: unknown }).api = {
      clipboard: { writeText },
      dialog: { saveHtmlFile: vi.fn(async () => '/out.html') },
      documents: { stat: vi.fn(async () => ({ exists: false })), watch: vi.fn(), unwatch: vi.fn() },
    }
    useUIStore.getState().setActiveDocumentId(null)
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    const input = screen.getByPlaceholderText('Not selected')
    fireEvent.contextMenu(input)
    fireEvent.click(await screen.findByTestId('exp-copy-full-path'))
    expect(writeText).toHaveBeenCalledWith('')
  })
})

// R4: the dialog is a standard window — draggable and resizable. The POINTER path is driven by the
// e2e suite (real mouse, real layout); the KEYBOARD parity (arrow keys, Shift = 40px, clamping) is
// pure arithmetic over the frozen geometry, so it belongs here. jsdom has no layout: every element
// reports a zero rect, so the dialog's own box is stubbed to a real one.
function stubDialogBox(dialog: HTMLElement): void {
  dialog.getBoundingClientRect = () =>
    ({
      left: 100,
      top: 80,
      right: 772,
      bottom: 560,
      width: 672,
      height: 480,
      x: 100,
      y: 80,
      toJSON: () => ({}),
    }) as DOMRect
}

async function openDialogWithBox(): Promise<{ dialog: HTMLElement; header: HTMLElement }> {
  useUIStore.getState().setExportOpen(true)
  render(<ExportDialog />)
  await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
  const dialog = screen.getByRole('dialog')
  stubDialogBox(dialog)
  return { dialog, header: screen.getByTestId('export-dialog-header') }
}

describe('ExportDialog — keyboard window operations (R4)', () => {
  it('moves itself with the arrow keys on the title bar and clamps at the viewport edge', async () => {
    const { dialog, header } = await openDialogWithBox()

    fireEvent.keyDown(header, { key: 'ArrowLeft' })
    expect(dialog.style.left).toBe('84px')
    expect(dialog.style.top).toBe('80px')

    // Shift = the coarse step.
    fireEvent.keyDown(header, { key: 'ArrowDown', shiftKey: true })
    expect(dialog.style.top).toBe('120px')

    // Repeated left/up presses stop at the window's top-left corner instead of going negative.
    for (let i = 0; i < 10; i++) fireEvent.keyDown(header, { key: 'ArrowUp' })
    expect(dialog.style.top).toBe('0px')

    // A key the dialog does not own is not claimed.
    fireEvent.keyDown(header, { key: 'a' })
    expect(dialog.style.top).toBe('0px')
  })

  it('resizes with the arrow keys and keeps the opposite edge fixed', async () => {
    const { dialog } = await openDialogWithBox()
    const se = screen.getByTestId('export-dialog-resize-se')

    // One axis per key: ArrowRight widens and leaves the height alone, ArrowDown grows downward.
    fireEvent.keyDown(se, { key: 'ArrowRight' })
    expect(dialog.style.width).toBe('688px')
    expect(dialog.style.height).toBe('480px')
    fireEvent.keyDown(se, { key: 'ArrowDown', shiftKey: true })
    expect(dialog.style.height).toBe('520px')
    // The OPPOSITE key pulls the same edge back in (a south handle's ArrowUp is not a no-op).
    fireEvent.keyDown(se, { key: 'ArrowUp' })
    expect(dialog.style.height).toBe('504px')

    // Growing from the WEST edge moves the left edge leftward and pins the right one.
    const rightBefore = parseFloat(dialog.style.left) + parseFloat(dialog.style.width)
    const w = screen.getByTestId('export-dialog-resize-w')
    fireEvent.keyDown(w, { key: 'ArrowLeft' })
    expect(dialog.style.width).toBe('704px')
    expect(dialog.style.left).toBe('84px')
    expect(parseFloat(dialog.style.left) + parseFloat(dialog.style.width)).toBe(rightBefore)
    // …and ArrowRight shrinks it from the same edge, right edge still pinned.
    fireEvent.keyDown(w, { key: 'ArrowRight' })
    expect(dialog.style.width).toBe('688px')
    expect(dialog.style.left).toBe('100px')

    // Shrinking stops at the dialog's minimum size.
    for (let i = 0; i < 40; i++) fireEvent.keyDown(se, { key: 'ArrowLeft' })
    expect(dialog.style.width).toBe('480px')

    // A vertical key on a side handle that owns no vertical edge is not claimed: the event stays
    // unhandled instead of resizing nothing and pretending to own the key.
    const e = screen.getByTestId('export-dialog-resize-e')
    const heightBefore = dialog.style.height
    expect(fireEvent.keyDown(e, { key: 'ArrowUp' }), 'the key must not be preventDefault-ed').toBe(
      true,
    )
    expect(dialog.style.height).toBe(heightBefore)
  })
})

// CI failure 2026-12-20 (shard 2/4): the title-bar drag ended at y=-2.914, outside the viewport.
// The next pointerdown on the SE handle was still handled as a MOVE, so the dialog slid to
// (vw-w, vh-h) = (81.9219, 92.1719) instead of growing. These are state-machine locks, not
// pointer-path or layout assertions: jsdom cannot model hit testing or pointer capture, so the
// invariant is checked by sending a pointermove WITHOUT a new pointerdown after each termination
// signal — a live drag would move the dialog, a terminated one must ignore it.
describe('ExportDialog — drag termination signals (R4)', () => {
  async function beginMove(): Promise<{ dialog: HTMLElement; header: HTMLElement }> {
    const { dialog, header } = await openDialogWithBox()
    fireEvent.pointerDown(header, { button: 0, pointerId: 1, clientX: 120, clientY: 100 })
    fireEvent.pointerMove(header, { pointerId: 1, clientX: 150, clientY: 110 })
    expect(dialog.style.left, 'the move really started').toBe('130px')
    return { dialog, header }
  }

  async function expectTerminated(terminate: (header: HTMLElement) => void): Promise<void> {
    const { dialog, header } = await beginMove()
    terminate(header)
    fireEvent.pointerMove(header, { pointerId: 1, clientX: 300, clientY: 200 })
    expect(dialog.style.left, 'a stale drag must not move the dialog').toBe('130px')

    // A subsequent real interaction must still work: only the old session was ended.
    const se = screen.getByTestId('export-dialog-resize-se')
    fireEvent.pointerDown(se, { button: 0, pointerId: 1, clientX: 740, clientY: 500 })
    fireEvent.pointerMove(se, { pointerId: 1, clientX: 770, clientY: 520 })
    expect(dialog.style.width, 'a fresh resize must still grow').toBe('702px')
    expect(dialog.style.left, 'a resize must not move the dialog').toBe('130px')
  }

  it('ends the drag on pointerup on the owning element', async () => {
    await expectTerminated((header) => fireEvent.pointerUp(header, { pointerId: 1 }))
  })

  it('ends the drag on pointercancel', async () => {
    await expectTerminated((header) => fireEvent.pointerCancel(header, { pointerId: 1 }))
  })

  it('ends the drag when the owning element loses pointer capture', async () => {
    await expectTerminated((header) => fireEvent.lostPointerCapture(header, { pointerId: 1 }))
  })

  it('ends the drag on a window-level pointerup the owning element never saw', async () => {
    await expectTerminated(() => fireEvent.pointerUp(document.body, { pointerId: 1 }))
  })

  it('ignores pointer events from another pointer while a drag is active', async () => {
    const { dialog, header } = await beginMove()
    fireEvent.pointerUp(document.body, { pointerId: 2 })
    fireEvent.pointerUp(header, { pointerId: 2 })
    fireEvent.pointerMove(header, { pointerId: 2, clientX: 400, clientY: 250 })
    fireEvent.pointerMove(header, { pointerId: 1, clientX: 300, clientY: 200 })
    expect(dialog.style.left, 'another pointer must not end or move this drag').toBe('280px')
  })

  it('releases capture from the session element, not the event target', async () => {
    // jsdom has no Pointer Capture API, so stub only the three methods the session touches. The
    // observable contract is that a window-level pointerup releases the element that captured.
    const setPointerCapture = vi.fn()
    const releasePointerCapture = vi.fn()
    const names = ['setPointerCapture', 'hasPointerCapture', 'releasePointerCapture'] as const
    const original = names.map((name) =>
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, name),
    )
    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
      configurable: true,
      value: setPointerCapture,
    })
    Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', {
      configurable: true,
      value: () => true,
    })
    Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', {
      configurable: true,
      value: releasePointerCapture,
    })
    try {
      const { header } = await beginMove()
      expect(
        setPointerCapture,
        'the header captured the pointer on pointerdown',
      ).toHaveBeenCalledWith(1)
      fireEvent.pointerUp(document.body, { pointerId: 1 })
      expect(releasePointerCapture).toHaveBeenCalledWith(1)
      expect(releasePointerCapture.mock.instances[0], 'the captured element is released').toBe(
        header,
      )
    } finally {
      names.forEach((name, i) => {
        if (original[i]) Object.defineProperty(HTMLElement.prototype, name, original[i]!)
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name]
      })
    }
  })
})

// The geometry reset belongs to OPENING the dialog, not to every document-detail refresh: a
// fresh `doc` object with the same id must not re-center a window the user positioned.
describe('ExportDialog — geometry reset scope (R4)', () => {
  it('keeps a positioned dialog in place when the document details change', async () => {
    useUIStore.getState().setExportOpen(true)
    const { rerender } = render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    const dialog = screen.getByRole('dialog')
    stubDialogBox(dialog)

    // Positive assertion: the geometry is really frozen, not merely "not reset".
    fireEvent.keyDown(screen.getByTestId('export-dialog-header'), { key: 'ArrowLeft' })
    expect(dialog.style.left).toBe('84px')
    expect(dialog.style.width).toBe('672px')

    // Same active id, NEW object: exactly what a background detail refresh produces.
    ;(globalThis as any).__mockDocument = { ...doc, title: 'Renamed' }
    rerender(<ExportDialog />)

    expect(screen.getByRole('dialog').style.left).toBe('84px')
    expect(screen.getByRole('dialog').style.width).toBe('672px')
  })
})

// The token→rect mapping is pure arithmetic, so it belongs at the BOTTOM of the test pyramid:
// no Electron launch, no stubbed geometry. The cases include both caps and the narrow window floor.
describe('defaultDialogRect (R4 geometry tokens)', () => {
  it('derives the inline CSS from the same tokens as the rect function', () => {
    // Provenance: user report 2026-11-13 and ADR-0024 §1.5's single-token rule. If the CSS half
    // drifts from the arithmetic half, this guard and the rendered-style assertion below go red.
    expect(DIALOG_DEFAULT_CSS.width).toBe('min(92vw, 1120px)')
    expect(DIALOG_DEFAULT_CSS.height).toBe('min(88vh, 960px)')
  })

  it.each([
    { name: 'standard', vw: 1024, vh: 768, x: 40.96, y: 46.08, w: 942.08, h: 675.84 },
    { name: 'wide caps', vw: 2560, vh: 1440, x: 720, y: 240, w: 1120, h: 960 },
    { name: 'narrow', vw: 800, vh: 600, x: 32, y: 36, w: 736, h: 528 },
  ])('$name: $vw x $vh centres the capped size inside the viewport', ({ vw, vh, x, y, w, h }) => {
    const r = defaultDialogRect(vw, vh)
    expect(r.x).toBeCloseTo(x, 2)
    expect(r.y).toBeCloseTo(y, 2)
    expect(r.w).toBeCloseTo(w, 2)
    expect(r.h).toBeCloseTo(h, 2)
    expect(r.x + r.w, 'right edge stays inside').toBeLessThanOrEqual(vw)
    expect(r.y + r.h, 'bottom edge stays inside').toBeLessThanOrEqual(vh)
  })
})

// User report 2026-11-13 ("opened edge-to-edge…centered with margins"): the dialog owns a capped,
// viewport-relative height and the base slide-up animation is cancelled in BOTH states. Cancelling
// it only before the first drag let `animate-slide-up` restart once `rect` was frozen, teleporting
// the dialog 3.4px down on a bare resize-edge click (caught by the e2e teleport regression).
describe('ExportDialog — centred geometry (R4 follow-up)', () => {
  it('cancels the slide-up animation before and after the geometry is frozen', async () => {
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    const dialog = screen.getByRole('dialog')
    // These values have provenance outside this test (user report 2026-11-13 and ADR-0024 §1.5's
    // single-token rule), so pinning the rendered CSS detects a drift between the inline CSS and
    // the pure rect function locked below.
    expect(dialog.style.width, 'the default width is viewport-relative and capped').toBe(
      'min(92vw, 1120px)',
    )
    expect(dialog.style.height, 'the default height is viewport-relative and capped').toBe(
      'min(88vh, 960px)',
    )
    expect(dialog.style.animation).toBe('none')

    stubDialogBox(dialog)
    fireEvent.keyDown(screen.getByTestId('export-dialog-header'), { key: 'ArrowRight' })
    expect(dialog.style.left).toBe('116px')
    expect(dialog.style.animation, 'the animation must not restart after a drag').toBe('none')
  })
})

// A zero-sized getBoundingClientRect() (a detached content node, styles not applied yet, or
// parallel-load jank) used to be frozen verbatim: the dialog collapsed to (0,0) with zero width,
// and the next pointermove clamped it to MIN_W x MIN_H at the top-left corner. Freezing the
// geometry must stay a visual no-op even when the box cannot be measured.
describe('ExportDialog — unmeasurable geometry (R4 teleport)', () => {
  // Pinned CSS geometry at jsdom's 1024x768 viewport (see the pure token→rect table above). These
  // are NOT a restatement of defaultDialogRect(), so reverting the fallback to the verbatim zero
  // rect turns both cases RED.
  const CENTRED = { x: 40.96, y: 46.08, w: 942.08, h: 675.84 }

  async function openUnmeasurableDialog(): Promise<HTMLElement> {
    useUIStore.getState().setExportOpen(true)
    render(<ExportDialog />)
    await waitFor(() => expect(screen.getByDisplayValue('/docs/a.html')).toBeInTheDocument())
    expect(window.innerWidth, 'the pinned geometry assumes jsdom 1024x768').toBe(1024)
    expect(window.innerHeight).toBe(768)
    return screen.getByRole('dialog')
  }

  it('freezes the CSS-centred geometry instead of a zero rect', async () => {
    const dialog = await openUnmeasurableDialog()
    // jsdom performs no layout, so every element reports a zero rect — exactly the reading that
    // made the e2e bare-edge click teleport the dialog by 40.96px.
    fireEvent.pointerDown(screen.getByTestId('export-dialog-resize-w'))

    expect(parseFloat(dialog.style.width), 'the frozen width is the CSS width').toBeCloseTo(
      CENTRED.w,
      1,
    )
    expect(parseFloat(dialog.style.height), 'the frozen height is the CSS height').toBeCloseTo(
      CENTRED.h,
      1,
    )
    expect(parseFloat(dialog.style.left), 'the frozen left edge stays centred').toBeCloseTo(
      CENTRED.x,
      1,
    )
    expect(parseFloat(dialog.style.top), 'the frozen top edge stays centred').toBeCloseTo(
      CENTRED.y,
      1,
    )
  })

  it('keeps the centred rect when a bare pointermove follows the unmeasurable box', async () => {
    const dialog = await openUnmeasurableDialog()
    const edge = screen.getByTestId('export-dialog-resize-w')
    fireEvent.pointerDown(edge)
    // dx=0. With the old zero rect, the MIN_W/MIN_H clamps pinned it to (0,0,480,420).
    fireEvent.pointerMove(edge, { clientX: 0, clientY: 0 })

    expect(parseFloat(dialog.style.left), 'left edge must not jump to 0').toBeCloseTo(CENTRED.x, 1)
    expect(parseFloat(dialog.style.width), 'width must not collapse to MIN_W').toBeCloseTo(
      CENTRED.w,
      1,
    )
  })
})
