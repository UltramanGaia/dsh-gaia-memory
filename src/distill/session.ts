/**
 * One distillation: read a conversation range, ask a model what is worth keeping,
 * and append it to the project's topic files.
 *
 * Two invariants hold here and nowhere else:
 *
 * 1. **Project-only.** This module has no path to the global library. Global
 *    knowledge is reachable only through nightly promotion, so a single session
 *    cannot pollute every future one.
 * 2. **Append-only.** Existing facts are never rewritten or removed. Only the
 *    nightly pass may compress, retire, or promote, which is what gives a bad
 *    daytime write somewhere to be corrected.
 *
 * The prompt-and-write core is {@link distillWindow}, shared with the nightly
 * back-fill: a live window and a re-read stored window must be distilled by
 * exactly the same rules, or the two paths would drift in what they consider a
 * fact.
 *
 * @module dsh-gaia-memory/distill/session
 */

import type { ResolvedConfig } from '../config.ts'
import type { LibraryPaths } from '../paths.ts'
import { renderIndex, writeIndex } from '../index-gen.ts'
import type { KeyedQueue } from '../queue.ts'
import type { GapRange, StateStore } from '../state.ts'
import { appendToTopic, normalizeTopicPath } from '../store.ts'
import type { WalkBounds } from '../store.ts'
import { linesBySeq } from '../transcript.ts'
import type { TranscriptBuffer, TranscriptWindow } from '../transcript.ts'
import { collectAnswer, oneShot } from './llm.ts'
import type { LlmStream } from './llm.ts'
import { fillTemplate, BUILTIN_SESSION_DISTILL, loadPrompt } from './prompt.ts'
import { citedSeqs, parseDistillAnswer } from './protocol.ts'
import type { ProposedFact } from './protocol.ts'

export type { LlmStream } from './llm.ts'

/** Where one session's knowledge belongs. */
export interface ProjectTarget {
  /** Directory name under `projects/`. */
  slug: string
  /** Absolute project root. */
  root: string
  /** Human-facing label used in the index heading. */
  label: string
  /** Absolute scope directory for this project. */
  dir: string
}

/** Everything a distillation run needs. */
export interface SessionDistillDeps {
  config: ResolvedConfig
  paths: LibraryPaths
  state: StateStore
  queue: KeyedQueue
  bounds: WalkBounds
  llm: LlmStream
  /** Route to use; resolved by the caller from config or the session's own model. */
  model: { provider: string; model: string }
  /** Operator-visible warning sink. */
  warn: (message: unknown) => void
  /** Abandons the run, e.g. when the plugin unloads. */
  signal: AbortSignal
}

/** What one window produced. */
export interface WindowOutcome {
  status: 'written' | 'failed'
  /** Facts appended. */
  facts: number
  /** Proposals dropped as already known. */
  duplicates: number
  /** Proposals dropped by the deny list or the per-run cap. */
  skipped: number
  /** Failure reason. */
  error?: string
  /**
   * Whether repeating the run could help. A provider error is retryable; an
   * unusable answer is not, because the same prompt would earn the same reply.
   */
  retryable: boolean
}

/** What one window is being distilled for. */
export interface WindowOptions {
  /** Last sequence already covered before this window. */
  cursor: number
  /** Whether this range came from the live feed or from a stored log. */
  origin: 'live' | 'backfill'
  /** Events that will never be read for this session. */
  gap?: GapRange | undefined
  /** ISO date of the conversation itself, when it is not today. */
  eventDate?: string | undefined
}

/** What one run did. */
export type SessionDistillResult =
  | { status: 'skipped'; reason: string; toSeq: number; gap?: GapRange }
  | { status: 'written'; facts: number; duplicates: number; toSeq: number; gap?: GapRange }
  | { status: 'failed'; error: string; toSeq: number; gap?: GapRange }

/** Byte bound for the topic index embedded in the prompt. */
const INDEX_BUDGET = 6_000

