/**
 * The nightly back-fill: pay down the gaps this plugin could not observe live.
 *
 * A gap exists whenever the plugin started after a session did — a reload, a
 * restart, a first install. The live buffer never saw those events, but the
 * stored log still has them, and {@link SessionLogReader} is the sanctioned way
 * to read a whole log without making the session live again.
 *
 * Three things make this safe rather than merely possible:
 *
 * 1. **Segmented.** A long gap is read in byte-bounded chunks, so a huge log is
 *    distilled in several passes instead of being truncated to nothing.
 * 2. **Resumable.** Each chunk shrinks the recorded gap, so a failure mid-way
 *    resumes rather than repeating.
 * 3. **Bounded in attempts.** A gap that fails three times is dropped; a poison
 *    range must not cost a model call every night forever.
 *
 * @module dsh-gaia-memory/distill/backfill
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ResolvedConfig } from '../config.ts'
import type { LibraryPaths } from '../paths.ts'
import type { KeyedQueue } from '../queue.ts'
import type { GapEntry, GapRange, StateStore } from '../state.ts'
import { ensureDir } from '../store.ts'
import type { WalkBounds } from '../store.ts'
import { entriesOf, renderEntry } from '../transcript.ts'
import type { TranscriptEntry, TranscriptWindow } from '../transcript.ts'
import type { LlmStream } from './llm.ts'
import { distillWindow } from './session.ts'
import type { ProjectTarget } from './session.ts'

/** The one read this module needs from `ctx.sessionQuery`. */
export interface SessionLogReader {
  readSession(sessionId: string): Promise<{
    session: { cwd?: string }
    events: readonly SessionEvent[]
  }>
}

/** Everything a back-fill run needs. */
export interface BackfillDeps {
  config: ResolvedConfig
  paths: LibraryPaths
  state: StateStore
  queue: KeyedQueue
  bounds: WalkBounds
  llm: LlmStream
  /** Route for the model calls; resolved by the caller. */
  model: { provider: string; model: string }
  /** Operator-visible warning sink. */
  warn: (message: unknown) => void
  /** Abandons the run. */
  signal: AbortSignal
  /** Reader over stored logs; without it this module does nothing. */
  query: SessionLogReader | undefined
  /** Resolve a project from a session's recorded working directory. */
  projectOf: (cwd: string | undefined) => ProjectTarget | null
}

/** What one back-fill pass did. */
export interface BackfillReport {
  /** Sessions whose log was read. */
  sessions: number
  /** Chunks distilled — one gap can take several. */
  chunks: number
  /** Facts appended. */
  facts: number
  /** Gaps that failed or were abandoned, with reasons. */
  failures: string[]
}

/** One contiguous slice of a gap, ready to distil. */
export interface Chunk {
  /** First sequence in the slice. */
  from: number
  /** Last sequence in the slice. */
  to: number
  /** Rendered conversation. */
  text: string
  /** Turns started inside the slice. */
  turns: number
  /** ISO date of the slice's first event, or undefined when unknown. */
  eventDate: string | undefined
}

/**
 * Cut entries into byte-bounded chunks, keeping every chunk contiguous in time.
 * @param entries - folded lines in ascending order.
 * @param turnSeqs - sequences of `turn/start` events.
 * @param maxBytes - byte bound per chunk.
 * @returns contiguous slices covering every entry exactly once.
 */
export function chunkEntries(
  entries: readonly TranscriptEntry[],
  turnSeqs: readonly number[],
  maxBytes: number,
): Chunk[] {
  const chunks: Chunk[] = []
  let current: TranscriptEntry[] = []
  let used = 0
  const flush = (): void => {
    if (current.length === 0) return
    const from = (current[0] as TranscriptEntry).seq
    const to = (current[current.length - 1] as TranscriptEntry).seq
    const firstTime = (current[0] as TranscriptEntry).time
    chunks.push({
      from,
      to,
      text: current.map(renderEntry).join('\n'),
      turns: turnSeqs.filter(seq => seq >= from && seq <= to).length,
      eventDate: typeof firstTime === 'number' ? new Date(firstTime).toISOString().slice(0, 10) : undefined,
    })
    current = []
    used = 0
  }
  for (const entry of entries) {
    const cost = Buffer.byteLength(renderEntry(entry), 'utf8') + 1
    // A single oversized line is taken alone; the renderer is what truncates.
    if (current.length > 0 && used + cost > maxBytes) flush()
    current.push(entry)
    used += cost
  }
  flush()
  return chunks
}

