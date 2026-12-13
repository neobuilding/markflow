import { QueryClient } from '@tanstack/react-query'

// Shared TanStack Query client singleton. Exported from its own module (not main.tsx)
// so non-component code (e.g. the UI store) can invalidate queries without pulling in
// main.tsx's top-level ReactDOM.createRoot side effect.
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 10, // 10s
      gcTime: 1000 * 60 * 5, // 5m
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
})

// Centralised query keys. Kept here (import-cycle-free) so both the UI store and the
// document hooks can reference them without creating a ui.ts <-> useDocuments.ts cycle.
export const DOCS_KEY = ['documents'] as const

/**
 * Make a root's sidebar data available in the cache BEFORE the renderer mirrors that root.
 *
 * `useDocuments` / `useFolderDirs` key their queries by folder, so a root that has never been
 * rendered starts with `data === undefined`: the first frame after the mirror shows "Loading"
 * (and then the empty state) until the IPC resolves. Workspace open/switch call this after the
 * import has landed and before setting the local `workspaceRoot`, so the mirror is atomic.
 */
export async function prefetchWorkspaceRoot(root: string): Promise<void> {
  await Promise.all([
    queryClient.prefetchQuery({
      queryKey: [...DOCS_KEY, 'list', root],
      queryFn: () => window.api.documents.list(root),
      // Prefetch is a best-effort optimisation: a failing IPC must not hold the root mirror
      // behind the default retry delay. A miss simply falls back to the normal query load.
      retry: false,
    }),
    queryClient.prefetchQuery({
      queryKey: [...DOCS_KEY, 'dirs', root],
      queryFn: () => window.api.documents.listFolders(root),
      retry: false,
    }),
  ])
}

export interface WorkspaceRootQueryHold {
  /**
   * Cancel any in-flight refetch of the outgoing root and put the freeze-time snapshot back.
   *
   * `useImportDocuments.onSuccess` invalidates EVERY `documents/list` query while the outgoing
   * root's observer is still mounted. That refetch hits main's already-swapped store, returns
   * `[]` and would empty the old tree for a frame, so the open path calls this right after its
   * import resolves. The switch path imports through bare IPC (no mutation invalidation) and
   * therefore skips it.
   */
  holdSnapshot: () => Promise<void>
  /** Restore mount refetch defaults once the new root has been mirrored. Idempotent. */
  restore: () => void
}

/**
 * Freeze the outgoing root's sidebar queries while main's authoritative root is being swapped.
 *
 * `useDocuments` uses `staleTime: 0` and leaves `refetchOnMount` at its default. Any component
 * that remounts during the swap (e.g. the editor empty state after closing a document) would
 * refetch the still-displayed old key against main's NEW store, get `[]`, and render the empty
 * state for one frame. Keep the snapshot and stop mount refetches for that key while the swap is
 * in flight; explicit invalidations still refresh every other key.
 *
 * Callers MUST call `restore()` once the new UI root is mirrored: `queryClient.clear()` does not
 * clear query defaults, so leaving them set would permanently skip mount refetches if a future
 * prefetch for this root failed and the cached snapshot went stale.
 */
export function freezeWorkspaceRootQueries(root: string | null): WorkspaceRootQueryHold {
  if (!root) return { holdSnapshot: async () => {}, restore: () => {} }
  const keys = (['list', 'dirs'] as const).map((kind) => [...DOCS_KEY, kind, root])
  const snapshots = keys.map((key) => queryClient.getQueryData(key))
  for (const key of keys) queryClient.setQueryDefaults(key, { refetchOnMount: false })
  return {
    async holdSnapshot() {
      await Promise.all(
        keys.map(async (key, index) => {
          await queryClient.cancelQueries({ queryKey: key, exact: true })
          if (snapshots[index] !== undefined) queryClient.setQueryData(key, snapshots[index])
        }),
      )
    },
    restore() {
      // setQueryDefaults REPLACES this exact key's entry (it does not merge), so clearing it
      // restores the client-wide defaults without disturbing any other key.
      for (const key of keys) queryClient.setQueryDefaults(key, {})
    },
  }
}

/**
 * Invalidate document queries after a root swap, but SKIP the outgoing root's sidebar queries.
 *
 * Those queries can still have an observer while React commits the new root. Main's store already
 * holds the new root, so refetching them returns `[]` and renders the empty state on the old root
 * for one frame. Only the new root's seeded data and the rest of the cache need refreshing.
 */
export function invalidateWorkspaceQueries(previousRoot: string | null): Promise<void> {
  return queryClient.invalidateQueries({
    queryKey: DOCS_KEY,
    predicate: (query) =>
      previousRoot === null ||
      !(
        (query.queryKey[1] === 'list' || query.queryKey[1] === 'dirs') &&
        query.queryKey[2] === previousRoot
      ),
  })
}

// e2e test hook: expose the real query client (dev only, tree-shaken from prod builds) so
// end-to-end tests can reset caches the same way the app does. 49 e2e call sites depend on it
// (`window.__queryClient.invalidateQueries(...)`, e.g. `e2e/app/document-tabs.e2e.spec.ts`), and
// that is what keeps it honest; unit tests never assert it and the production build takes the
// `DEV === false` branch, so this block is excluded from branch coverage.
/* v8 ignore next 3 */
if (import.meta.env.DEV) {
  ;(window as unknown as { __queryClient?: QueryClient }).__queryClient = queryClient
}
