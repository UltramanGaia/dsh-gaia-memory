/**
 * Nightly reconciliation: make the stored facts agree with each other.
 *
 * A memory library accumulates contradictions simply by being written over
 * days. A fact recorded on Monday ("the back-fill is not implemented") is still
 * standing on Tuesday after the feature shipped, and a reader — model or human —
 * has no way to tell which of two facts is current. Append-only storage buys
 * safety and pays for it in staleness.
 *
 * Two passes fix that, in order:
 *
 * 1. **Deterministic duplicates.** The same claim written twice under different
 *    wording is found by character-bigram similarity. No model, no cost, and it
 *    catches the common case: the same knowledge distilled from two windows.
 * 2. **Model reconciliation.** What similarity cannot see — a fact that another
 *    fact *contradicts* rather than repeats — needs judgement. One call per
 *    scope lists the standing anchors and asks which ones no longer stand.
 *
 * Neither pass deletes: it strikes the fact through and records what replaced
 * it, and the ordinary nightly prune removes it after the retention window.
 *
 * @module dsh-gaia-memory/distill/reconcile
 */

import type { ResolvedConfig } from '../config.ts'
import type { LibraryPaths } from '../paths.ts'
import type { KeyedQueue } from '../queue.ts'
import type { StateStore } from '../state.ts'
import { scanScope, writeTopic } from '../store.ts'
import type { ScannedTopic, WalkBounds } from '../store.ts'
import { retireFact } from '../topic.ts'
import type { TopicDoc } from '../topic.ts'
import { collectAnswer, JSON_RETRY_SUFFIX, oneShot } from './llm.ts'
import type { LlmStream } from './llm.ts'
import { BUILTIN_NIGHTLY_RECONCILE, fillTemplate, loadPrompt } from './prompt.ts'
import { parseReconcileAnswer } from './protocol.ts'
import type { RetireOp } from './protocol.ts'

/** Similarity at which two claims are treated as one statement. */
const DUPLICATE_THRESHOLD = 0.82

/** Byte bound for the fact list embedded in one reconciliation prompt. */
const REVIEW_BUDGET = 24_000

/**
 * Facts per reconciliation call.
 *
 * A long list makes the model reason in prose instead of answering. Measured on
 * this library: a batch of 40 facts returned no JSON twice in a row, while
 * batches of 3–15 answered correctly most of the time. Size is not the whole
 * story — one batch of 14 failed while one of 15 succeeded — so batching raises
 * the odds rather than guaranteeing them. The remaining defence is the retry and
 * the journal line, and a stronger `nightly.model` if the profile has one.
 */
const REVIEW_BATCH = 15

/** One standing fact, with where it lives. */
export interface ReviewEntry {
  /** Topic file relative to the scope directory. */
  rel: string
  /** Fact anchor. */
  anchor: string
  /** Claim text. */
  text: string
  /** Date the claim was recorded, `YYYY-MM-DD` when known. */
  date: string | undefined
}

/** Everything a reconciliation run needs. */
export interface ReconcileDeps {
  config: ResolvedConfig
  paths: LibraryPaths
  state: StateStore
  queue: KeyedQueue
  bounds: WalkBounds
  llm: LlmStream
  /** Route for the model call; resolved by the caller. */
  model: { provider: string; model: string }
  /** Operator-visible warning sink. */
  warn: (message: unknown) => void
  /** Abandons the run. */
  signal: AbortSignal
}

/** What one scope's reconciliation did. */
export interface ReconcileReport {
  /** Standing facts the model was shown. */
  reviewed: number
  /** Facts retired because an equivalent one already existed. */
  duplicates: number
  /** Facts retired because the model found them superseded or outdated. */
  retired: number
  /** Reasons the pass did not complete. */
  failures: string[]
}

/** Character bigrams of a claim, used for the similarity check. */
function bigrams(text: string): Set<string> {
  const folded = text.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase()
  const grams = new Set<string>()
  for (let index = 0; index + 1 < folded.length; index += 1) grams.add(folded.slice(index, index + 2))
  return grams
}

/**
 * Jaccard similarity of two claims' character bigrams.
 * @param left - one claim.
 * @param right - the other claim.
 * @returns a value in `[0, 1]`; 1 means the bigram sets are identical.
 */