/**
 * Identify the events a window cannot see.
 * @param cursor - last sequence already covered.
 * @param oldest - lowest sequence the window actually observed, or -1.
 * @returns the missing inclusive range, or undefined when nothing is missing.
 */
export function detectGap(cursor: number, oldest: number): GapRange | undefined {
  if (oldest < 0 || cursor + 1 >= oldest) return undefined
  return { from: cursor + 1, to: oldest - 1 }
}

/** Longest verbatim excerpt stored when the model supplied no usable quote. */
const EXCERPT_LIMIT = 80

/** Fold text to the shape used for quote containment. */
function foldForMatch(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase()
}

/**
 * Verify the evidence a proposal cites.
 *
 * A stored quote is a claim about what was said. If the model paraphrased, the
 * quote would be the one part of a fact that looks like evidence but cannot be
 * checked — so a quote that is not verbatim is replaced with a real excerpt of
 * the cited line, and a citation whose line is gone loses its quote entirely.
 * @param claimed - the model's quote, when it supplied one.
 * @param actual - the rendered text of the cited event.
 * @returns the quote to store, and whether it had to be replaced.
 */
export function verifyQuote(
  claimed: string | undefined,
  actual: string | undefined,
): { quote: string | undefined; replaced: boolean } {
  if (actual === undefined || actual.length === 0) return { quote: undefined, replaced: claimed !== undefined }
  const excerpt = actual.length <= EXCERPT_LIMIT ? actual : `${actual.slice(0, EXCERPT_LIMIT)}…`
  if (claimed === undefined || claimed.length === 0) return { quote: excerpt, replaced: false }
  const folded = foldForMatch(claimed)
  // Very short quotes match almost anything; they carry no evidentiary value.
  if (folded.length >= 8 && foldForMatch(actual).includes(folded)) return { quote: claimed, replaced: false }
  return { quote: excerpt, replaced: true }
}

/** Openings that mark a statement as being about the user's instruction. */
const NARRATION_OPENING = /^用户(决定|选择|要求|同意|确认|让|希望|指示|说)/
/** Words that mark a statement as being about this run rather than the world. */
const TASK_MARKER = /本次|这一轮|这轮|一次做完|接下来|已经完成|开始做|让我|按顺序|方案[A-Za-z0-9]|选项/

/**
 * Decide whether a claim narrates the work rather than stating knowledge.
 *
 * Both signals must be present: a statement about the user's instruction *and*
 * about this particular run. That combination is what makes a fact expire the
 * moment the task ends, while "用户要求所有回复用中文" survives — it is an
 * instruction, but not about one run.
 * @param claim - the proposed fact.
 * @returns true when the claim should be dropped as task narration.
 */
export function isTaskNarration(claim: string): boolean {
  return NARRATION_OPENING.test(claim) && TASK_MARKER.test(claim)
}

/** One proposal paired with the quote that survived verification. */
interface KeptFact {
  fact: ProposedFact
  quote: string | undefined
}

/** Group verified proposals by the topic file they belong to. */
function groupByTopic(kept: readonly KeptFact[]): Map<string, KeptFact[]> {
  const groups = new Map<string, KeptFact[]>()
  for (const entry of kept) {
    const rel = normalizeTopicPath(entry.fact.topic, entry.fact.title)
    const bucket = groups.get(rel)
    if (bucket === undefined) groups.set(rel, [entry])
    else bucket.push(entry)
  }
  return groups
}

/**
 * Distil one prepared window: prompt, model call, validation, append, journal.
 *
 * Cursor and gap bookkeeping stay with the caller, because the live path advances
 * a cursor and the back-fill path shrinks a gap.
 * @param deps - configuration, storage, model route, and cancellation.
 * @param project - where this session's knowledge belongs.
 * @param sessionId - session identity, recorded as provenance.
 * @param window - the rendered conversation and its covered range.
 * @param options - what the window is being distilled for.
 * @returns what the call produced.
 */
