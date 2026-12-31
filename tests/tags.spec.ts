import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../src/config.ts'
import type { LlmStream } from '../src/distill/llm.ts'
import { parseTagsAnswer } from '../src/distill/protocol.ts'
import { cleanTopicTags } from '../src/distill/tags.ts'
import { libraryPaths } from '../src/paths.ts'
import { KeyedQueue } from '../src/queue.ts'
import { StateStore } from '../src/state.ts'
import { readTopic, writeTopic } from '../src/store.ts'
import { mergeFacts } from '../src/topic.ts'
import type { TopicDoc } from '../src/topic.ts'

/** A scratch library with the directories the plugin expects. */
function library(): ReturnType<typeof libraryPaths> {
  const root = mkdtempSync(join(tmpdir(), 'gaia-tags-'))
  const paths = libraryPaths(root)
  for (const directory of [paths.global, paths.projects, paths.state, paths.log, paths.prompts]) {
    mkdirSync(directory, { recursive: true })
  }
  return paths
}

/** A model that answers with a fixed payload. */
function replying(payload: unknown): LlmStream {
  return {
    async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: JSON.stringify(payload) } as StreamChunk
    },
  }
}

/** A topic document with many tags. */
function doc(title: string, tags: readonly string[], claim = '一条事实。'): TopicDoc {
  const built: TopicDoc = {
    title,
    tags: [...tags],
    created: '2026-12-01T00:00:00.000Z',
    updated: '2026-12-01T00:00:00.000Z',
    preamble: '',
    facts: [],
  }
  mergeFacts(built, [{ text: claim, confidence: 'stated', session: 'ses_x', seq: 1 }])
  return built
}

/** Dependencies for one tag-cleanup pass. */
function depsFor(paths: ReturnType<typeof libraryPaths>, llm: LlmStream, maxTags = 3) {
  const config = resolveConfig(paths.root, { nightly: { maxTags, maxTagTopicsPerNight: 2 } })
  return {
    config,
    deps: {
      config,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm,
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
    },
  }
}

describe('parseTagsAnswer', () => {
  const known = new Set(['ssrf', 'security', 'whitelist'])

  it('accepts a subset of the existing tags', () => {
    expect(parseTagsAnswer('{"tags":["ssrf","security"]}', known, 5)).toEqual({ ok: true, tags: ['ssrf', 'security'] })
  })

  it('rejects an invented tag rather than growing the vocabulary', () => {
    const outcome = parseTagsAnswer('{"tags":["ssrf","新标签"]}', known, 5)
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.error).toContain('unknown tag')
  })

  it('caps the result at the configured maximum', () => {
    expect(parseTagsAnswer('{"tags":["ssrf","security","whitelist"]}', known, 2)).toEqual({
      ok: true,
      tags: ['ssrf', 'security'],
    })
  })

  it('rejects an answer with no tags array', () => {
    expect(parseTagsAnswer('{"ok":true}', known, 5).ok).toBe(false)
  })
})

describe('cleanTopicTags', () => {
  it('rewrites a topic that carries more tags than allowed', async () => {
    const paths = library()
    const dir = join(paths.projects, 'p1')
    mkdirSync(dir, { recursive: true })
    await writeTopic(dir, 'a.md', doc('SSRF 安全', ['ssrf', 'security', 'whitelist', 's3', 'imds']), 'project')

    const { deps } = depsFor(paths, replying({ tags: ['ssrf', 'security'] }))
    const report = await cleanTopicTags(deps, dir, 'project', '测试作用域', new Date('2026-12-31T00:00:00.000Z'), 5)

    expect(report.cleaned).toBe(1)
    expect(report.failures).toEqual([])
    expect((await readTopic(dir, 'a.md'))?.tags).toEqual(['ssrf', 'security'])
  })

  it('leaves a topic already within the limit untouched and asks no model', async () => {
    const paths = library()
    const dir = join(paths.projects, 'p2')
    mkdirSync(dir, { recursive: true })
    await writeTopic(dir, 'a.md', doc('小主题', ['a', 'b']), 'project')

    const llm: LlmStream = {
      // eslint-disable-next-line require-yield
      async *stream(): AsyncIterable<StreamChunk> {
        throw new Error('should not be called')
      },
    }
    const { deps } = depsFor(paths, llm)
    const report = await cleanTopicTags(deps, dir, 'project', 'x', new Date(), 5)
    expect(report.cleaned).toBe(0)
    expect(report.failures).toEqual([])
    expect((await readTopic(dir, 'a.md'))?.tags).toEqual(['a', 'b'])
  })

  it('keeps the old tags when the model invents one', async () => {
    const paths = library()
    const dir = join(paths.projects, 'p3')
    mkdirSync(dir, { recursive: true })
    const tags = ['ssrf', 'security', 'whitelist', 's3', 'imds']
    await writeTopic(dir, 'a.md', doc('SSRF 安全', tags), 'project')

    const { deps } = depsFor(paths, replying({ tags: ['ssrf', 'invented'] }))
    const report = await cleanTopicTags(deps, dir, 'project', 'x', new Date(), 5)
    expect(report.cleaned).toBe(0)
    expect(report.failures).toHaveLength(1)
    expect((await readTopic(dir, 'a.md'))?.tags).toEqual(tags)
  })

  it('honours the per-night topic budget', async () => {
    const paths = library()
    const dir = join(paths.projects, 'p4')
    mkdirSync(dir, { recursive: true })
    const tags = ['a', 'b', 'c', 'd', 'e']
    await writeTopic(dir, 'a.md', doc('一', tags), 'project')
    await writeTopic(dir, 'b.md', doc('二', tags), 'project')

    const { deps } = depsFor(paths, replying({ tags: ['a', 'b'] }))
    const report = await cleanTopicTags(deps, dir, 'project', 'x', new Date(), 1)
    expect(report.cleaned).toBe(1)
    const after = [await readTopic(dir, 'a.md'), await readTopic(dir, 'b.md')]
    expect(after.filter(topic => topic?.tags.length === 2)).toHaveLength(1)
  })
})
