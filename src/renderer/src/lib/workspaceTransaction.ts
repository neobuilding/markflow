// F14: ONE serialized queue for every destructive workspace mutation (open / switch / close /
// cross-window handoff). A counter (not a boolean) lets several waiters queue without losing any;
// `begin` is private so callers cannot bypass the queue. There is deliberately no cancellation:
// a workspace operation either finishes and releases, or throws and releases in `finally`.

let pending = 0
let resolvers: Array<() => void> = []

/** True while a workspace operation holds the queue. */
export function isWorkspaceOperationPending(): boolean {
  return pending > 0
}

/** Resolves when the queue is idle; registers a waiter if an operation is in flight. */
export function workspaceSettled(): Promise<void> {
  if (!isWorkspaceOperationPending()) return Promise.resolve()
  return new Promise((resolve) => resolvers.push(resolve))
}

/** Occupy the queue synchronously; the returned release is idempotent. */
function begin(): () => void {
  pending += 1
  let released = false
  return () => {
    if (released) return
    released = true
    pending -= 1
    if (!isWorkspaceOperationPending()) {
      const waiting = resolvers
      resolvers = []
      for (const resolve of waiting) resolve()
    }
  }
}

/** Wait until the queue is idle, re-checking after each wake-up (a new op may have taken it). */
export async function waitForWorkspaceIdle(): Promise<void> {
  while (isWorkspaceOperationPending()) await workspaceSettled()
}

/**
 * Run `action` exclusively. The `while` check and `begin()` have no `await` between them, so two
 * woken waiters cannot both occupy the queue: the first resumes, occupies, and the second re-checks
 * before its own `begin()`. Never call this from inside another workspace operation (self-lock).
 */
export async function runWorkspaceOperation<T>(action: () => Promise<T>): Promise<T> {
  while (isWorkspaceOperationPending()) await workspaceSettled()
  const release = begin()
  try {
    return await action()
  } finally {
    release()
  }
}

/** Test-only reset so each suite starts with an idle queue (tabCounter-style helper). */
export function __resetWorkspaceTransactionForTests(): void {
  pending = 0
  resolvers = []
}

/** Test-only seam to exercise the queue's idempotent release without exposing `begin` to callers. */
export function __acquireWorkspaceOperationForTests(): () => void {
  return begin()
}
