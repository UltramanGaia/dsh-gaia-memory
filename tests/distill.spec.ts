import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../src/config.ts'
import { distillSession } from '../src/distill/session.ts'
import type { LlmStream, ProjectTarget } from '../src/distill/session.ts'
import { IndexInjector } from '../src/inject.ts'
import { renderIndex } from '../src/index-gen.ts'
import { libraryPaths } from '../src/paths.ts'
import { KeyedQueue } from '../src/queue.ts'
import { StateStore } from '../src/state.ts'
import { ensureDir } from '../src/store.ts'
import { TranscriptBuffer } from '../src/transcript.ts'

/** A scratch memory library with every directory the plugin expects. */
function library(): string {
  const root = mkdtempSync(join(tmpdir(), 'gaia-lib-'))
  const paths = libraryPaths(root)
  for (const directory of [paths.global, paths.projects, paths.state, paths.log, paths.prompts]) {
    mkdirSync(directory, { recursive: true })
  }
  return root
}

/** A model that always answers with the same JSON payload. */
function replying(payload: unknown): LlmStream {
  return {
    async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: JSON.stringify(payload) } as StreamChunk
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } } as StreamChunk
    },
  }
}

/** A model that fails, standing in for a provider error. */
function failing(): LlmStream {
  return {
    // eslint-disable-next-line require-yield
    async *stream(): AsyncIterable<StreamChunk> {
      throw new Error('provider down')
    },
  }
}

/** Fill a buffer with two turns of conversation. */
function conversation(): TranscriptBuffer {
  const buffer = new TranscriptBuffer(100_000)
  const push = (seq: number, type: string, data: unknown): void => {
    buffer.append({ seq, type, data, time: 0 } as unknown as SessionEvent)
  }
  push(1, 'turn/start', {})
  push(2, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '我们不用 pnpm workspace，构建前必须先跑迁移' }] })
  push(3, 'assistant/message', { message: { content: [{ type: 'text', text: '记住了' }] } })
  push(4, 'turn/start', {})
  push(5, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '回滚窗口只有 30 分钟' }] })
  return buffer
}

/** Build a project target under a library. */
function target(root: string, slug: string): ProjectTarget {
  const paths = libraryPaths(root)
  return { slug, root: `/src/${slug}`, label: slug, dir: join(paths.projects, slug) }
}

/** Standard dependency bundle for a distillation run. */
async function deps(root: string, llm: LlmStream, configOverrides: Parameters<typeof resolveConfig>[1] = {}) {
  const config = resolveConfig(root, configOverrides)
  const state = new StateStore(libraryPaths(root))
  return {
    config,
    state,
    deps: {
      config,
      paths: libraryPaths(root),
      state,
      queue: new KeyedQueue(),
      bounds: config.scan,
      llm,
      model: { provider: 'stub', model: 'stub' },
      warn: () => undefined,
      signal: new AbortController().signal,
    },
  }
}

const ANSWER = {
  facts: [
    { claim: '不使用 pnpm workspace 组织这个仓库。', topic: '工具链', title: '工具链', tags: ['build'], confidence: 'stated', seq: 2 },
    { claim: '生产回滚窗口为 30 分钟。', topic: '部署与回滚', title: '部署与回滚', tags: ['deploy'], confidence: 'stated', seq: 5 },
  ],
}

