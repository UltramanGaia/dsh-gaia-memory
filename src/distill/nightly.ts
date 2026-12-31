/**
 * The nightly pass: the only place knowledge may be rewritten, retired, or
 * moved between layers.
 *
 * Daytime is append-only on purpose. A wrong fact written during a session has
 * nowhere to be corrected unless some pass with a wider view can rewrite it, and
 * that is this one. It does four things, in order:
 *
 * 1. **Prune** superseded facts whose file has not changed for the retention
 *    window, and delete topics left with nothing to say. No model involved.
 * 2. **Compress** topics that have grown long or have gone stale, rewriting many
 *    facts into fewer while preserving anchors and provenance.
 * 3. **Archive** project topics that were never surfaced anywhere once they are
 *    old enough, so unused memory costs nothing on every request.
 * 4. **Reconcile** the facts against each other: retire what a later fact
 *    replaced, what stopped being true, and what says the same thing twice.
 * 5. **Back-fill** event ranges the live feed never saw, by re-reading stored
 *    logs through `ctx.sessionQuery`.
 * 6. **Promote** experience that recurs across projects into `global/`. This is
 *    the only door to shared knowledge in the whole plugin.
 * 7. **Rebuild** every index that changed.
 *
 * @module dsh-gaia-memory/distill/nightly
 */

import { basename, join } from 'node:path'
import type { ModelRoute, ResolvedConfig } from '../config.ts'
import type { LibraryPaths } from '../paths.ts'
import { listProjectScopes } from '../paths.ts'
import { renderIndex, writeIndex } from '../index-gen.ts'
import type { KeyedQueue } from '../queue.ts'
import type { StateStore } from '../state.ts'
import { appendToTopic, archiveTopic, normalizeTopicPath, removeTopic, scanScope, writeTopic } from '../store.ts'
import type { ScannedTopic, WalkBounds } from '../store.ts'
import type { Fact, TopicDoc } from '../topic.ts'
import type { UsageJournal } from '../usage.ts'
import { runBackfill } from './backfill.ts'
import { reconcileScope } from './reconcile.ts'
import { cleanTopicTags } from './tags.ts'
import type { SessionLogReader } from './backfill.ts'
import { collectJson } from './llm.ts'
import type { LlmStream } from './llm.ts'
import type { ProjectTarget } from './session.ts'
import { BUILTIN_NIGHTLY_COMPRESS, BUILTIN_NIGHTLY_PROMOTE, fillTemplate, loadPrompt } from './prompt.ts'
import { parseCompressAnswer, parsePromoteAnswer } from './protocol.ts'

/** One library a nightly pass may touch. */
export interface NightlyScope {
  /** Absolute scope directory. */
  dir: string
  /** Human-facing label used in the index heading. */
  label: string
  /** Which layer this scope is. */
  kind: 'global' | 'project'
}

/** Everything a nightly run needs. */
export interface NightlyDeps {
  config: ResolvedConfig
  paths: LibraryPaths
  state: StateStore
  queue: KeyedQueue
  bounds: WalkBounds
  llm: LlmStream
  /** Route for the model calls; resolved by the caller. */
  model: ModelRoute
  /** Operator-visible warning sink. */
  warn: (message: unknown) => void
  /** Abandons the run. */
  signal: AbortSignal
  /** Surface journal; without it, nothing is archived for being unused. */
  usage?: UsageJournal
  /** Reader over stored session logs; without it, gaps cannot be back-filled. */
  query?: SessionLogReader
  /** Resolve a project from a session's recorded working directory. */
  projectOf?: (cwd: string | undefined) => ProjectTarget | null
}

/** What one nightly run did. */
export interface NightlySummary {
  /** Scopes inspected. */
  scopes: number
  /** Topics rewritten by compression. */
  compressed: number
  /** Facts physically removed as obsolete. */
  pruned: number
  /** Topics deleted because nothing survived. */
  dropped: number
  /** Facts promoted into `global/`. */
  promoted: number
  /** Topics moved out of the active tree because they were never surfaced. */
  archived: number
  /** Standing facts the reconciliation reviewed. */
  reviewed: number
  /** Topics whose tag list was rewritten. */
  tagsCleaned: number
  /** Facts retired because they were superseded, outdated, or duplicated. */
  retired: number
  /** Gap chunks distilled from stored logs. */
  backfilled: number
  /** Facts recovered by the back-fill. */
  factsBackfilled: number
  /** Standing facts across every scope afterwards. */
  facts: number
  /** Reasons compression was skipped, keyed by topic path. */
  failures: string[]
}

