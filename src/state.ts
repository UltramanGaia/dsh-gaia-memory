/**
 * Durable bookkeeping: which sessions are distilled up to which event, which
 * event ranges were missed and still owe a back-fill, when the nightly pass last
 * ran, and the append-only journal of what the plugin did.
 *
 * The cursor is the only thing that must survive a restart, so it is written
 * after the facts it covers and never before: a crash then causes a repeated
 * distillation (which deduplicates) rather than a silently skipped one.
 *
 * A *gap* is the complement of that rule. When this plugin starts later than a
 * session did — a reload, a restart, a first install — the events before it
 * reloaded were never read. Recording them as a gap turns an invisible loss into
 * a durable debt that the nightly back-fill can pay.
 *
 * @module dsh-gaia-memory/state
 */

import { appendFile, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { LibraryPaths } from './paths.ts'
import { ensureDir } from './store.ts'
import { KeyedQueue } from './queue.ts'

/** How far one session has been distilled. */
export interface CursorEntry {
  /** Sequence of the last event folded into knowledge. */
  seq: number
  /** ISO timestamp of the write. */
  at: string
}

/** An inclusive event range. */
export interface GapRange {
  /** First missing sequence. */
  from: number
  /** Last missing sequence. */
  to: number
}

/** One recorded gap, with how the back-fill has fared on it. */
export interface GapEntry extends GapRange {
  /** ISO timestamp of detection. */
  detectedAt: string
  /** Why the range was missed. */
  reason: string
  /** How many back-fill attempts were made. */
  attempts: number
  /** Last failure, for diagnosis. */
  lastError?: string
}

/** Nightly bookkeeping. */
export interface NightlyState {
  /** ISO timestamp of the last completed run. */
  lastRunAt?: string
  /** `YYYY-MM-DD` of the day the last run covered, in local time. */
  lastRunDay?: string
  /** One-line summary of the last run, for humans. */
  summary?: string
}

/** One distillation journal line. */
export interface DistillLogEntry {
  at: string
  /** Which pass produced this line. */
  kind: 'session' | 'nightly' | 'reconcile' | 'tags'
  /** Whether this run read a live buffer or a stored log. */
  origin?: 'live' | 'backfill'
  /** Session identity for session runs. */
  session?: string
  /** Project slug, when one applied. */
  project?: string
  /** Covered event range, `[from, to]`. */
  range?: [number, number]
  /** Events this run could no longer see and therefore never read. */
  gap?: [number, number]
  facts?: number
  duplicates?: number
  skipped?: number
  /** How many stored quotes had to be replaced because the model paraphrased. */
  quotesReplaced?: number
  /** Facts retired by the nightly reconciliation. */
  retired?: number
  /** Facts a reconciliation call was shown, or topics a tag pass examined. */
  reviewed?: number
  /** Topic tag lists rewritten. */
  cleaned?: number
  /** Model calls spent, including repair attempts. */
  attempts?: number
  tokens?: { in: number; out: number }
  ms?: number
  ok: boolean
  /** Failure reason when `ok` is false. */
  error?: string
}

/** How many back-fill attempts one gap survives before it is abandoned. */
export const MAX_GAP_ATTEMPTS = 3

/** Read and write the plugin's small JSON state files. */
export class StateStore {
  private readonly queue = new KeyedQueue()
  private cursors: Record<string, CursorEntry> | undefined

  /**
   * @param paths - resolved library paths.
   */
  constructor(private readonly paths: LibraryPaths) {}

  /** Absolute path of the cursor file. */
  private get cursorsFile(): string {
    return `${this.paths.state}/cursors.json`
  }

  /** Absolute path of the gap file. */
  private get gapsFile(): string {
    return `${this.paths.state}/gaps.json`
  }

  /** Absolute path of the nightly state file. */
  private get nightlyFile(): string {
    return `${this.paths.state}/nightly.json`
  }

  /** Absolute path of the distillation journal. */
  private get logFile(): string {
    return `${this.paths.log}/distill.jsonl`
  }

  /** Absolute path of the lifecycle trace. */
  private get traceFile(): string {
    return `${this.paths.log}/debug.jsonl`
  }

  /** Read and parse a JSON file, returning `undefined` when it is absent or broken. */
  private async readJson<T>(file: string): Promise<T | undefined> {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as T
    } catch {
      return undefined
    }
  }

  /** Replace a JSON file atomically. */
  private async writeJson(file: string, value: unknown): Promise<void> {
    await ensureDir(dirname(file))
    const temporary = `${file}.tmp-${process.pid}`
    await writeFile(temporary, `${JSON.stringify(value, undefined, 2)}\n`, 'utf8')
    await rename(temporary, file)
  }

  /**
   * Load the cursor table once, then keep it in memory.
   *
   * Unlike the gap table this one is cached: {@link cursorOf} runs on every idle
   * transition, and re-reading the file each time would be waste. The price is
   * that a second `StateStore` over the same library would disagree with the
   * first, so the plugin creates exactly one per process.
   * @returns one entry per distilled session.
   */
  async loadCursors(): Promise<Record<string, CursorEntry>> {
    if (this.cursors !== undefined) return this.cursors
    this.cursors = (await this.readJson<Record<string, CursorEntry>>(this.cursorsFile)) ?? {}
    return this.cursors
  }

  /**
   * Read how far one session is distilled.
   * @param sessionId - session identity.
   * @returns the stored seq, or -1 when the session has never been distilled.
   */
  async cursorOf(sessionId: string): Promise<number> {
    const cursors = await this.loadCursors()
    return cursors[sessionId]?.seq ?? -1
  }

  /**
   * Record how far one session is distilled.
   * @param sessionId - session identity.
   * @param seq - last covered event sequence.
   * @param now - ISO timestamp.
   */
  async setCursor(sessionId: string, seq: number, now: string): Promise<void> {
    await this.queue.run(this.cursorsFile, async () => {
      const cursors = await this.loadCursors()
      cursors[sessionId] = { seq, at: now }
      await this.writeJson(this.cursorsFile, cursors)
    })
  }

  /**
   * Read the gap table from disk.
   *
   * Unlike the cursor table this is never cached. Gap operations are rare (a
   * nightly pass, a session reload) and a stale entry would misreport a debt
   * that has already been paid, or hide one that was just recorded by another
   * part of the process.
   */
  private async loadGapTable(): Promise<Record<string, GapEntry[]>> {
    return (await this.readJson<Record<string, GapEntry[]>>(this.gapsFile)) ?? {}
  }

  /**
   * Record that an event range of one session was missed.
   *
   * Overlapping and adjacent ranges are unioned, so a session reloaded five
   * times ends up with one range rather than five.
   * @param sessionId - session identity.
   * @param range - the missing inclusive range.
   * @param reason - why it was missed.
   * @param now - ISO timestamp.
   */
  async addGap(sessionId: string, range: GapRange, reason: string, now: string): Promise<void> {
    if (range.to < range.from) return
    await this.queue.run(this.gapsFile, async () => {
      const table = await this.loadGapTable()
      const existing = table[sessionId] ?? []
      let merged: GapEntry = { ...range, detectedAt: now, reason, attempts: 0 }
      const kept: GapEntry[] = []
      for (const entry of existing) {
        // Adjacent counts as overlapping: [1,5] and [6,9] are one debt.
        if (entry.to + 1 >= merged.from && entry.from <= merged.to + 1) {
          merged = {
            from: Math.min(entry.from, merged.from),
            to: Math.max(entry.to, merged.to),
            detectedAt: entry.detectedAt,
            reason: entry.reason,
            attempts: Math.min(entry.attempts, merged.attempts),
            ...(entry.lastError === undefined ? {} : { lastError: entry.lastError }),
          }
          continue
        }
        kept.push(entry)
      }
      table[sessionId] = [...kept, merged].sort((left, right) => left.from - right.from)
      await this.writeJson(this.gapsFile, table)
    })
  }

  /**
   * Shrink or clear one session's gaps after a back-fill covered a prefix.
   * @param sessionId - session identity.
   * @param consumedThrough - last sequence the back-fill has now read.
   */
  async consumeGap(sessionId: string, consumedThrough: number): Promise<void> {
    await this.queue.run(this.gapsFile, async () => {
      const table = await this.loadGapTable()
      const existing = table[sessionId]
      if (existing === undefined) return
      const remaining: GapEntry[] = []
      for (const entry of existing) {
        if (entry.to <= consumedThrough) continue
        if (entry.from <= consumedThrough) {
          const { lastError: _dismissed, ...rest } = entry
          remaining.push({ ...rest, from: consumedThrough + 1, attempts: 0 })
        }
        else remaining.push(entry)
      }
      if (remaining.length === 0) delete table[sessionId]
      else table[sessionId] = remaining
      await this.writeJson(this.gapsFile, table)
    })
  }

  /**
   * Record a failed back-fill attempt, abandoning the gap after enough of them.
   * @param sessionId - session identity.
   * @param range - the range that failed.
   * @param error - the failure reason.
   */
  async failGap(sessionId: string, range: GapRange, error: string): Promise<void> {
    await this.queue.run(this.gapsFile, async () => {
      const table = await this.loadGapTable()
      const existing = table[sessionId] ?? []
      const next = existing.map((entry) => {
        const overlaps = entry.to >= range.from && entry.from <= range.to
        if (!overlaps) return entry
        return { ...entry, attempts: entry.attempts + 1, lastError: error }
      }).filter(entry => entry.attempts < MAX_GAP_ATTEMPTS)
      if (next.length === 0) delete table[sessionId]
      else table[sessionId] = next
      await this.writeJson(this.gapsFile, table)
    })
  }

  /**
   * List every outstanding gap, oldest session first.
   * @returns one row per gap.
   */
  async listGaps(): Promise<{ session: string; gap: GapEntry }[]> {
    const table = await this.loadGapTable()
    const rows: { session: string; gap: GapEntry }[] = []
    for (const [session, entries] of Object.entries(table)) {
      for (const gap of entries) rows.push({ session, gap })
    }
    return rows.sort((left, right) => left.gap.detectedAt.localeCompare(right.gap.detectedAt))
  }

  /**
   * Read the nightly bookkeeping.
   * @returns the stored state, or an empty object.
   */
  async loadNightly(): Promise<NightlyState> {
    return (await this.readJson<NightlyState>(this.nightlyFile)) ?? {}
  }

  /**
   * Replace the nightly bookkeeping.
   * @param state - the state to persist.
   */
  async saveNightly(state: NightlyState): Promise<void> {
    await this.queue.run(this.nightlyFile, () => this.writeJson(this.nightlyFile, state))
  }

  /**
   * Append one lifecycle line to the trace, used when `debug` is on.
   * @param event - short event name.
   * @param detail - JSON-serializable detail.
   */
  async trace(event: string, detail?: unknown): Promise<void> {
    await this.queue.run(this.traceFile, async () => {
      await ensureDir(this.paths.log)
      const line = JSON.stringify({ at: new Date().toISOString(), event, detail })
      await appendFile(this.traceFile, `${line}\n`, 'utf8')
    }).catch(() => undefined)
  }

  /**
   * Append one line to the distillation journal.
   *
   * A journal write never fails the run it describes: losing a log line is
   * less harmful than losing the knowledge the run produced.
   * @param entry - the entry to append.
   */
  async appendLog(entry: DistillLogEntry): Promise<void> {
    await this.queue.run(this.logFile, async () => {
      await ensureDir(this.paths.log)
      await appendFile(this.logFile, `${JSON.stringify(entry)}\n`, 'utf8')
    })
  }
}