export async function distillWindow(
  deps: SessionDistillDeps,
  project: ProjectTarget,
  sessionId: string,
  window: TranscriptWindow,
  options: WindowOptions,
): Promise<WindowOutcome> {
  const startedAt = Date.now()
  const now = new Date().toISOString()
  const index = await renderIndex(project.dir, project.label, deps.bounds, now)
  const indexText = index.text.length > INDEX_BUDGET ? `${index.text.slice(0, INDEX_BUDGET)}\n（索引已截断）` : index.text
  const template = await loadPrompt(deps.paths, 'session-distill.md', BUILTIN_SESSION_DISTILL)
  const filled = fillTemplate(template.text, {
    index: indexText.length > 0 ? indexText : '（还没有任何主题）',
    conversation: window.text,
    project: project.root,
    scope: project.slug,
    maxFacts: String(deps.config.distill.maxFactsPerRun),
  })
  // The cap is appended rather than left to the prompt file: a customised prompt
  // that forgets it would overflow the answer and lose the whole run.
  const prompt = [
    filled.trimEnd(),
    '',
    '## 条数上限',
    '',
    `本次最多输出 ${deps.config.distill.maxFactsPerRun} 条事实。超过上限的内容会被丢弃，` +
      '输出过长会被截断、导致整次提炼作废。宁可少而准。',
  ].join('\n')

  let answer
  try {
    answer = await collectAnswer(deps.llm, {
      provider: deps.model.provider,
      model: deps.model.model,
      system: '你是一个只输出 JSON 的记忆提炼器。',
      messages: oneShot(prompt, '你是一个只输出 JSON 的记忆提炼器。'),
      maxTokens: deps.config.distill.maxTokens,
      signal: deps.signal,
    })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    await deps.state.appendLog({
      at: now,
      kind: 'session',
      origin: options.origin,
      session: sessionId,
      project: project.slug,
      range: [options.cursor, window.toSeq],
      ...(options.gap === undefined ? {} : { gap: [options.gap.from, options.gap.to] as [number, number] }),
      ok: false,
      error: message,
      ms: Date.now() - startedAt,
    })
    return { status: 'failed', facts: 0, duplicates: 0, skipped: 0, error: message, retryable: true }
  }

  const parsed = parseDistillAnswer(answer.text, citedSeqs(window.text))
  if (!parsed.ok) {
    // A truncated answer is a size problem, not a bad answer: it is worth
    // retrying rather than being written off for good.
    const failure = answer.truncated ? `${parsed.error} (answer truncated at maxTokens)` : parsed.error
    await deps.state.appendLog({
      at: now,
      kind: 'session',
      origin: options.origin,
      session: sessionId,
      project: project.slug,
      range: [options.cursor, window.toSeq],
      ...(options.gap === undefined ? {} : { gap: [options.gap.from, options.gap.to] as [number, number] }),
      tokens: { in: answer.tokens.in, out: answer.tokens.out },
      ok: false,
      error: failure,
      ms: Date.now() - startedAt,
    })
    return { status: 'failed', facts: 0, duplicates: 0, skipped: 0, error: failure, retryable: answer.truncated }
  }

  const denied = deps.config.denyContains
  const evidence = linesBySeq(window.text)
  let quotesReplaced = 0
  const kept = parsed.facts
    .filter(fact => !denied.some(needle => fact.claim.toLowerCase().includes(needle.toLowerCase())))
    .filter(fact => !(deps.config.distill.dropNarration && isTaskNarration(fact.claim)))
    .slice(0, deps.config.distill.maxFactsPerRun)
    .map((fact) => {
      const verified = verifyQuote(fact.quote, evidence.get(fact.seq))
      if (verified.replaced) quotesReplaced += 1
      return { fact, quote: verified.quote }
    })
  const skipped = parsed.facts.length - kept.length

  let written = 0
  let duplicates = 0
  if (kept.length > 0) {
    await deps.queue.run(project.dir, async () => {
      for (const [rel, entries] of groupByTopic(kept)) {
        const facts = entries.map(entry => entry.fact)
        const outcomes = entries
        const outcome = await appendToTopic(
          project.dir,
          rel,
          { title: facts[0]?.title ?? rel, tags: [...new Set(facts.flatMap(fact => fact.tags))] },
          outcomes.map(({ fact, quote }) => ({
            text: fact.claim,
            confidence: fact.confidence,
            session: sessionId,
            seq: fact.seq,
            ...(quote === undefined ? {} : { quote }),
            // A recovered fact must say so: it was written today about a
            // conversation that may be days old.
            ...(options.origin === 'backfill'
              ? { suffix: options.eventDate === undefined ? '补提炼' : `补提炼自 ${options.eventDate}` }
              : {}),
          })),
          now,
          'project',
        )
        written += outcome.added.length
        duplicates += outcome.duplicates
      }
      // The index is regenerated under the same serialization key so a reader
      // never sees a fresh topic file with a stale map.
      if (written > 0) await writeIndex(project.dir, project.label, deps.bounds, now)
    })
  }

  await deps.state.appendLog({
    at: now,
    kind: 'session',
    origin: options.origin,
    session: sessionId,
    project: project.slug,
    range: [options.cursor, window.toSeq],
    ...(options.gap === undefined ? {} : { gap: [options.gap.from, options.gap.to] as [number, number] }),
    facts: written,
    duplicates,
    skipped,
    ...(quotesReplaced === 0 ? {} : { quotesReplaced }),
    tokens: { in: answer.tokens.in, out: answer.tokens.out },
    ms: Date.now() - startedAt,
    ok: true,
  })
  return { status: 'written', facts: written, duplicates, skipped, retryable: false }
}

