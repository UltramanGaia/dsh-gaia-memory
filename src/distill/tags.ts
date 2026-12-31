/**
 * Nightly tag maintenance.
 *
 * Tags are the bucket key for cross-project promotion, and they were append-only:
 * every distilled fact unioned its own tags into the topic, so a topic could
 * carry forty labels after a few sessions. A forty-tag topic joins forty
 * promotion buckets, which is both useless for grouping and misleading.
 *
 * Once a topic has more tags than `nightly.maxTags`, one model call re-selects
 * the labels that still describe its standing facts. The model may only choose
 * from the existing tags — this pass shrinks a vocabulary, it does not invent one.
 *
 * @module dsh-gaia-memory/distill/tags
 */

import type { ResolvedConfig } from '../config.ts'
import type { LibraryPaths } from '../paths.ts'
import type { KeyedQueue } from '../queue.ts'
import type { StateStore } from '../state.ts'
import { scanScope, writeTopic } from '../store.ts'
import type { ScannedTopic, WalkBounds } from '../store.ts'
import { collectJson } from './llm.ts'
import type { LlmStream } from './llm.ts'
import { BUILTIN_NIGHTLY_TAGS, fillTemplate, loadPrompt } from './prompt.ts'
import { parseTagsAnswer } from './protocol.ts'

/** Everything a tag-cleanup pass needs. */
export interface TagCleanupDeps {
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
}

/** What one scope's tag pass did. */
export interface TagCleanupReport {
  /** Topics whose tag list was rewritten. */
  cleaned: number
  /** Reasons a topic was left alone. */
  failures: string[]
}

/** Byte bound for the fact list in one tag prompt. */
const FACTS_BUDGET = 12_000

/**
 * Rewrite over-long tag lists in one scope.
 * @param deps - configuration, storage, model route, and cancellation.
 * @param scopeDir - absolute scope directory.
 * @param kind - which library this scope is.
 * @param label - human-facing scope name, used in the log.
 * @param now - the run's clock.
 * @param limit - how many topics this pass may call the model for.
 * @returns what the pass did.
 */
export async function cleanTopicTags(
  deps: TagCleanupDeps,
  scopeDir: string,
  kind: 'project' | 'global',
  label: string,
  now: Date,
  limit: number,
): Promise<TagCleanupReport> {
  const report: TagCleanupReport = { cleaned: 0, failures: [] }
  const maxTags = deps.config.nightly.maxTags
  if (limit <= 0) return report

  let topics: ScannedTopic[]
  try {
    topics = await scanScope(scopeDir, deps.bounds)
  } catch (error: unknown) {
    report.failures.push(`${label}: ${String(error)}`)
    return report
  }

  const candidates = topics
    .filter(topic => topic.doc.tags.length > maxTags)
    .sort((left, right) => right.doc.tags.length - left.doc.tags.length)
    .slice(0, limit)

  for (const topic of candidates) {
    if (deps.signal.aborted) break
    const facts = topic.doc.facts.filter(fact => !fact.superseded)
    const factText = facts.map(fact => `- ${fact.text}`).join('\n')
    const renderedFacts = factText.length <= FACTS_BUDGET ? factText : `${factText.slice(0, FACTS_BUDGET)}\n（事实过长，已截断）`
    const template = await loadPrompt(deps.paths, 'nightly-tags.md', BUILTIN_NIGHTLY_TAGS)
    const prompt = fillTemplate(template.text, {
      title: topic.doc.title,
      tags: topic.doc.tags.join(', '),
      count: String(topic.doc.tags.length),
      facts: renderedFacts,
      max: String(maxTags),
    })

    const outcome = await collectJson({
      llm: deps.llm,
      provider: deps.model.provider,
      model: deps.model.model,
      system: '你是一个只输出 JSON 的记忆标签整理器。',
      prompt,
      maxTokens: 512,
      signal: deps.signal,
      formatHint: `{"tags":["tag-one","tag-two"]}\n\n只能从当前标签里选，不要发明新标签，最多 ${maxTags} 个。`,
      parse: (raw) => {
        const parsed = parseTagsAnswer(raw, new Set(topic.doc.tags), maxTags)
        return parsed.ok ? { ok: true, value: parsed.tags } : { ok: false, error: parsed.error }
      },
    })
    if (!outcome.ok || outcome.value === undefined) {
      report.failures.push(`${label} ${topic.rel}: ${outcome.error ?? 'no tags returned'}`)
      continue
    }

    const next = outcome.value
    const unchanged = next.length === topic.doc.tags.length
      && next.every(tag => topic.doc.tags.includes(tag))
    if (unchanged) continue

    topic.doc.tags = next
    await deps.queue.run(scopeDir, () => writeTopic(scopeDir, topic.rel, topic.doc, kind))
    report.cleaned += 1
  }

  if (candidates.length > 0) {
    await deps.state.appendLog({
      at: now.toISOString(),
      kind: 'tags',
      project: scopeDir,
      reviewed: candidates.length,
      cleaned: report.cleaned,
      ok: report.failures.length === 0,
      ...(report.failures.length > 0 ? { error: report.failures.slice(0, 4).join(' | ') } : {}),
    })
  }
  return report
}
