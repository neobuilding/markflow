import { describe, it, expect, vi } from 'vitest'
import { QueryObserver } from '@tanstack/react-query'
import { queryClient, DOCS_KEY, freezeWorkspaceRootQueries } from './queryClient'

// The trailing dev-only hook in `queryClient.ts` is excluded from branch coverage: unit tests
// never assert it, and the production build takes the `DEV === false` branch. It cannot be
// deleted because 49 e2e call sites reset caches through `window.__queryClient`
// (e.g. `e2e/app/document-tabs.e2e.spec.ts`), which is what validates the dev branch.
// These tests only assert the stable, mode-independent exports of the module.

describe('queryClient', () => {
  it('exports a configured TanStack Query client', () => {
    expect(queryClient).toBeDefined()
    expect(typeof queryClient.invalidateQueries).toBe('function')
  })

  it('exposes the document list query key', () => {
    expect(DOCS_KEY).toEqual(['documents'])
  })

  it('freezes the outgoing root sidebar queries against mount refetches', async () => {
    const key = [...DOCS_KEY, 'list', '/frozen']
    queryClient.setQueryData(key, [{ id: 'kept' }])
    const outgoing = freezeWorkspaceRootQueries('/frozen')
    const queryFn = vi.fn(async () => [])
    // `useDocuments` uses staleTime: 0 and leaves refetchOnMount at its default, so a
    // component that remounts during the swap would otherwise refetch this key against
    // main's already-swapped store and render the empty state for one frame.
    const observer = new QueryObserver(queryClient, { queryKey: key, queryFn, staleTime: 0 })
    const unsubscribe = observer.subscribe(() => {})
    try {
      await Promise.resolve()
      expect(queryFn).not.toHaveBeenCalled()
      expect(queryClient.getQueryData(key)).toEqual([{ id: 'kept' }])
    } finally {
      unsubscribe()
      outgoing.restore()
    }
  })

  it('restores mount refetches once the new root has been mirrored', async () => {
    const key = [...DOCS_KEY, 'list', '/thawed']
    queryClient.setQueryData(key, [{ id: 'stale' }])
    const outgoing = freezeWorkspaceRootQueries('/thawed')

    const frozenFn = vi.fn(async () => [{ id: 'fresh' }])
    const frozen = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: frozenFn,
      staleTime: 0,
    })
    const frozenUnsubscribe = frozen.subscribe(() => {})
    try {
      await Promise.resolve()
      expect(frozenFn).not.toHaveBeenCalled()

      outgoing.restore()
      const thawedFn = vi.fn(async () => [{ id: 'fresh' }])
      const thawed = new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: thawedFn,
        staleTime: 0,
      })
      const thawedUnsubscribe = thawed.subscribe(() => {})
      try {
        await vi.waitFor(() => expect(queryClient.getQueryData(key)).toEqual([{ id: 'fresh' }]))
        expect(thawedFn).toHaveBeenCalled()
      } finally {
        thawedUnsubscribe()
      }
    } finally {
      frozenUnsubscribe()
      // Idempotent: also covers the assertion-failure path before the explicit restore above.
      outgoing.restore()
    }
  })

  it('puts the freeze-time snapshot back when a refetch lands on the outgoing root', async () => {
    const key = [...DOCS_KEY, 'list', '/held']
    queryClient.setQueryData(key, [{ id: 'kept' }])
    const outgoing = freezeWorkspaceRootQueries('/held')

    // The import mutation invalidates every `documents/list` query, so a refetch can land on
    // the outgoing root (main's store already holds the NEW root) and write `[]` before React
    // commits the mirror. `holdSnapshot` must cancel it and restore the pre-swap data.
    queryClient.setQueryData(key, [])
    await outgoing.holdSnapshot()

    try {
      expect(queryClient.getQueryData(key)).toEqual([{ id: 'kept' }])
    } finally {
      outgoing.restore()
    }
  })
})