/** Days between two ISO timestamps. */
function ageInDays(iso: string, now: Date): number {
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return Number.POSITIVE_INFINITY
  return (now.getTime() - parsed) / 86_400_000
}

/** Facts that still stand. */
function active(doc: TopicDoc): Fact[] {
  return doc.facts.filter(fact => !fact.superseded)
}

/** Render the active facts as the model-facing list. */
function renderFacts(facts: readonly Fact[]): string {
  return facts.map(fact => `- ${fact.text} ^${fact.anchor}`).join('\n')
}

/**
 * Drop superseded facts once their file has settled.
 *
 * Per-fact timestamps are not tracked, so the file's own `updated` is the proxy:
 * a topic that was touched recently is still being reasoned about, and its
 * strikethroughs may be the context for what replaced them.
 * @param doc - the document to prune in place.
 * @param now - the run's clock.
 * @param retentionDays - how long a superseded fact is kept after the file settles.
 * @returns how many facts were removed.
 */
export function pruneSuperseded(doc: TopicDoc, now: Date, retentionDays: number): number {
  if (ageInDays(doc.updated, now) < retentionDays) return 0
  const before = doc.facts.length
  doc.facts = doc.facts.filter(fact => !fact.superseded)
  return before - doc.facts.length
}

/**
 * Decide whether a topic has earned a compression call.
 * @param doc - the topic.
 * @param now - the run's clock.
 * @param config - nightly thresholds.
 * @returns true when the topic is long enough or stale enough.
 */
export function needsCompression(doc: TopicDoc, now: Date, config: ResolvedConfig['nightly']): boolean {
  const standing = active(doc).length
  if (standing > config.compressAbove) return true
  // A short but untouched topic is not worth a model call; a stale long one is.
  return standing > 3 && ageInDays(doc.updated, now) > config.staleDays
}

/**
 * Apply a validated compaction result to a document.
 *
 * Only the standing facts are offered to the model, so only those can be
 * rewritten. Superseded facts are carried over untouched: compaction must not
 * resurrect a claim that was already retired.
 * @param doc - the document to update in place.
 * @param compressed - the validated answer.
 * @param now - ISO timestamp written to `updated`.
 * @returns whether the document actually changed.
 */
export function applyCompression(
  doc: TopicDoc,
  compressed: readonly { anchor: string; text: string; superseded: boolean; mergedAnchors: readonly string[] }[],
  now: string,
): boolean {
  const byAnchor = new Map(doc.facts.map(fact => [fact.anchor, fact]))
  const rewrite: Fact[] = []
  for (const entry of compressed) {
    const original = byAnchor.get(entry.anchor)
    if (original === undefined) return false
    const mergedNote = entry.mergedAnchors.length > 0
      ? ` · 合并自 ${entry.mergedAnchors.map(anchor => `^${anchor}`).join(' ')}`
      : ''
    rewrite.push({
      anchor: entry.anchor,
      text: entry.text,
      superseded: entry.superseded,
      provenance: `${original.provenance}${mergedNote}`,
    })
  }
  const carried = doc.facts.filter(fact => fact.superseded)
  const next = [...rewrite, ...carried]
  const changed = next.length !== doc.facts.length
    || next.some((fact, index) => doc.facts[index]?.text !== fact.text)
  if (!changed) return false
  doc.facts = next
  doc.updated = now
  return true
}

/**
 * Enumerate every library the pass may touch.
 * @param paths - resolved library paths.
 * @returns the global scope followed by every project scope.
 */
