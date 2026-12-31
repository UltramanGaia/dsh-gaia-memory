/**
 * The index a scope presents: one line per topic, grouped by directory.
 *
 * Written to `index.md` on disk so a person can read the map, and rendered from
 * the same function for injection so the file and the prompt cannot disagree.
 * A line carries exactly what a model needs to decide whether to open the file:
 * subject, one-line summary, fact count, last-updated day.
 *
 * @module dsh-gaia-memory/index-gen
 */

import { rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { INDEX_FILE } from './paths.ts'
import type { WalkBounds } from './store.ts'
import { scanScope } from './store.ts'
import type { TopicDoc } from './topic.ts'

/** Longest summary excerpt shown on an index line. */
const SUMMARY_LIMIT = 60

/** Shorten one claim to a single index line. */
function excerpt(doc: TopicDoc): string {
  const active = doc.facts.find(fact => !fact.superseded)
  if (active === undefined) return doc.facts.length > 0 ? '（内容已被取代）' : '（暂无事实）'
  const text = active.text.replace(/\s+/g, ' ')
  return text.length <= SUMMARY_LIMIT ? text : `${text.slice(0, SUMMARY_LIMIT)}…`
}

/** `YYYY-MM-DD` date part of a timestamp. */
function dateOf(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  return match === null ? '？' : `${match[2]}-${match[3]}`
}

/** Count the facts that still stand. */
function activeCount(doc: TopicDoc): number {
  return doc.facts.filter(fact => !fact.superseded).length
}

/** Render one scope's index. */
export interface IndexRender {
  /** Markdown text, or an empty string when the scope holds no topics. */
  text: string
  /** Number of topic files behind the index. */
  topics: number
  /** Number of standing facts behind the index. */
  facts: number
  /** Topic paths the index lists, relative to the scope directory. */
  topicsPaths: string[]
}

/**
 * Render a scope's index text.
 * @param scopeDir - absolute scope directory.
 * @param label - human-facing name of the scope.
 * @param bounds - walk bounds.
 * @param now - ISO timestamp written into the header.
 * @param options.stamp - whether the volatile `更新：<time>` line is rendered.
 *   The injected section omits it so an unchanged index stays byte-identical
 *   across renders and does not append a system-message update every minute.
 * @returns the rendered index and its totals.
 */
export async function renderIndex(
  scopeDir: string,
  label: string,
  bounds: WalkBounds,
  now: string,
  options: { stamp?: boolean } = {},
): Promise<IndexRender> {
  const topics = await scanScope(scopeDir, bounds)
  if (topics.length === 0) return { text: '', topics: 0, facts: 0, topicsPaths: [] }

  const groups = new Map<string, string[]>()
  let facts = 0
  for (const topic of topics) {
    const group = dirname(topic.rel) === '.' ? '' : dirname(topic.rel)
    const line = `- [${topic.doc.title}](${topic.rel}) — ${excerpt(topic.doc)} · ${activeCount(topic.doc)} 条 · ${dateOf(topic.doc.updated)}`
    const bucket = groups.get(group)
    if (bucket === undefined) groups.set(group, [line])
    else bucket.push(line)
    facts += activeCount(topic.doc)
  }

  const lines = [
    `# ${label}`,
    '',
    `根目录：${scopeDir}`,
    options.stamp === false
      ? `${topics.length} 个主题 · ${facts} 条事实`
      : `更新：${now} · ${topics.length} 个主题 · ${facts} 条事实`,
    '',
  ]
  for (const [group, entries] of [...groups.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    lines.push(group === '' ? '## 根目录' : `## ${group}/`, ...entries, '')
  }
  return {
    text: `${lines.join('\n').trimEnd()}\n`,
    topics: topics.length,
    facts,
    topicsPaths: topics.map(topic => topic.rel),
  }
}

/**
 * Render a scope's index and persist it as `index.md`.
 * @param scopeDir - absolute scope directory.
 * @param label - human-facing name of the scope.
 * @param bounds - walk bounds.
 * @param now - ISO timestamp.
 * @returns the render result.
 */
export async function writeIndex(
  scopeDir: string,
  label: string,
  bounds: WalkBounds,
  now: string,
): Promise<IndexRender> {
  const rendered = await renderIndex(scopeDir, label, bounds, now)
  const target = join(scopeDir, INDEX_FILE)
  if (rendered.text.length === 0) return rendered
  const temporary = `${target}.tmp-${process.pid}`
  await writeFile(temporary, rendered.text, 'utf8')
  await rename(temporary, target)
  return rendered
}
