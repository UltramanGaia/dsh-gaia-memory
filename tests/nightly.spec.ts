import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../src/config.ts'
import type { LlmStream } from '../src/distill/llm.ts'
import { applyCompression, needsCompression, promotionCandidates, pruneSuperseded, runNightly } from '../src/distill/nightly.ts'
import { parseCompressAnswer, parsePromoteAnswer } from '../src/distill/protocol.ts'
import { libraryPaths, listProjectScopes } from '../src/paths.ts'
import { KeyedQueue } from '../src/queue.ts'
import { StateStore } from '../src/state.ts'
import { readTopic, writeTopic } from '../src/store.ts'
import { anchorFor, mergeFacts } from '../src/topic.ts'
import type { TopicDoc } from '../src/topic.ts'

/** A scratch library with the directories the plugin expects. */
function library(): string {
  const root = mkdtempSync(join(tmpdir(), 'gaia-night-'))
  const paths = libraryPaths(root)
  for (const directory of [paths.global, paths.projects, paths.state, paths.log, paths.prompts]) {
    mkdirSync(directory, { recursive: true })
  }
  return root
}

/** A document with the given claims. */
function docOf(title: string, claims: readonly string[], updated = '2026-12-01T00:00:00.000Z'): TopicDoc {
  const doc: TopicDoc = { title, tags: ['deploy'], created: updated, updated, preamble: '', facts: [] }
  mergeFacts(doc, claims.map((text, index) => ({ text, confidence: 'stated' as const, session: 'ses_n', seq: index + 1 })))
  return doc
}

/** A model that answers with a fixed payload. */
function replying(payload: unknown): LlmStream {
  return {
    async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: JSON.stringify(payload) } as StreamChunk
    },
  }
}

describe('pruneSuperseded', () => {
  it('keeps a superseded fact while the file is still fresh', () => {
    const doc = docOf('部署', ['旧的切换方式', '新的切换方式'], '2026-12-20T00:00:00.000Z')
    doc.facts[0]!.superseded = true
    const removed = pruneSuperseded(doc, new Date('2026-12-28T00:00:00.000Z'), 30)
    expect(removed).toBe(0)
    expect(doc.facts).toHaveLength(2)
  })

  it('removes it once the file has settled past the retention window', () => {
    const doc = docOf('部署', ['旧的切换方式'], '2026-10-01T00:00:00.000Z')
    doc.facts[0]!.superseded = true
    const removed = pruneSuperseded(doc, new Date('2026-12-28T00:00:00.000Z'), 30)
    expect(removed).toBe(1)
    expect(doc.facts).toHaveLength(0)
  })
})

describe('needsCompression', () => {
  const config = resolveConfig('/tmp/x', { nightly: { compressAbove: 3, staleDays: 14 } }).nightly

  it('triggers on a long topic', () => {
    expect(needsCompression(docOf('a', ['1', '2', '3', '4'], '2026-12-27T00:00:00.000Z'), new Date('2026-12-28'), config)).toBe(true)
  })

  it('leaves a short fresh topic alone', () => {
    expect(needsCompression(docOf('a', ['1', '2'], '2026-12-27T00:00:00.000Z'), new Date('2026-12-28'), config)).toBe(false)
  })

  it('triggers on a stale topic that is still long enough to be worth a call', () => {
    expect(needsCompression(docOf('a', ['1', '2', '3', '4'], '2026-10-01T00:00:00.000Z'), new Date('2026-12-28'), config)).toBe(true)
  })
})