export function nightlyScopes(paths: LibraryPaths): NightlyScope[] {
  const scopes: NightlyScope[] = [{ dir: paths.global, label: '通用知识', kind: 'global' }]
  for (const dir of listProjectScopes(paths)) {
    scopes.push({ dir, label: `项目知识 — ${basename(dir)}`, kind: 'project' })
  }
  return scopes
}

/** The JSON shape a compaction answer must have, quoted back when repairing. */
const COMPRESS_FORMAT = [
  '{"facts":[{"anchor":"f-a1b2c3","text":"压缩后的陈述","superseded":false,"mergedAnchors":["f-d4e5f6"]}]}',
  '',
  '- anchor 必须来自给定列表，不能重复。',
  '- 合并时保留一条的锚点，被吸收的放进 mergedAnchors。',
  '- 至少保留 1 条。',
].join('\n')

/** The JSON shape a promotion answer must have, quoted back when repairing. */
const PROMOTE_FORMAT = [
  '{"facts":[{"claim":"通用陈述","title":"简短主题名","tags":["tag"]}]}',
  '',
  '- 最多 2 条；没有值得晋升的就输出 {"facts":[]}。',
].join('\n')

/** Most promotion model calls one night may spend. */
const MAX_PROMOTION_CALLS = 3

/** One tag whose facts recur across projects. */
interface PromotionBucket {
  /** The shared tag. */
  tag: string
  /** Facts carrying it, with the project each came from. */
  entries: { project: string; claim: string }[]
}

/**
 * Group project facts by tag and keep the tags that span enough projects.
 * @param pool - every standing project fact, keyed by tag.
 * @param promoteAfter - how many distinct projects make a tag a candidate.
 * @returns candidates, widest span first.
 */
export function promotionCandidates(
  pool: ReadonlyMap<string, { project: string; claim: string }[]>,
  promoteAfter: number,
): PromotionBucket[] {
  const candidates: PromotionBucket[] = []
  for (const [tag, entries] of pool) {
    const projects = new Set(entries.map(entry => entry.project))
    if (projects.size >= promoteAfter) candidates.push({ tag, entries })
  }
  return candidates.sort((left, right) =>
    new Set(right.entries.map(entry => entry.project)).size - new Set(left.entries.map(entry => entry.project)).size)
}

/** Ask the model whether one tag's cross-project facts are genuinely shared, and write what it confirms. */
async function promoteBucket(deps: NightlyDeps, bucket: PromotionBucket, now: Date): Promise<number> {
  const projects = [...new Set(bucket.entries.map(entry => entry.project))]
  const template = await loadPrompt(deps.paths, 'nightly-promote.md', BUILTIN_NIGHTLY_PROMOTE)
  const prompt = fillTemplate(template.text, {
    tag: bucket.tag,
    facts: bucket.entries.map(entry => `- [${entry.project}] ${entry.claim}`).join('\n'),
  })

  const outcome = await collectJson({
    llm: deps.llm,
    provider: deps.model.provider,
    model: deps.model.model,
    system: '你是一个只输出 JSON 的记忆晋升判定器。',
    prompt,
    maxTokens: 1024,
    signal: deps.signal,
    formatHint: PROMOTE_FORMAT,
    parse: (raw) => {
      const parsed = parsePromoteAnswer(raw)
      return parsed.ok ? { ok: true, value: parsed.facts } : { ok: false, error: parsed.error }
    },
  })
  if (!outcome.ok) {
    deps.warn(`promotion for tag ${bucket.tag}: ${outcome.error ?? 'unknown'}`)
    return 0
  }
  const parsed = { facts: outcome.value ?? [] }
  const date = now.toISOString().slice(0, 10)
  let written = 0
  for (const fact of parsed.facts) {
    if (deps.signal.aborted) break
    const rel = normalizeTopicPath(fact.title, bucket.tag)
    const outcome = await deps.queue.run(deps.paths.global, () => appendToTopic(
      deps.paths.global,
      rel,
      { title: fact.title, tags: fact.tags.length > 0 ? fact.tags : [bucket.tag] },
      [{
        text: fact.claim,
        confidence: 'inferred',
        session: 'nightly',
        seq: 0,
        provenance: `晋升自 ${projects.join(', ')} · ${date}`,
      }],
      now.toISOString(),
      'global',
    ))
    written += outcome.added.length
  }
  return written
}

