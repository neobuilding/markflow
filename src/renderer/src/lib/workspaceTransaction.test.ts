import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  isWorkspaceOperationPending,
  workspaceSettled,
  waitForWorkspaceIdle,
  runWorkspaceOperation,
  __resetWorkspaceTransactionForTests,
  __acquireWorkspaceOperationForTests,
} from './workspaceTransaction'

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('workspaceTransaction — serialized workspace mutations', () => {
  afterEach(() => {
    __resetWorkspaceTransactionForTests()
    vi.useRealTimers()
  })

  it('is idle initially and workspaceSettled resolves immediately when idle', async () => {
    expect(isWorkspaceOperationPending()).toBe(false)
    await expect(workspaceSettled()).resolves.toBeUndefined()
  })

  it('holds the queue for the whole action and releases it on success', async () => {
    const gate = deferred()
    const op = runWorkspaceOperation(async () => {
      expect(isWorkspaceOperationPending()).toBe(true)
      await gate.promise
      return 42
    })
    expect(isWorkspaceOperationPending()).toBe(true)
    let settled = false
    void workspaceSettled().then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    gate.resolve()
    await expect(op).resolves.toBe(42)
    expect(isWorkspaceOperationPending()).toBe(false)
    await expect(workspaceSettled()).resolves.toBeUndefined()
  })

  it('releases the queue when the action throws', async () => {
    const error = new Error('boom')
    await expect(
      runWorkspaceOperation(async () => {
        throw error
      }),
    ).rejects.toBe(error)
    expect(isWorkspaceOperationPending()).toBe(false)
  })

  it('never runs two operations at the same time', async () => {
    const firstGate = deferred()
    const order: string[] = []
    const first = runWorkspaceOperation(async () => {
      order.push('first:start')
      await firstGate.promise
      order.push('first:end')
    })
    const second = runWorkspaceOperation(async () => {
      order.push('second:start')
    })
    await Promise.resolve()
    expect(order).toEqual(['first:start'])
    firstGate.resolve()
    await Promise.all([first, second])
    expect(order).toEqual(['first:start', 'first:end', 'second:start'])
  })

  it('notifies every waiter when the queue drains', async () => {
    const gate = deferred()
    const op = runWorkspaceOperation(async () => {
      await gate.promise
    })
    const results: number[] = []
    void workspaceSettled().then(() => results.push(1))
    void workspaceSettled().then(() => results.push(2))
    gate.resolve()
    await op
    await vi.waitFor(() => expect(results.sort()).toEqual([1, 2]))
  })

  it('waitForWorkspaceIdle re-checks after waking (a new op may have taken the queue)', async () => {
    const gate = deferred()
    const first = runWorkspaceOperation(async () => {
      await gate.promise
    })
    let idle = false
    const waiting = waitForWorkspaceIdle().then(() => {
      idle = true
    })
    await Promise.resolve()
    expect(idle).toBe(false)
    gate.resolve()
    // A second operation occupies the queue before the first waiter resumes.
    const secondGate = deferred()
    const second = runWorkspaceOperation(async () => {
      await secondGate.promise
    })
    await Promise.resolve()
    expect(idle).toBe(false)
    secondGate.resolve()
    await Promise.all([first, second, waiting])
    expect(idle).toBe(true)
  })

  it('waitForWorkspaceIdle resolves immediately when idle', async () => {
    await expect(waitForWorkspaceIdle()).resolves.toBeUndefined()
  })

  it('only drains waiters after the last occupied handle is released', async () => {
    const first = __acquireWorkspaceOperationForTests()
    const second = __acquireWorkspaceOperationForTests()
    const settled = vi.fn()
    void workspaceSettled().then(settled)
    first()
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    second()
    await Promise.resolve()
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it('release is idempotent and does not corrupt the queue', async () => {
    const release = __acquireWorkspaceOperationForTests()
    expect(isWorkspaceOperationPending()).toBe(true)
    const settled = vi.fn()
    void workspaceSettled().then(settled)
    release()
    release()
    expect(isWorkspaceOperationPending()).toBe(false)
    await Promise.resolve()
    expect(settled).toHaveBeenCalledTimes(1)
  })
})