describe('parseCompressAnswer', () => {
  const known = new Set(['f-aaaaaa', 'f-bbbbbb'])

  it('accepts a merge that names both anchors', () => {
    const outcome = parseCompressAnswer(
      JSON.stringify({ facts: [{ anchor: 'f-aaaaaa', text: '合并后的说法', mergedAnchors: ['f-bbbbbb'] }] }),
      known,
    )
    expect(outcome.ok).toBe(true)
  })

  it('rejects a fabricated anchor', () => {
    const outcome = parseCompressAnswer(JSON.stringify({ facts: [{ anchor: 'f-cccccc', text: 'x' }] }), known)
    expect(outcome).toEqual({ ok: false, error: 'unknown anchor "f-cccccc"' })
  })

  it('rejects reusing an anchor twice', () => {
    const outcome = parseCompressAnswer(
      JSON.stringify({
        facts: [
          { anchor: 'f-aaaaaa', text: 'a' },
          { anchor: 'f-bbbbbb', text: 'b', mergedAnchors: ['f-aaaaaa'] },
        ],
      }),
      known,
    )
    expect(outcome.ok).toBe(false)
  })

  it('rejects a result that silently omits an anchor', () => {
    const outcome = parseCompressAnswer(
      JSON.stringify({ facts: [{ anchor: 'f-aaaaaa', text: '只剩一条' }] }),
      known,
    )
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.error).toContain('dropped 1 anchor')
    expect(outcome.error).toContain('f-bbbbbb')
  })

  it('rejects an empty result, because compaction may not erase a topic', () => {
    expect(parseCompressAnswer('{"facts":[]}', known)).toEqual({ ok: false, error: 'compaction may not empty a topic' })
  })
})

describe('applyCompression', () => {
  it('rewrites the claim but keeps the anchor and provenance', () => {
    const doc = docOf('部署', ['迁移要先于备份。', '回滚窗口 30 分钟。'])
    const primary = doc.facts[0]!
    const absorbed = doc.facts[1]!
    const changed = applyCompression(
      doc,
      [{ anchor: primary.anchor, text: '迁移先于备份，回滚窗口 30 分钟。', superseded: false, mergedAnchors: [absorbed.anchor] }],
      '2026-12-28T00:00:00.000Z',
    )
    expect(changed).toBe(true)
    expect(doc.facts).toHaveLength(1)
    expect(doc.facts[0]?.anchor).toBe(primary.anchor)
    expect(doc.facts[0]?.text).toBe('迁移先于备份，回滚窗口 30 分钟。')
    expect(doc.facts[0]?.provenance).toContain('`ses_n` #1')
    expect(doc.facts[0]?.provenance).toContain(`合并自 ^${absorbed.anchor}`)
  })

  it('carries superseded facts over untouched', () => {
    const doc = docOf('部署', ['仍然有效', '已经过时'])
    doc.facts[1]!.superseded = true
    const kept = doc.facts[1]!
    applyCompression(doc, [{ anchor: doc.facts[0]!.anchor, text: '仍然有效（改写）', superseded: false, mergedAnchors: [] }], '2026-12-28T00:00:00.000Z')
    expect(doc.facts.map(fact => fact.anchor)).toEqual([doc.facts[0]?.anchor, kept.anchor])
    expect(doc.facts[1]?.superseded).toBe(true)
  })

  it('reports no change when the answer is identical', () => {
    const doc = docOf('部署', ['保持不变'])
    const fact = doc.facts[0]!
    expect(applyCompression(doc, [{ anchor: fact.anchor, text: fact.text, superseded: false, mergedAnchors: [] }], '2026-12-28T00:00:00.000Z')).toBe(false)
  })
})

