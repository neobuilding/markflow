import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  isWorkspaceOperationPending,
  workspaceSettled,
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

  it('queues operations in arrival order (a later waiter never overtakes an earlier one)', async () => {
    // TWO waiters are required: with only one, a LIFO/unordered drain produces the same
    // ['first:start', 'first:end', 'second:start'] as FIFO and the test cannot fail its claim.
    const order: string[] = []
    const gate = deferred()
    const start = (name: string) =>
      runWorkspaceOperation(async () => {
        order.push(`${name}:start`)
        if (name === 'first') await gate.promise
        order.push(`${name}:end`)
      })
    const first = start('first')
    const second = start('second')
    const third = start('third')
    await Promise.resolve()
    expect(order).toEqual(['first:start'])
    gate.resolve()
    await Promise.all([first, second, third])
    expect(order).toEqual([
      'first:start',
      'first:end',
      'second:start',
      'second:end',
      'third:start',
      'third:end',
    ])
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