export function similarity(left: string, right: string): number {
  if (left === right) return 1
  const a = bigrams(left)
  const b = bigrams(right)
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared += 1
  return shared / (a.size + b.size - shared)
}

/**
 * Find claims that state the same thing under different wording.
 *
 * The first occurrence survives and every later one is retired against it, so
 * the choice is stable across runs rather than depending on which fact the
 * comparison happened to start from.
 * @param entries - standing facts in scan order.
 * @param threshold - similarity at which two claims are one.
 * @returns one retirement per duplicate.
 */
export function findDuplicates(
  entries: readonly ReviewEntry[],
  threshold = DUPLICATE_THRESHOLD,
): { anchor: string; by: string; rel: string }[] {
  const duplicates: { anchor: string; by: string; rel: string }[] = []
  const survivors: ReviewEntry[] = []
  for (const entry of entries) {
    const match = survivors.find(candidate => similarity(candidate.text, entry.text) >= threshold)
    if (match === undefined) {
      survivors.push(entry)
      continue
    }
    duplicates.push({ anchor: entry.anchor, by: match.anchor, rel: entry.rel })
  }
  return duplicates
}

/** Recover the date a fact was recorded, from its provenance or its file. */
function dateOf(fact: { provenance: string }, doc: TopicDoc): string | undefined {
  const match = /(\d{4}-\d{2}-\d{2})/.exec(fact.provenance)
  if (match !== null) return match[1]
  return doc.updated.length >= 10 ? doc.updated.slice(0, 10) : undefined
}

/** Collect every standing fact of a scanned scope, oldest first. */
function standing(scope: readonly ScannedTopic[]): ReviewEntry[] {
  const entries: ReviewEntry[] = []
  for (const topic of scope) {
    for (const fact of topic.doc.facts) {
      if (fact.superseded) continue
      entries.push({ rel: topic.rel, anchor: fact.anchor, text: fact.text, date: dateOf(fact, topic.doc) })
    }
  }
  // Oldest first: a reviewer reads the history in the order it happened, and the
  // newer fact of a contradiction is the one that should win.
  return entries.sort((left, right) => (left.date ?? '').localeCompare(right.date ?? ''))
}

/** Apply retirements to the documents that hold them, writing only what changed. */
async function retire(
  deps: ReconcileDeps,
  scopeDir: string,
  kind: 'project' | 'global',
  topics: readonly ScannedTopic[],
  ops: readonly RetireOp[],
  now: string,
): Promise<number> {
  const byAnchor = new Map<string, ScannedTopic>()
  for (const topic of topics) {
    for (const fact of topic.doc.facts) byAnchor.set(fact.anchor, topic)
  }
  const touched = new Set<ScannedTopic>()
  let count = 0
  for (const op of ops) {
    const topic = byAnchor.get(op.anchor)
    if (topic === undefined) continue
    const note = op.by === undefined ? `已过时：${op.why}` : `被 ^${op.by} 推翻${op.why.length > 0 ? `：${op.why}` : ''}`
    if (!retireFact(topic.doc, op.anchor, note)) continue
    touched.add(topic)
    count += 1
  }
  for (const topic of touched) {
    topic.doc.updated = now
    await deps.queue.run(scopeDir, () => writeTopic(scopeDir, topic.rel, topic.doc, kind))
  }
  return count
}

/**
 * Reconcile one scope's facts.
 * @param deps - configuration, storage, model route, and cancellation.
 * @param scopeDir - absolute scope directory.
 * @param kind - which library this scope is.
 * @param label - human-facing scope name, used in the prompt.
 * @param now - the run's clock.
 * @returns what the pass did.
 */