describe('distillSession', () => {
  it('writes facts into the project scope only', async () => {
    const root = library()
    const project = target(root, 'alpha-00000001')
    await ensureDir(project.dir)
    const { deps: run } = await deps(root, replying(ANSWER))

    const result = await distillSession(run, project, 'ses_alpha', conversation())

    expect(result).toMatchObject({ status: 'written', facts: 2 })
    const topics = readdirSync(project.dir).filter(name => name.endsWith('.md') && name !== 'index.md')
    expect(new Set(topics)).toEqual(new Set(['部署与回滚.md', '工具链.md']))
    const body = readFileSync(join(project.dir, '工具链.md'), 'utf8')
    expect(body).toContain('不使用 pnpm workspace 组织这个仓库。')
    expect(body).toContain('`ses_alpha` #2 · stated')
    // The global library is reachable only through nightly promotion.
    expect(readdirSync(libraryPaths(root).global)).toEqual([])
  })

  it('advances the cursor so the same window is not distilled twice', async () => {
    const root = library()
    const project = target(root, 'beta-00000002')
    await ensureDir(project.dir)
    const { deps: run, state } = await deps(root, replying(ANSWER))

    await distillSession(run, project, 'ses_beta', conversation())
    expect(await state.cursorOf('ses_beta')).toBe(5)

    const second = await distillSession(run, project, 'ses_beta', conversation())
    expect(second).toMatchObject({ status: 'skipped' })
  })

  it('does not duplicate a fact when the window is re-read', async () => {
    const root = library()
    const project = target(root, 'gamma-00000003')
    await ensureDir(project.dir)
    const { deps: run, state } = await deps(root, replying(ANSWER))

    await distillSession(run, project, 'ses_gamma', conversation())
    const before = readFileSync(join(project.dir, '工具链.md'), 'utf8')
    await state.setCursor('ses_gamma', -1, new Date().toISOString())
    const second = await distillSession(run, project, 'ses_gamma', conversation())

    expect(second).toMatchObject({ status: 'written', facts: 0, duplicates: 2 })
    expect(readFileSync(join(project.dir, '工具链.md'), 'utf8')).toBe(before)
  })

  it('drops a claim the deny list rejects', async () => {
    const root = library()
    const project = target(root, 'delta-00000004')
    await ensureDir(project.dir)
    const { deps: run } = await deps(root, replying(ANSWER), { denyContains: ['workspace'] })

    const result = await distillSession(run, project, 'ses_delta', conversation())
    expect(result).toMatchObject({ status: 'written', facts: 1 })
  })

  it('refuses an answer whose provenance was fabricated', async () => {
    const root = library()
    const project = target(root, 'epsilon-0000000')
    await ensureDir(project.dir)
    const fabricated = { facts: [{ claim: '编造出来的事实', topic: 'x', seq: 999 }] }
    const { deps: run, state } = await deps(root, replying(fabricated))

    const result = await distillSession(run, project, 'ses_eps', conversation())
    expect(result.status).toBe('failed')
    expect(readdirSync(project.dir).filter(name => name.endsWith('.md') && name !== 'index.md')).toEqual([])
    // The window was read and answered, so retrying it would only cost tokens.
    expect(await state.cursorOf('ses_eps')).toBe(5)
  })

  it('keeps the cursor behind when the request itself fails', async () => {
    const root = library()
    const project = target(root, 'zeta-00000006')
    await ensureDir(project.dir)
    const { deps: run, state } = await deps(root, failing())

    const result = await distillSession(run, project, 'ses_zeta', conversation())
    expect(result.status).toBe('failed')
    expect(await state.cursorOf('ses_zeta')).toBe(-1)
  })

  it('skips a conversation with too few turns', async () => {
    const root = library()
    const project = target(root, 'eta-000000007')
    await ensureDir(project.dir)
    const { deps: run } = await deps(root, replying(ANSWER), { distill: { minTurns: 3 } })

    const result = await distillSession(run, project, 'ses_eta', conversation())
    expect(result).toMatchObject({ status: 'skipped' })
  })
})

describe('IndexInjector', () => {
  it('shows one project its own knowledge and not another project its own', async () => {
    const root = library()
    const alpha = target(root, 'alpha-00000001')
    const beta = target(root, 'beta-00000002')
    await ensureDir(alpha.dir)
    await ensureDir(beta.dir)

    // Distil two unrelated projects from their own conversations.
    const alphaRun = await deps(root, replying(ANSWER))
    await distillSession(alphaRun.deps, alpha, 'ses_a', conversation())

    const betaAnswer = { facts: [{ claim: '这个仓库的产物在 dist/ 目录。', topic: '构建产物', seq: 2 }] }
    const betaRun = await deps(root, replying(betaAnswer))
    await distillSession(betaRun.deps, beta, 'ses_b', conversation())

    const config = resolveConfig(root, {})
    const injector = new IndexInjector(libraryPaths(root), config, config.scan)

    const alphaText = await injector.render(alpha)
    const betaText = await injector.render(beta)

    expect(alphaText).toContain('工具链')
    expect(alphaText).not.toContain('构建产物')
    expect(betaText).toContain('构建产物')
    expect(betaText).not.toContain('工具链')
  })

  it('returns nothing at all for an empty library', async () => {
    const root = library()
    const config = resolveConfig(root, {})
    const injector = new IndexInjector(libraryPaths(root), config, config.scan)
    expect(await injector.render(null)).toBe('')
  })

  it('stays inside its byte budget', async () => {
    const root = library()
    const alpha = target(root, 'alpha-00000001')
    await ensureDir(alpha.dir)
    const run = await deps(root, replying(ANSWER))
    await distillSession(run.deps, alpha, 'ses_a', conversation())

    const config = resolveConfig(root, { inject: { maxBytes: 400 } })
    const injector = new IndexInjector(libraryPaths(root), config, config.scan)
    const text = await injector.render(alpha)
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(400 + 200)
  })

  it('injects a clock-free index that stays byte-identical across renders', async () => {
    const root = library()
    const alpha = target(root, 'alpha-00000001')
    await ensureDir(alpha.dir)
    const run = await deps(root, replying(ANSWER))
    await distillSession(run.deps, alpha, 'ses_a', conversation())

    const config = resolveConfig(root, {})
    const first = await renderIndex(alpha.dir, 'alpha', config.scan, '2026-01-01T00:00:00.000Z', { stamp: false })
    const second = await renderIndex(alpha.dir, 'alpha', config.scan, '2026-01-02T00:00:00.000Z', { stamp: false })
    expect(first.text).toBe(second.text)
    expect(first.text).not.toContain('更新：')
    expect(first.text).toContain('2 条事实')

    // The on-disk index still records when it was written.
    const stamped = await renderIndex(alpha.dir, 'alpha', config.scan, '2026-01-01T00:00:00.000Z')
    expect(stamped.text).toContain('更新：')
    expect(stamped.text).not.toBe(first.text)

    const injector = new IndexInjector(libraryPaths(root), config, config.scan)
    expect(await injector.render(alpha)).not.toContain('更新：')
  })
})
