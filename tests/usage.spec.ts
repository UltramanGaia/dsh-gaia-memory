import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../src/config.ts'
import type { LlmStream } from '../src/distill/llm.ts'
import { runNightly } from '../src/distill/nightly.ts'
import { libraryPaths } from '../src/paths.ts'
import { KeyedQueue } from '../src/queue.ts'
import { StateStore } from '../src/state.ts'
import { writeTopic } from '../src/store.ts'
import { mergeFacts } from '../src/topic.ts'
import type { TopicDoc } from '../src/topic.ts'
import { UsageJournal } from '../src/usage.ts'

/** A scratch library with the directories the plugin expects. */
function library(): { root: string; paths: ReturnType<typeof libraryPaths> } {
  const root = mkdtempSync(join(tmpdir(), 'gaia-usage-'))
  const paths = libraryPaths(root)
  for (const directory of [paths.global, paths.projects, paths.state, paths.log, paths.prompts]) {
    mkdirSync(directory, { recursive: true })
  }
  return { root, paths }
}

/** A model that refuses to do anything; usage tests never need a real answer. */
function silent(): LlmStream {
  return {
    // eslint-disable-next-line require-yield
    async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
      throw new Error('not called')
    },
  }
}

describe('UsageJournal', () => {
  it('records a topic set once and ignores a repeat', async () => {
    const { paths } = library()
    const file = join(paths.log, 'usage.jsonl')
    const journal = new UsageJournal(file)

    await journal.record('alpha', ['a.md', 'b.md'])
    await journal.record('alpha', ['b.md', 'a.md'])
    await journal.record('beta', ['c.md'])

    const lines = readFileSync(file, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
  })

  it('reports the newest surface time per topic', async () => {
    const { paths } = library()
    const file = join(paths.log, 'usage.jsonl')
    const journal = new UsageJournal(file)
    await journal.record('alpha', ['a.md'])
    const first = await journal.lastSurfaced('alpha')
    expect(first.has('a.md')).toBe(true)

    // A different set writes a second line; the answer stays per topic.
    await journal.record('alpha', ['a.md', 'b.md'])
    const second = await journal.lastSurfaced('alpha')
    expect([...second.keys()].sort()).toEqual(['a.md', 'b.md'])
  })

  it('returns nothing for an unknown scope or a missing file', async () => {
    const { paths } = library()
    const journal = new UsageJournal(join(paths.log, 'usage.jsonl'))
    expect((await journal.lastSurfaced('alpha')).size).toBe(0)
  })
})

/** A topic document with one claim, dated in the past. */
function staleDoc(title: string, claim: string, created: string): TopicDoc {
  const doc: TopicDoc = { title, tags: ['x'], created, updated: created, preamble: '', facts: [] }
  mergeFacts(doc, [{ text: claim, confidence: 'stated', session: 'ses_old', seq: 1 }])
  return doc
}

describe('nightly archival', () => {
  it('archives a topic that was never surfaced and is old enough', async () => {
    const { root, paths } = library()
    const dir = join(paths.projects, 'alpha-00000001')
    mkdirSync(dir, { recursive: true })
    await writeTopic(dir, '没人看过的主题.md', staleDoc('没人看过的主题', '一条没人见过的知识。', '2026-01-01T00:00:00.000Z'), 'project')
    await writeTopic(dir, '被看过的主题.md', staleDoc('被看过的主题', '一条被注入过的知识。', '2026-01-01T00:00:00.000Z'), 'project')

    const journal = new UsageJournal(join(paths.log, 'usage.jsonl'))
    await journal.record('alpha-00000001', ['被看过的主题.md'])

    const config = resolveConfig(root, { nightly: { compressAbove: 99, pruneAfterDays: 30 } })
    const summary = await runNightly({
      config,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm: silent(),
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
      usage: journal,
    }, new Date('2026-12-28T00:00:00.000Z'))

    expect(summary.archived).toBe(1)
    expect(readdirSync(dir).filter(name => name.endsWith('.md') && name !== 'index.md')).toEqual(['被看过的主题.md'])
    expect(readdirSync(join(paths.state, 'archived', 'alpha-00000001'))).toEqual(['没人看过的主题.md'])
  })

  it('keeps an unused topic that is still young', async () => {
    const { root, paths } = library()
    const dir = join(paths.projects, 'beta-00000002')
    mkdirSync(dir, { recursive: true })
    await writeTopic(dir, '新主题.md', staleDoc('新主题', '刚写下的知识。', '2026-12-27T00:00:00.000Z'), 'project')

    const config = resolveConfig(root, { nightly: { compressAbove: 99, pruneAfterDays: 30 } })
    const summary = await runNightly({
      config,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm: silent(),
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
      usage: new UsageJournal(join(paths.log, 'usage.jsonl')),
    }, new Date('2026-12-28T00:00:00.000Z'))

    expect(summary.archived).toBe(0)
  })

  it('never archives from the global library', async () => {
    const { root, paths } = library()
    await writeTopic(paths.global, '通用.md', staleDoc('通用', '跨项目知识。', '2026-01-01T00:00:00.000Z'), 'global')

    const config = resolveConfig(root, { nightly: { compressAbove: 99, pruneAfterDays: 30 } })
    const summary = await runNightly({
      config,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm: silent(),
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
      usage: new UsageJournal(join(paths.log, 'usage.jsonl')),
    }, new Date('2026-12-28T00:00:00.000Z'))

    expect(summary.archived).toBe(0)
    expect(readdirSync(paths.global)).toContain('通用.md')
  })
})
