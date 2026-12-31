/**
 * The system-prompt section that makes memory discoverable.
 *
 * The section is rendered per request from the *session's own* project, which is
 * why `PromptSection.text` is a function of `AssembleContext`: two sessions in
 * two projects must not see each other's knowledge. Rendering is cached per
 * scope because a directory scan per request would be wasteful, and invalidated
 * by this plugin whenever it writes.
 *
 * @module dsh-gaia-memory/inject
 */

import { readFile } from 'node:fs/promises'
import type { ResolvedConfig } from './config.ts'
import { renderIndex } from './index-gen.ts'
import type { LibraryPaths } from './paths.ts'
import type { WalkBounds } from './store.ts'
import type { ProjectTarget } from './distill/session.ts'
import type { UsageJournal } from './usage.ts'

/** Largest prefix of `text` whose UTF-8 encoding fits `maxBytes`. */
function truncateToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid
    else high = mid - 1
  }
  return { text: text.slice(0, low), truncated: true }
}

/** One cached render. */
interface CacheEntry {
  text: string
  at: number
  topics: string[]
}

/** Key used for a session with no project directory. */
const NO_PROJECT = '\u0000none'

/** Renders, caches, and synchronously serves the injected section. */
export class IndexInjector {
  /** One entry per scope directory; keys are absolute scope paths. */
  private readonly scopes = new Map<string, CacheEntry>()
  /** One entry per project section; kept apart from {@link scopes} so the two
   * key spaces cannot collide and nest an index inside itself. */
  private readonly sections = new Map<string, { text: string; at: number }>()
  private readonly pending = new Set<string>()

  /**
   * @param paths - resolved library paths.
   * @param config - resolved configuration (budgets and cache lifetime).
   * @param bounds - walk bounds for each scope.
   * @param journal - surface journal, so the nightly pass knows what was ever shown.
   */
  constructor(
    private readonly paths: LibraryPaths,
    private readonly config: ResolvedConfig,
    private readonly bounds: WalkBounds,
    private readonly journal?: UsageJournal,
  ) {}

  /** Key identifying one project's rendered section. */
  private keyOf(project: ProjectTarget | null): string {
    return project?.dir ?? NO_PROJECT
  }

  /** Drop every cached render; the next request rebuilds it. */
  invalidate(): void {
    this.scopes.clear()
    this.sections.clear()
  }

  /** Render a scope's index with caching, reporting the topics it listed. */
  private async indexOf(directory: string, label: string): Promise<{ text: string; topics: string[] }> {
    const now = Date.now()
    const cached = this.scopes.get(directory)
    if (cached !== undefined && now - cached.at < this.config.inject.cacheTtlMs) {
      return { text: cached.text, topics: cached.topics }
    }
    // Injected text must be a pure function of the memory content: a changing
    // clock would make every TTL refresh append a new system message.
    const rendered = await renderIndex(directory, label, this.bounds, new Date(now).toISOString(), { stamp: false })
    this.scopes.set(directory, { text: rendered.text, at: now, topics: rendered.topicsPaths })
    return { text: rendered.text, topics: rendered.topicsPaths }
  }

  /** Read the user's own rules file, when enabled. */
  private async rulesText(): Promise<string> {
    if (!this.config.inject.includeRules) return ''
    try {
      const text = (await readFile(this.paths.rules, 'utf8')).trim()
      return text.length > 0 ? text : ''
    } catch {
      return ''
    }
  }

  /**
   * Render the whole section for one project.
   * @param project - the session's project, or null when the session has no directory.
   * @returns the section text; empty when nothing is worth injecting.
   */
  async render(project: ProjectTarget | null): Promise<string> {
    const [globalScope, projectScope, rules] = await Promise.all([
      this.indexOf(this.paths.global, '通用知识'),
      project === null ? Promise.resolve({ text: '', topics: [] }) : this.indexOf(project.dir, `项目知识 — ${project.label}`),
      this.rulesText(),
    ])
    const globalIndex = globalScope.text
    const projectIndex = projectScope.text
    if (globalIndex.length === 0 && projectIndex.length === 0 && rules.length === 0) return ''
    // Recorded here, not at registration: only a section that actually carries
    // topics counts as having surfaced them.
    void this.journal?.record('global', globalScope.topics)
    if (project !== null) void this.journal?.record(project.slug, projectScope.topics)

    const budget = this.config.inject.maxBytes
    const header = [
      '# Gaia memory',
      '',
      `记忆库位置：${this.paths.root}`,
      '下面每一行是一个知识主题。当某个主题看起来与当前任务相关时，先用文件工具读取该文件再依据它行动；不要只凭索引行猜测内容。',
      '',
    ].join('\n')
    const parts: string[] = [header]
    let remaining = budget - Buffer.byteLength(header, 'utf8')

    // Priority is user rules, then shared knowledge, then this project: a
    // truncated project index still leaves the most reusable material intact.
    const append = (title: string, body: string, cap: number): void => {
      if (body.length === 0 || remaining <= 0) return
      const block = `## ${title}\n\n${body.trimEnd()}\n`
      const allowed = Math.min(remaining, cap)
      const fitted = truncateToBytes(block, allowed)
      parts.push(fitted.text)
      if (fitted.truncated) parts.push('（本节因注入预算被截断）\n')
      remaining -= Buffer.byteLength(fitted.text, 'utf8') + 1
    }

    if (rules.length > 0) append('自定义规则', rules, Math.max(1024, Math.floor(budget * 0.25)))
    if (globalIndex.length > 0) append('通用知识（global/）', globalIndex, Math.floor(budget * 0.5))
    if (projectIndex.length > 0) append('本项目知识', projectIndex, remaining)

    return parts.join('\n')
  }

  /**
   * Re-render one project's section and store it.
   * @param project - the session's project, or null.
   * @returns the rendered text.
   */
  async refresh(project: ProjectTarget | null): Promise<string> {
    const key = this.keyOf(project)
    if (this.pending.has(key)) return this.sections.get(key)?.text ?? ''
    this.pending.add(key)
    try {
      const text = await this.render(project)
      this.sections.set(key, { text, at: Date.now() })
      return text
    } finally {
      this.pending.delete(key)
    }
  }

  /**
   * Synchronously read one project's section, refreshing it in the background
   * when it is missing or stale.
   *
   * `PromptSection.text` cannot await, so the assembly always reads whatever
   * the last render produced and a refresh lands on a later request. The warm-up
   * calls at load and at agent creation make that gap rare in practice.
   * @param project - the session's project, or null.
   * @returns the cached text, or an empty string before the first render lands.
   */
  cached(project: ProjectTarget | null): string {
    const key = this.keyOf(project)
    const entry = this.sections.get(key)
    if (entry !== undefined && Date.now() - entry.at < this.config.inject.cacheTtlMs) return entry.text
    void this.refresh(project).catch(() => undefined)
    return entry?.text ?? ''
  }
}
