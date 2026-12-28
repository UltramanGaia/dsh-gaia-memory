/**
 * Serial execution per key.
 *
 * Distillation runs concurrently for several sessions, and every run writes
 * into the same library. Writes to one scope must serialize or two runs race on
 * the same topic file; writes to different scopes need not wait for each other.
 * A key is therefore the absolute scope directory, not the process.
 *
 * @module dsh-gaia-memory/queue
 */

/** A promise chain per key, with the tail pruned once it settles. */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>()

  /**
   * Run one task after every earlier task on the same key settled.
   *
   * A failed predecessor does not skip its successor: a write that failed
   * leaves nothing to preserve, and skipping would silently drop later work.
   * @param key - the serialization key, normally a scope directory.
   * @param task - the work to run.
   * @returns the task's own promise, preserving its result or rejection.
   */
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const settled = previous.then(task, task)
    const tail = settled.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    this.tails.set(key, tail)
    return settled
  }

  /**
   * Whether any task is still queued under a key.
   * @param key - the serialization key.
   * @returns true while work is outstanding.
   */
  busy(key: string): boolean {
    return this.tails.has(key)
  }
}