export async function reconcileScope(
  deps: ReconcileDeps,
  scopeDir: string,
  kind: 'project' | 'global',
  label: string,
  now: Date,
): Promise<ReconcileReport> {
  const report: ReconcileReport = { reviewed: 0, duplicates: 0, retired: 0, failures: [] }
  if (!deps.config.nightly.reconcile) return report

  let topics: ScannedTopic[]
  try {
    topics = await scanScope(scopeDir, deps.bounds)
  } catch (error: unknown) {
    report.failures.push(String(error))
    return report
  }
  const entries = standing(topics)
  if (entries.length < deps.config.nightly.reconcileAbove) return report

  const nowIso = now.toISOString()

  // Pass 1: the same claim under different wording, found without a model.
  const duplicates = findDuplicates(entries)
  if (duplicates.length > 0) {
    report.duplicates = await retire(
      deps,
      scopeDir,
      kind,
      topics,
      duplicates.map(duplicate => ({ anchor: duplicate.anchor, by: duplicate.by, why: '' })),
      nowIso,
    )
  }

  // Pass 2: contradictions, which need judgement.
  const remaining = standing(topics)
  if (remaining.length < deps.config.nightly.reconcileAbove) {
    report.failures.push(...(duplicates.length > 0 ? ['model pass skipped: too few facts left'] : []))
    return report
  }

  const listed = remaining.slice(0, deps.config.nightly.maxFactsToReview)
  report.reviewed = listed.length
  const template = await loadPrompt(deps.paths, 'nightly-reconcile.md', BUILTIN_NIGHTLY_RECONCILE)
  const known = new Set(remaining.map(entry => entry.anchor))

  for (let start = 0; start < listed.length; start += REVIEW_BATCH) {
    if (deps.signal.aborted) break
    const batch = listed.slice(start, start + REVIEW_BATCH)
    const rendered: string[] = []
    let used = 0
    for (const entry of batch) {
      const line = `- ^${entry.anchor} [${entry.rel}] @${entry.date ?? '未知'} ${entry.text}`
      const cost = Buffer.byteLength(line, 'utf8') + 1
      if (used + cost > REVIEW_BUDGET) break
      used += cost
      rendered.push(line)
    }
    const prompt = fillTemplate(template.text, {
      scope: label,
      count: String(rendered.length),
      facts: rendered.join('\n'),
    })

    let answer
    try {
      answer = await collectAnswer(deps.llm, {
        provider: deps.model.provider,
        model: deps.model.model,
        system: '你是一个只输出 JSON 的记忆一致性核查器。',
        messages: oneShot(prompt, '你是一个只输出 JSON 的记忆一致性核查器。'),
        maxTokens: 2048,
        signal: deps.signal,
      })
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      await deps.state.appendLog({
        at: nowIso,
        kind: 'reconcile',
        project: scopeDir,
        reviewed: batch.length,
        ok: false,
        error: `${label}: ${message}`,
      })
      report.failures.push(`${label}: ${message}`)
      continue
    }

    let parsed = parseReconcileAnswer(answer.text, known)
    if (!parsed.ok && !answer.truncated && !deps.signal.aborted) {
      // One corrective retry: a nightly pass has no second attempt until tomorrow.
      try {
        const retry = await collectAnswer(deps.llm, {
          provider: deps.model.provider,
          model: deps.model.model,
          system: '你是一个只输出 JSON 的记忆一致性核查器。',
          messages: oneShot(prompt + JSON_RETRY_SUFFIX, '你是一个只输出 JSON 的记忆一致性核查器。'),
          maxTokens: 2048,
          signal: deps.signal,
        })
        answer = { text: retry.text, tokens: { in: answer.tokens.in + retry.tokens.in, out: answer.tokens.out + retry.tokens.out }, truncated: retry.truncated }
        parsed = parseReconcileAnswer(answer.text, known)
      } catch {
        // The original failure stands.
      }
    }
    const failure = parsed.ok
      ? undefined
      : `${label}: ${parsed.error}${answer.truncated ? '（回答被 maxTokens 截断）' : ''}`
    // Apply before journaling so the line reports what this batch did, not the
    // running total it started from.
    const applied = parsed.ok && parsed.ops.length > 0
      ? await retire(deps, scopeDir, kind, topics, parsed.ops, nowIso)
      : 0
    report.retired += applied
    await deps.state.appendLog({
      at: nowIso,
      kind: 'reconcile',
      project: scopeDir,
      reviewed: batch.length,
      retired: applied,
      tokens: { in: answer.tokens.in, out: answer.tokens.out },
      ok: parsed.ok,
      ...(failure === undefined ? {} : { error: failure }),
    })
    if (!parsed.ok) report.failures.push(failure ?? 'unknown')
  }
  return report
}

/** Render a scope's standing facts, for diagnostics and tests. */
export function renderReviewList(entries: readonly ReviewEntry[]): string {
  return entries.map(entry => `- ^${entry.anchor} [${entry.rel}] @${entry.date ?? '未知'} ${entry.text}`).join('\n')
}

/** Re-export the document type used by the retirement helper. */
export type { TopicDoc }