/**
 * Run one session distillation against the live buffer.
 * @param deps - configuration, storage, model route, and cancellation.
 * @param project - where this session's knowledge belongs.
 * @param sessionId - session identity, recorded as provenance and as the cursor key.
 * @param buffer - the session's accumulated conversation window.
 * @param options - a turn count from the session itself, for windows that started mid-session.
 * @returns what happened, including the sequence to advance to on success.
 */
export async function distillSession(
  deps: SessionDistillDeps,
  project: ProjectTarget,
  sessionId: string,
  buffer: TranscriptBuffer,
  options: { turns?: number } = {},
): Promise<SessionDistillResult> {
  const cursor = await deps.state.cursorOf(sessionId)
  const window = buffer.since(cursor, deps.config.distill.maxInputBytes)
  const gap = detectGap(cursor, buffer.oldestSeq)

  if (window.text.length === 0) {
    return { status: 'skipped', reason: 'no new text', toSeq: window.toSeq, ...(gap === undefined ? {} : { gap }) }
  }
  // A buffer created mid-session cannot count the turns that came before it, so
  // the caller may supply the session's own turn number instead.
  const turns = Math.max(window.turns, options.turns ?? 0)
  if (turns < deps.config.distill.minTurns) {
    return { status: 'skipped', reason: `only ${turns} turn(s)`, toSeq: window.toSeq, ...(gap === undefined ? {} : { gap }) }
  }

  const outcome = await distillWindow(deps, project, sessionId, window, {
    cursor,
    origin: 'live',
    gap,
  })
  const merged = gap === undefined ? {} : { gap }
  if (outcome.status === 'written' || !outcome.retryable) {
    // An unusable answer also advances: the window was read and answered, so
    // retrying would only spend tokens on the same reply.
    await deps.state.setCursor(sessionId, window.toSeq, new Date().toISOString())
  }
  if (outcome.status === 'written') {
    return { status: 'written', facts: outcome.facts, duplicates: outcome.duplicates, toSeq: window.toSeq, ...merged }
  }
  return { status: 'failed', error: outcome.error ?? 'unknown', toSeq: window.toSeq, ...merged }
}