describe('runNightly', () => {
  /** A library with one project holding an over-long topic. */
  async function seeded(compressAbove: number) {
    const root = library()
    const paths = libraryPaths(root)
    const slug = 'alpha-00000001'
    const dir = join(paths.projects, slug)
    mkdirSync(dir, { recursive: true })
    const claims = ['迁移先于备份。', '回滚窗口 30 分钟。', '备份保留 7 天。', '迁移由 runner 执行。']
    const doc = docOf('部署与回滚', claims, '2026-12-01T00:00:00.000Z')
    await writeTopic(dir, '部署与回滚.md', doc, 'project')
    const config = resolveConfig(root, { nightly: { compressAbove, maxTopicsPerNight: 5 } })
    return { root, paths, dir, doc, config }
  }

  it('compresses an over-long topic and rebuilds the index', async () => {
    const { paths, dir, doc, config } = await seeded(3)
    const merged = {
      facts: [
        { anchor: doc.facts[0]!.anchor, text: '迁移先于备份，由 runner 执行，回滚窗口 30 分钟。', mergedAnchors: [doc.facts[1]!.anchor, doc.facts[2]!.anchor, doc.facts[3]!.anchor] },
      ],
    }
    const summary = await runNightly({
      config,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm: replying(merged),
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
    }, new Date('2026-12-28T00:00:00.000Z'))

    expect(summary.compressed).toBe(1)
    expect(summary.failures).toEqual([])
    const after = await readTopic(dir, '部署与回滚.md')
    expect(after?.facts).toHaveLength(1)
    expect(after?.facts[0]?.text).toContain('回滚窗口 30 分钟')
    expect(readFileSync(join(dir, 'index.md'), 'utf8')).toContain('部署与回滚')
  })

  it('leaves a short topic untouched and records no compression', async () => {
    const { paths, dir, config } = await seeded(50)
    const summary = await runNightly({
      config,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm: replying({ facts: [] }),
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
    }, new Date('2026-12-28T00:00:00.000Z'))
    expect(summary.compressed).toBe(0)
    expect((await readTopic(dir, '部署与回滚.md'))?.facts).toHaveLength(4)
  })

  it('drops a topic whose facts were all pruned', async () => {
    const root = library()
    const paths = libraryPaths(root)
    const dir = join(paths.projects, 'beta-00000002')
    mkdirSync(dir, { recursive: true })
    const doc: TopicDoc = { title: '过时主题', tags: [], created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z', preamble: '', facts: [{ anchor: anchorFor('旧事实'), text: '旧事实', superseded: true, provenance: '出处 `ses_x` #1 · stated · 2026-01-01' }] }
    await writeTopic(dir, '过时主题.md', doc, 'project')
    const config = resolveConfig(root, {})
    const summary = await runNightly({
      config,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm: replying({ facts: [] }),
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
    }, new Date('2026-12-28T00:00:00.000Z'))

    expect(summary.pruned).toBe(1)
    expect(summary.dropped).toBe(1)
    expect(await readTopic(dir, '过时主题.md')).toBeUndefined()
  })

  it('never writes global knowledge from compression', async () => {
    const { paths, config, dir } = await seeded(3)
    await runNightly({
      config,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm: replying({ facts: [{ anchor: (await readTopic(dir, '部署与回滚.md'))!.facts[0]!.anchor, text: '改写', mergedAnchors: (await readTopic(dir, '部署与回滚.md'))!.facts.slice(1).map(fact => fact.anchor) }] }),
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
    }, new Date('2026-12-28T00:00:00.000Z'))
    expect(listProjectScopes(paths)).toHaveLength(1)
    // Compression never reaches the global library: an empty scope has no index
    // file at all, and certainly no topic borrowed from a project.
    expect(readdirSync(paths.global)).toEqual([])
  })
})

describe('promotionCandidates', () => {
  it('keeps a tag only when enough distinct projects carry it', () => {
    const pool = new Map([
      ['pnpm', [{ project: 'a', claim: '用 pnpm' }, { project: 'b', claim: '用 pnpm' }]],
      ['deploy', [{ project: 'a', claim: '部署要备份' }, { project: 'a', claim: '部署要迁移' }]],
    ])
    const candidates = promotionCandidates(pool, 2)
    expect(candidates.map(candidate => candidate.tag)).toEqual(['pnpm'])
  })

  it('counts projects, not facts', () => {
    const pool = new Map([['x', [{ project: 'a', claim: '1' }, { project: 'a', claim: '2' }, { project: 'a', claim: '3' }]]])
    expect(promotionCandidates(pool, 2)).toEqual([])
  })
})

describe('parsePromoteAnswer', () => {
  it('accepts an empty answer as "these are coincidences"', () => {
    expect(parsePromoteAnswer('{"facts":[]}')).toEqual({ ok: true, facts: [] })
  })

  it('caps the answer at two claims', () => {
    const raw = JSON.stringify({
      facts: [
        { claim: '一', title: 'a' },
        { claim: '二', title: 'b' },
        { claim: '三', title: 'c' },
      ],
    })
    const outcome = parsePromoteAnswer(raw)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.facts).toHaveLength(2)
  })

  it('rejects an answer with no JSON', () => {
    expect(parsePromoteAnswer('这些不算通用经验。').ok).toBe(false)
  })
})