/** Compress one topic, returning the failure reason or undefined on success. */
async function compressTopic(
  deps: NightlyDeps,
  scope: NightlyScope,
  topic: ScannedTopic,
  now: Date,
): Promise<string | undefined> {
  const standing = active(topic.doc)
  if (standing.length === 0) return 'no standing facts'
  const template = await loadPrompt(deps.paths, 'nightly-compress.md', BUILTIN_NIGHTLY_COMPRESS)
  const prompt = fillTemplate(template.text, {
    title: topic.doc.title,
    facts: renderFacts(standing),
    count: String(standing.length),
    tags: topic.doc.tags.join(', '),
  })

  const known = new Set(standing.map(fact => fact.anchor))
  const outcome = await collectJson({
    llm: deps.llm,
    provider: deps.model.provider,
    model: deps.model.model,
    system: '你是一个只输出 JSON 的记忆压缩器。',
    prompt,
    maxTokens: 2048,
    signal: deps.signal,
    formatHint: COMPRESS_FORMAT,
    parse: (raw) => {
      const parsed = parseCompressAnswer(raw, known)
      return parsed.ok ? { ok: true, value: parsed.facts } : { ok: false, error: parsed.error }
    },
  })
  if (!outcome.ok || outcome.value === undefined) return outcome.error ?? 'unusable answer'
  const parsed = { facts: outcome.value }
  const changed = applyCompression(topic.doc, parsed.facts, now.toISOString())
  if (!changed) return undefined
  await writeTopic(scope.dir, topic.rel, topic.doc, scope.kind)
  return undefined
}

/**
 * Run one nightly pass.
 * @param deps - configuration, storage, model route, and cancellation.
 * @param now - the run's clock; defaults to the current time.
 * @returns what the pass did.
 */
