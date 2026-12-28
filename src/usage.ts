/**
 * Which topics were actually put in front of the model, and when.
 *
 * A memory nobody ever saw is a memory that earns its token cost on every
 * request without ever paying it back. The nightly pass needs that signal to
 * decide what to archive, and the model's own file reads are not observable from
 * here — so this journal records what was *surfaced*, not what was read.
 *
 * Writes are deduplicated within the process: the same set of topics in the same
 * scope on the next request adds nothing.
 *
 * @module dsh-gaia-memory/usage
 */

import { appendFile, readFile, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { ensureDir } from './store.ts'

/** One journal line. */
export interface UsageEntry {
  /** ISO timestamp. */
  at: string
  /** Scope identifier, `global` or a project slug. */
  scope: string
  /** Topic paths relative to the scope directory. */
  topics: string[]
}

/** Largest journal this reader will parse in full. */
const MAX_READ_BYTES = 4 * 1024 * 1024

/** Records and reads the surface journal. */
export class UsageJournal {
  private readonly lastDigest = new Map<string, string>()

  /**
   * @param file - absolute path of `log/usage.jsonl`.
   */
  constructor(private readonly file: string) {}

  /**
   * Record that a scope's topics were injected.
   *
   * An unchanged topic set is not recorded again, so a long session produces one
   * line per scope rather than one per request.
   * @param scope - scope identifier.
   * @param topics - topic paths that appeared in the injected index.
   */
  async record(scope: string, topics: readonly string[]): Promise<void> {
    if (topics.length === 0) return
    const digest = createHash('sha1').update([...topics].sort().join('\u0000')).digest('hex')
    if (this.lastDigest.get(scope) === digest) return
    this.lastDigest.set(scope, digest)
    const entry: UsageEntry = { at: new Date().toISOString(), scope, topics: [...topics].sort() }
    await ensureDir(this.file.replace(/\/[^/]+$/, ''))
    await appendFile(this.file, `${JSON.stringify(entry)}\n`, 'utf8').catch(() => undefined)
  }

  /**
   * Read when each topic of one scope was last surfaced.
   * @param scope - scope identifier.
   * @returns last surface timestamp per topic path; absent means never surfaced.
   */
  async lastSurfaced(scope: string): Promise<Map<string, string>> {
    const surfaced = new Map<string, string>()
    let text: string
    try {
      const info = await stat(this.file)
      if (info.size > MAX_READ_BYTES) return surfaced
      text = await readFile(this.file, 'utf8')
    } catch {
      return surfaced
    }
    for (const line of text.split('\n')) {
      if (line.length === 0) continue
      let entry: UsageEntry
      try {
        entry = JSON.parse(line) as UsageEntry
      } catch {
        continue
      }
      if (entry.scope !== scope || !Array.isArray(entry.topics)) continue
      for (const topic of entry.topics) {
        if (typeof topic !== 'string') continue
        const known = surfaced.get(topic)
        if (known === undefined || known < entry.at) surfaced.set(topic, entry.at)
      }
    }
    return surfaced
  }
}