describe('runNightly promotion', () => {
  /** Two projects sharing the `pnpm` tag, and one topic that is not worth compressing. */
  async function twoProjects() {
    const root = library()
    const paths = libraryPaths(root)
    for (const [slug, claim] of [['alpha-00000001', '本仓库用 pnpm。'], ['beta-00000002', '本仓库用 pnpm。']] as const) {
      const dir = join(paths.projects, slug)
      mkdirSync(dir, { recursive: true })
      const doc = docOf('包管理器', [claim], '2026-12-27T00:00:00.000Z')
      await writeTopic(dir, '包管理器.md', doc, 'project')
    }
    const config = resolveConfig(root, { nightly: { compressAbove: 50 } })
    return { root, paths, config }
  }

  it('promotes a fact that two projects share into the global library', async () => {
    const { paths, config } = await twoProjects()
    const answer = { facts: [{ claim: '这个仓库群统一使用 pnpm 作为包管理器。', title: '包管理器', tags: ['pnpm'] }] }
    const summary = await runNightly({
      config,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm: replying(answer),
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
    }, new Date('2026-12-28T00:00:00.000Z'))

    expect(summary.promoted).toBe(1)
    const globalTopics = readdirSync(paths.global).filter(name => name.endsWith('.md') && name !== 'index.md')
    expect(globalTopics).toHaveLength(1)
    const text = readFileSync(join(paths.global, globalTopics[0]!), 'utf8')
    expect(text).toContain('统一使用 pnpm')
    expect(text).toContain('晋升自 alpha-00000001, beta-00000002')
    expect(readFileSync(join(paths.global, 'index.md'), 'utf8')).toContain('包管理器')
  })

  it('does not promote when only one project carries the tag', async () => {
    const root = library()
    const paths = libraryPaths(root)
    const dir = join(paths.projects, 'solo-00000003')
    mkdirSync(dir, { recursive: true })
    await writeTopic(dir, '包管理器.md', docOf('包管理器', ['本仓库用 pnpm。'], '2026-12-27T00:00:00.000Z'), 'project')
    const config = resolveConfig(root, { nightly: { compressAbove: 50 } })

    const summary = await runNightly({
      config,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm: replying({ facts: [{ claim: '不该出现的通用知识', title: 'x' }] }),
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
    }, new Date('2026-12-28T00:00:00.000Z'))

    expect(summary.promoted).toBe(0)
    expect(readdirSync(paths.global)).toEqual([])
  })

  it('honours the promote switch', async () => {
    const { paths, config } = await twoProjects()
    const disabled = resolveConfig(config.root, { nightly: { compressAbove: 50, promote: false } })
    const summary = await runNightly({
      config: disabled,
      paths,
      state: new StateStore(paths),
      queue: new KeyedQueue(),
      bounds: disabled.scan,
      llm: replying({ facts: [{ claim: '不该出现的通用知识', title: 'x' }] }),
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
    }, new Date('2026-12-28T00:00:00.000Z'))
    expect(summary.promoted).toBe(0)
    expect(readdirSync(paths.global)).toEqual([])
  })
})