export async function runNightly(deps: NightlyDeps, now = new Date()): Promise<NightlySummary> {
  const summary: NightlySummary = {
    scopes: 0,
    compressed: 0,
    pruned: 0,
    dropped: 0,
    promoted: 0,
    archived: 0,
    reviewed: 0,
    tagsCleaned: 0,
    retired: 0,
    backfilled: 0,
    factsBackfilled: 0,
    facts: 0,
    failures: [],
  }
  const config = deps.config.nightly
  const scopes = nightlyScopes(deps.paths)
  summary.scopes = scopes.length

  // Every scope is pruned and re-indexed; only compression needs the model and
  // is therefore rationed across scopes.
  const candidates: { scope: NightlyScope; topic: ScannedTopic }[] = []
  const promotionPool = new Map<string, { project: string; claim: string }[]>()
  for (const scope of scopes) {
    let topics: ScannedTopic[]
    try {
      topics = await scanScope(scope.dir, deps.bounds)
    } catch (error: unknown) {
      deps.warn(error)
      continue
    }
    for (const topic of topics) {
      const removed = pruneSuperseded(topic.doc, now, config.supersededRetentionDays)
      if (removed > 0) {
        summary.pruned += removed
        await deps.queue.run(scope.dir, () => writeTopic(scope.dir, topic.rel, topic.doc, scope.kind))
      }
      if (active(topic.doc).length === 0 && topic.doc.facts.length === 0) {
        await deps.queue.run(scope.dir, () => removeTopic(scope.dir, topic.rel))
        summary.dropped += 1
        continue
      }
      // A project topic that no injected index ever listed is dead weight: it
      // costs a line on every request and has never informed anything.
      if (scope.kind === 'project' && deps.usage !== undefined && topic.doc.created.length > 0) {
        const surfaced = await deps.usage.lastSurfaced(basename(scope.dir))
        const born = topic.doc.created.length > 0 ? topic.doc.created : topic.doc.updated
        if (!surfaced.has(topic.rel) && ageInDays(born, now) > config.pruneAfterDays) {
          await deps.queue.run(scope.dir, () => archiveTopic(scope.dir, topic.rel, join(deps.paths.state, 'archived', basename(scope.dir))))
          summary.archived += 1
          continue
        }
      }
      if (needsCompression(topic.doc, now, config)) candidates.push({ scope, topic })
      if (scope.kind === 'project') {
        const project = basename(scope.dir)
        for (const tag of topic.doc.tags) {
          const bucket = promotionPool.get(tag)
          const entries = active(topic.doc).map(fact => ({ project, claim: fact.text }))
          if (entries.length === 0) continue
          if (bucket === undefined) promotionPool.set(tag, entries)
          else bucket.push(...entries)
        }
      }
    }
  }

  candidates.sort((left, right) => Date.parse(left.topic.doc.updated) - Date.parse(right.topic.doc.updated))
  for (const candidate of candidates.slice(0, config.maxTopicsPerNight)) {
    if (deps.signal.aborted) break
    const failure = await compressTopic(deps, candidate.scope, candidate.topic, now)
    if (failure !== undefined) {
      summary.failures.push(`${candidate.topic.rel}: ${failure}`)
      continue
    }
    summary.compressed += 1
  }

  if (config.reconcile) {
    for (const scope of scopes) {
      if (deps.signal.aborted) break
      const report = await reconcileScope(
        {
          config: deps.config,
          paths: deps.paths,
          state: deps.state,
          queue: deps.queue,
          bounds: deps.bounds,
          llm: deps.llm,
          model: deps.model,
          warn: deps.warn,
          signal: deps.signal,
        },
        scope.dir,
        scope.kind,
        scope.label,
        now,
      )
      summary.reviewed += report.reviewed
      summary.retired += report.retired + report.duplicates
      summary.failures.push(...report.failures)
    }
  }

  // Tag lists are the promotion buckets; a bloom of stale labels makes
  // cross-project matching meaningless. Clean them after facts are final.
  if (config.maxTags > 0 && config.maxTagTopicsPerNight > 0) {
    let budget = config.maxTagTopicsPerNight
    for (const scope of scopes) {
      if (deps.signal.aborted || budget <= 0) break
      const report = await cleanTopicTags(
        {
          config: deps.config,
          paths: deps.paths,
          state: deps.state,
          queue: deps.queue,
          bounds: deps.bounds,
          llm: deps.llm,
          model: deps.model,
          warn: deps.warn,
          signal: deps.signal,
        },
        scope.dir,
        scope.kind,
        scope.label,
        now,
        budget,
      )
      summary.tagsCleaned += report.cleaned
      summary.failures.push(...report.failures)
      budget -= report.cleaned
    }
  }

  if (deps.query !== undefined && deps.projectOf !== undefined && config.backfill) {
    const report = await runBackfill({
      config: deps.config,
      paths: deps.paths,
      state: deps.state,
      queue: deps.queue,
      bounds: deps.bounds,
      llm: deps.llm,
      model: deps.model,
      warn: deps.warn,
      signal: deps.signal,
      query: deps.query,
      projectOf: deps.projectOf,
    })
    summary.backfilled = report.chunks
    summary.factsBackfilled = report.facts
    summary.failures.push(...report.failures)
  }

  if (config.promote) {
    for (const bucket of promotionCandidates(promotionPool, config.promoteAfter).slice(0, MAX_PROMOTION_CALLS)) {
      if (deps.signal.aborted) break
      summary.promoted += await promoteBucket(deps, bucket, now)
    }
  }

  // Rebuild every index: pruning may have changed counts even where compression did not.
  for (const scope of scopes) {
    try {
      const rendered = await writeIndex(scope.dir, scope.label, deps.bounds, now.toISOString())
      summary.facts += rendered.facts
    } catch (error: unknown) {
      deps.warn(error)
    }
  }
  return summary
}

/**
 * Render one scope's index without writing it, for diagnostics.
 * @param deps - nightly dependencies (only paths and bounds are used).
 * @param scope - the scope to inspect.
 * @param now - the run's clock.
 * @returns the index text.
 */
export async function previewIndex(deps: Pick<NightlyDeps, 'paths' | 'bounds'>, scope: NightlyScope, now = new Date()): Promise<string> {
  return (await renderIndex(scope.dir, scope.label, deps.bounds, now.toISOString())).text
}
