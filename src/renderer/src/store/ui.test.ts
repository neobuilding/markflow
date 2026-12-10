import { describe, it, expect } from 'vitest'
import { useUIStore } from './ui'

// The trailing dev-only hook in `ui.ts` (exposing the store on `window` when
// `import.meta.env.DEV`) is excluded from branch coverage via a `v8 ignore`
// comment: `import.meta.env.DEV` is build-mode dependent and not reliably `true`
// under unit tests, so the `false` branch is exercised by the production build
// instead. These tests only assert the stable, mode-independent exports.

describe('useUIStore', () => {
  it('exports a zustand store factory', () => {
    expect(typeof useUIStore).toBe('function')
    expect(typeof useUIStore.getState).toBe('function')
  })

  it('mirrors the editor viewport and exposes the live reader', () => {
    const reader = () => 240
    useUIStore.getState().setEditorScrollTop(120)
    useUIStore.getState().setEditorScrollTopReader(reader)
    expect(useUIStore.getState().editorScrollTop).toBe(120)
    expect(useUIStore.getState().editorScrollTopReader?.()).toBe(240)
    useUIStore.getState().setEditorScrollTopReader(null)
    expect(useUIStore.getState().editorScrollTopReader).toBeNull()
  })
})