/** Fold one stored event range into transcript entries and turn positions. */
function foldRange(
  events: readonly SessionEvent[],
  gap: GapRange,
): { entries: TranscriptEntry[]; turnSeqs: number[] } {
  const inRange = events.filter(event => event.seq >= gap.from && event.seq <= gap.to)
  const entries: TranscriptEntry[] = []
  const turnSeqs: number[] = []
  for (const event of inRange) {
    if (event.type === 'turn/start') turnSeqs.push(event.seq)
    for (const entry of entriesOf(event)) entries.push(entry)
  }
  return { entries, turnSeqs }
}

/** Distil one gap, chunk by chunk, shrinking it as it goes. */
async function backfillGap(
  deps: BackfillDeps,
  session: string,
  gap: GapEntry,
  events: readonly SessionEvent[],
  project: ProjectTarget,
  report: BackfillReport,
): Promise<void> {
  // The cursor is authoritative: a range it already covers has been distilled,
  // so paying it again would buy the same knowledge twice under new wording.
  const cursor = await deps.state.cursorOf(session)
  if (gap.to <= cursor) {
    await deps.state.consumeGap(session, gap.to)
    return
  }
  const owed: GapRange = { from: Math.max(gap.from, cursor + 1), to: gap.to }

  const { entries, turnSeqs } = foldRange(events, owed)
  if (entries.length === 0) {
    // Nothing readable in the range: nothing owed, so stop counting it.
    await deps.state.consumeGap(session, gap.to)
    return
  }

  for (const chunk of chunkEntries(entries, turnSeqs, deps.config.distill.maxInputBytes)) {
    if (deps.signal.aborted) break
    const window: TranscriptWindow = { text: chunk.text, toSeq: chunk.to, turns: chunk.turns, truncated: false }
    const outcome = await distillWindow(deps, project, session, window, {
      cursor: chunk.from - 1,
      origin: 'backfill',
      gap: { from: gap.from, to: gap.to },
      eventDate: chunk.eventDate,
    })
    report.chunks += 1

    if (outcome.status === 'written') {
      report.facts += outcome.facts
      // Advancing the cursor is what stops the same range from being bought
      // again: without it every reload re-detects the gap the cursor never
      // covered, even though a back-fill already read it.
      await deps.state.setCursor(session, chunk.to, new Date().toISOString())
      await deps.state.consumeGap(session, chunk.to)
      continue
    }
    if (!outcome.retryable) {
      // An unusable answer would earn the same reply next night; consume it.
      await deps.state.setCursor(session, chunk.to, new Date().toISOString())
      await deps.state.consumeGap(session, chunk.to)
      report.failures.push(`${session} #${chunk.from}-${chunk.to}: ${outcome.error ?? 'unusable answer'}`)
      continue
    }
    await deps.state.failGap(session, { from: chunk.from, to: chunk.to }, outcome.error ?? 'unknown')
    report.failures.push(`${session} #${chunk.from}-${chunk.to}: ${outcome.error ?? 'unknown'}`)
    // A provider failure leaves the rest for the next night rather than burning
    // the whole budget on one session.
    break
  }
}

/**
 * Back-fill outstanding gaps, up to the configured nightly session limit.
 * @param deps - configuration, storage, model route, reader, and cancellation.
 * @returns what the pass did.
 */
export async function runBackfill(deps: BackfillDeps): Promise<BackfillReport> {
  const report: BackfillReport = { sessions: 0, chunks: 0, facts: 0, failures: [] }
  if (deps.query === undefined || !deps.config.nightly.backfill) return report

  const pending = await deps.state.listGaps()
  if (pending.length === 0) return report

  const logs = new Map<string, { events: readonly SessionEvent[]; project: ProjectTarget | null }>()
  const visited = new Set<string>()

  for (const { session, gap } of pending) {
    if (deps.signal.aborted) break
    if (!visited.has(session)) {
      if (visited.size >= deps.config.nightly.maxBackfills) break
      visited.add(session)
    }

    let log = logs.get(session)
    if (log === undefined) {
      try {
        const snapshot = await deps.query.readSession(session)
        log = { events: snapshot.events, project: deps.projectOf(snapshot.session.cwd) }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        await deps.state.failGap(session, gap, message)
        report.failures.push(`${session}: ${message}`)
        continue
      }
      logs.set(session, log)
      report.sessions += 1
    }

    // A session may belong to a project this plugin has never written to.
    await ensureDir(log.project === null ? deps.paths.projects : log.project.dir)
    if (log.project === null) {
      // A session header's working directory never changes, so this gap can
      // never be paid: drop it now instead of retrying it three nights running.
      await deps.state.consumeGap(session, gap.to)
      report.failures.push(`${session}: no working directory`)
      continue
    }
    await backfillGap(deps, session, gap, log.events, log.project, report)
  }

  return report
}
