import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../src/config.ts'
import type { LlmStream } from '../src/distill/llm.ts'
import { parseReconcileAnswer } from '../src/distill/protocol.ts'
import { findDuplicates, reconcileScope, similarity } from '../src/distill/reconcile.ts'
import type { ReviewEntry } from '../src/distill/reconcile.ts'
import { isTaskNarration, verifyQuote } from '../src/distill/session.ts'
import { libraryPaths } from '../src/paths.ts'
import { KeyedQueue } from '../src/queue.ts'
import { StateStore } from '../src/state.ts'
import { readTopic, writeTopic } from '../src/store.ts'
import { anchorFor, mergeFacts } from '../src/topic.ts'
import type { TopicDoc } from '../src/topic.ts'

/** A scratch library with the directories the plugin expects. */
function library(): ReturnType<typeof libraryPaths> {
  const root = mkdtempSync(join(tmpdir(), 'gaia-rec-'))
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

/** Build a topic document with one claim per entry. */
function doc(title: string, claims: readonly string[]): TopicDoc {
  const built: TopicDoc = { title, tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z', preamble: '', facts: [] }
  mergeFacts(built, claims.map((text, index) => ({ text, confidence: 'stated' as const, session: 'ses_x', seq: index + 1 })))
  return built
}

/** Standard reconcile dependencies. */
function depsFor(paths: ReturnType<typeof libraryPaths>, llm: LlmStream) {
  const config = resolveConfig(paths.root, { nightly: { reconcileAbove: 2 } })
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

describe('similarity', () => {
  // Measured on real library data: near-verbatim repeats score ~0.86, genuine
  // paraphrases of the same fact score ~0.32. The deterministic pass therefore
  // catches only wording noise; paraphrase is the model pass's job. That is
  // deliberate — a threshold low enough to catch paraphrase would also merge
  // facts that merely share a subject, and a wrong retirement hides knowledge.
  it('scores a near-verbatim repeat above the duplicate threshold', () => {
    expect(similarity(
      '夜间压缩只在单个主题超过 12 条事实时触发。',
      '夜间压缩只在单个主题超过 12 条事实时才触发。',
    )).toBeGreaterThan(0.82)
  })

  it('scores a paraphrase below it, leaving the work to the model', () => {
    expect(similarity(
      '插件重载时会接管正在运行的会话，但 buffer 从空开始，游标却被推到会话末尾。',
      '插件重载时会接管已经在跑的会话，但接管时 buffer 是空的，因此只看到重载后的一小段，却把游标推到会话末尾。',
    )).toBeLessThan(0.5)
  })

  it('separates unrelated claims', () => {
    expect(similarity('本仓库使用 pnpm。', '迁移步骤必须先于备份。')).toBeLessThan(0.2)
  })
})

describe('findDuplicates', () => {
  const entries = (claims: readonly string[]): ReviewEntry[] =>
    claims.map(text => ({ rel: 'a.md', anchor: anchorFor(text), text, date: '2026-12-28' }))

  it('keeps the first occurrence and retires the repeat', () => {
    const duplicated = entries([
      '夜间压缩只在单个主题超过 12 条事实时触发。',
      '夜间压缩只在单个主题超过 12 条事实时才触发。',
    ])
    const found = findDuplicates(duplicated)
    expect(found).toHaveLength(1)
    expect(found[0]?.anchor).toBe(duplicated[1]?.anchor)
    expect(found[0]?.by).toBe(duplicated[0]?.anchor)
  })

  it('leaves distinct claims alone', () => {
    expect(findDuplicates(entries(['用 pnpm。', '产物在 lib/。']))).toEqual([])
  })
})

describe('parseReconcileAnswer', () => {
  const known = new Set(['f-aaaaaa', 'f-bbbbbb'])

  it('accepts a supersession', () => {
    const outcome = parseReconcileAnswer(
      JSON.stringify({ retire: [{ anchor: 'f-aaaaaa', by: 'f-bbbbbb', why: '功能已实现' }] }),
      known,
    )
    expect(outcome).toEqual({ ok: true, ops: [{ anchor: 'f-aaaaaa', by: 'f-bbbbbb', why: '功能已实现' }] })
  })

  it('accepts a stale retirement that states why', () => {
    const outcome = parseReconcileAnswer(JSON.stringify({ retire: [{ anchor: 'f-aaaaaa', why: '功能已删除' }] }), known)
    expect(outcome.ok).toBe(true)
  })

  it('rejects an unknown anchor rather than acting on a guessed map', () => {
    const outcome = parseReconcileAnswer(JSON.stringify({ retire: [{ anchor: 'f-cccccc', why: 'x' }] }), known)
    expect(outcome).toEqual({ ok: false, error: 'unknown anchor "f-cccccc"' })
  })

  it('rejects a retirement with neither a replacement nor a reason', () => {
    const outcome = parseReconcileAnswer(JSON.stringify({ retire: [{ anchor: 'f-aaaaaa' }] }), known)
    expect(outcome.ok).toBe(false)
  })

  it('rejects a fact replacing itself', () => {
    expect(parseReconcileAnswer(JSON.stringify({ retire: [{ anchor: 'f-aaaaaa', by: 'f-aaaaaa' }] }), known).ok).toBe(false)
  })
})

describe('reconcileScope', () => {
  it('retires a duplicate without asking the model', async () => {
    const paths = library()
    const dir = join(paths.projects, 'p1')
    mkdirSync(dir, { recursive: true })
    await writeTopic(dir, 'a.md', doc('a', ['夜间压缩只在单个主题超过 12 条事实时触发。', '产物输出到 lib/。']), 'project')
    await writeTopic(dir, 'b.md', doc('b', ['夜间压缩只在单个主题超过 12 条事实时才触发。', '本仓库使用 pnpm 而不是 npm。']), 'project')

    const { deps } = depsFor(paths, replying({ retire: [] }))
    const report = await reconcileScope(deps, dir, 'project', '测试作用域', new Date('2026-12-28T00:00:00.000Z'))

    expect(report.duplicates).toBe(1)
    const b = await readTopic(dir, 'b.md')
    const retired = b?.facts.find(fact => fact.superseded)
    expect(retired?.provenance).toContain('被 ^')
  })

  it('retires what the model says was superseded, across topics', async () => {
    const paths = library()
    const dir = join(paths.projects, 'p2')
    mkdirSync(dir, { recursive: true })
    const stale = '夜间补提炼历史会话没有实现，因为与日志读取方式冲突。'
    const current = '夜间补提炼通过 sessionQuery.readSession 读取存储日志实现，已实测通过。'
    await writeTopic(dir, '旧.md', doc('旧', [stale, '构建产物在 lib/。']), 'project')
    await writeTopic(dir, '新.md', doc('新', [current, '本仓库使用 pnpm。']), 'project')

    const answer = { retire: [{ anchor: anchorFor(stale), by: anchorFor(current), why: '功能已经实现' }] }
    const { deps } = depsFor(paths, replying(answer))
    const report = await reconcileScope(deps, dir, 'project', '测试作用域', new Date('2026-12-28T00:00:00.000Z'))

    expect(report.retired).toBe(1)
    const old = await readTopic(dir, '旧.md')
    const retired = old?.facts.find(fact => fact.anchor === anchorFor(stale))
    expect(retired?.superseded).toBe(true)
    expect(retired?.provenance).toContain('被 ^')
    expect(retired?.provenance).toContain('功能已经实现')
    // The replacement itself stays standing.
    const fresh = await readTopic(dir, '新.md')
    expect(fresh?.facts.find(fact => fact.anchor === anchorFor(current))?.superseded).toBe(false)
  })

  it('does nothing below the review threshold', async () => {
    const paths = library()
    const dir = join(paths.projects, 'p3')
    mkdirSync(dir, { recursive: true })
    await writeTopic(dir, 'a.md', doc('a', ['只有一条事实。']), 'project')
    const { deps } = depsFor(paths, replying({ retire: [] }))
    const report = await reconcileScope(deps, dir, 'project', 'x', new Date('2026-12-28T00:00:00.000Z'))
    expect(report.reviewed).toBe(0)
    expect(report.retired).toBe(0)
  })

  it('reports a failure instead of retiring anything when the model answer is unusable', async () => {
    const paths = library()
    const dir = join(paths.projects, 'p4')
    mkdirSync(dir, { recursive: true })
    await writeTopic(dir, 'a.md', doc('a', ['事实一。', '事实二。', '事实三。']), 'project')
    const { deps } = depsFor(paths, replying({ retire: [{ anchor: 'f-ffffff', why: '编的' }] }))
    const report = await reconcileScope(deps, dir, 'project', 'x', new Date('2026-12-28T00:00:00.000Z'))
    expect(report.retired).toBe(0)
    expect(report.failures).toHaveLength(1)
    const after = await readTopic(dir, 'a.md')
    expect(after?.facts.every(fact => !fact.superseded)).toBe(true)
  })
})

describe('verifyQuote', () => {
  it('keeps a quote that is actually in the cited line', () => {
    expect(verifyQuote('我们不用 pnpm workspace', '我们不用 pnpm workspace，构建前必须先跑迁移')).toEqual({
      quote: '我们不用 pnpm workspace',
      replaced: false,
    })
  })

  it('replaces a paraphrase with the real excerpt', () => {
    const verified = verifyQuote('不使用 pnpm 的工作区模式', '我们不用 pnpm workspace，构建前必须先跑迁移')
    expect(verified.replaced).toBe(true)
    expect(verified.quote).toBe('我们不用 pnpm workspace，构建前必须先跑迁移')
  })

  it('drops the quote when the cited line is gone', () => {
    expect(verifyQuote('随便什么', undefined)).toEqual({ quote: undefined, replaced: true })
  })

  it('invents an excerpt when the model supplied none', () => {
    const verified = verifyQuote(undefined, '回滚窗口只有 30 分钟')
    expect(verified).toEqual({ quote: '回滚窗口只有 30 分钟', replaced: false })
  })

  it('does not accept a two-word quote as evidence', () => {
    expect(verifyQuote('集中', '我们把记忆库集中存放，不在仓库内').replaced).toBe(true)
  })
})

describe('isTaskNarration', () => {
  it('drops a claim about this run’s plan', () => {
    expect(isTaskNarration('用户决定 A、B、C 三层一次做完。')).toBe(true)
    expect(isTaskNarration('用户要求本次先做压缩再做晋升。')).toBe(true)
  })

  it('keeps a standing instruction for the same opening', () => {
    expect(isTaskNarration('用户要求所有回复使用中文。')).toBe(false)
    expect(isTaskNarration('用户决定统一用 pnpm。')).toBe(false)
  })

  it('keeps ordinary statements that are not about the user at all', () => {
    expect(isTaskNarration('构建产物输出到 lib/ 目录。')).toBe(false)
  })
})
