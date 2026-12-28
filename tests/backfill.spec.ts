import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../src/config.ts'
import { chunkEntries, runBackfill } from '../src/distill/backfill.ts'
import type { SessionLogReader } from '../src/distill/backfill.ts'
import type { LlmStream } from '../src/distill/llm.ts'
import { detectGap, distillSession } from '../src/distill/session.ts'
import type { ProjectTarget } from '../src/distill/session.ts'
import { libraryPaths } from '../src/paths.ts'
import { KeyedQueue } from '../src/queue.ts'
import { MAX_GAP_ATTEMPTS, StateStore } from '../src/state.ts'
import { ensureDir, readTopic } from '../src/store.ts'
import { TranscriptBuffer } from '../src/transcript.ts'
import type { TranscriptEntry } from '../src/transcript.ts'

/** A scratch library with the directories the plugin expects. */
function library(): string {
  const root = mkdtempSync(join(tmpdir(), 'gaia-gap-'))
  const paths = libraryPaths(root)
  for (const directory of [paths.global, paths.projects, paths.state, paths.log, paths.prompts]) {
    mkdirSync(directory, { recursive: true })
  }
  return root
}

/** A model that answers with a fixed payload. */
function replying(payload: unknown): LlmStream {
  return {
    async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: JSON.stringify(payload) } as StreamChunk
    },
  }
}

/** A model that always fails. */
function failing(): LlmStream {
  return {
    // eslint-disable-next-line require-yield
    async *stream(): AsyncIterable<StreamChunk> {
      throw new Error('provider down')
    },
  }
}

/** One committed event stand-in. */
function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, type, data, time: 0 } as unknown as SessionEvent
}

/** A user message. */
function user(seq: number, text: string): SessionEvent {
  return event(seq, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

/** A stored log of `turns` turns, one user line per turn. */
function storedLog(turns: number, prefix = '事实'): SessionEvent[] {
  const events: SessionEvent[] = []
  let seq = 0
  for (let turn = 1; turn <= turns; turn += 1) {
    events.push(event(seq++, 'turn/start', { turn }))
    events.push(user(seq++, `${prefix}${turn}：这个仓库里 ${prefix} 编号 ${turn} 是长期有效的约定。`))
  }
  return events
}

/** A reader that returns one log for any id. */
function readerOf(events: readonly SessionEvent[], cwd: string | null = '/repo'): SessionLogReader {
  return {
    async readSession() {
      return { session: cwd === null ? {} : { cwd }, events }
    },
  }
}

/** A project target under a library. */
function targetFor(root: string, slug: string, projectRoot = '/repo'): ProjectTarget {
  return { slug, root: projectRoot, label: slug, dir: join(libraryPaths(root).projects, slug) }
}

describe('detectGap', () => {
  it('is silent when the window starts where the cursor left off', () => {
    expect(detectGap(10, 11)).toBeUndefined()
    expect(detectGap(-1, 0)).toBeUndefined()
  })

  it('names the range between the cursor and the oldest observed event', () => {
    expect(detectGap(-1, 1022)).toEqual({ from: 0, to: 1021 })
    expect(detectGap(40, 100)).toEqual({ from: 41, to: 99 })
  })

  it('is silent before anything was observed', () => {
    expect(detectGap(5, -1)).toBeUndefined()
  })
})

describe('chunkEntries', () => {
  const entries: TranscriptEntry[] = Array.from({ length: 10 }, (_, index) => ({
    seq: index * 2,
    role: 'user' as const,
    text: `第 ${index} 行内容`,
  }))

  it('keeps every entry exactly once across chunks', () => {
    const chunks = chunkEntries(entries, [0, 4, 8], 40)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.flatMap(chunk => chunk.text.split('\n'))).toHaveLength(entries.length)
    expect(chunks[0]?.from).toBe(0)
    expect(chunks[chunks.length - 1]?.to).toBe(18)
  })

  it('counts only the turns inside each chunk', () => {
    const chunks = chunkEntries(entries, [0, 4, 8], 40)
    expect(chunks.reduce((total, chunk) => total + chunk.turns, 0)).toBe(3)
  })

  it('takes an oversized single line alone rather than dropping it', () => {
    const huge: TranscriptEntry[] = [{ seq: 0, role: 'user', text: 'x'.repeat(500) }]
    expect(chunkEntries(huge, [], 40)).toHaveLength(1)
  })
})

describe('gap bookkeeping', () => {
  it('merges adjacent ranges into one debt', async () => {
    const root = library()
    const state = new StateStore(libraryPaths(root))
    const at = '2026-12-28T00:00:00.000Z'
    await state.addGap('s1', { from: 0, to: 10 }, 'adopted-mid-session', at)
    await state.addGap('s1', { from: 11, to: 20 }, 'adopted-mid-session', at)
    const rows = await state.listGaps()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.gap).toMatchObject({ from: 0, to: 20 })
  })

  it('shrinks a partially paid gap and drops a fully paid one', async () => {
    const root = library()
    const state = new StateStore(libraryPaths(root))
    await state.addGap('s1', { from: 0, to: 100 }, 'x', '2026-12-28T00:00:00.000Z')
    await state.consumeGap('s1', 60)
    expect((await state.listGaps())[0]?.gap).toMatchObject({ from: 61, to: 100 })
    await state.consumeGap('s1', 100)
    expect(await state.listGaps()).toEqual([])
  })

  it('abandons a gap after enough failed attempts', async () => {
    const root = library()
    const state = new StateStore(libraryPaths(root))
    await state.addGap('s1', { from: 0, to: 10 }, 'x', '2026-12-28T00:00:00.000Z')
    for (let attempt = 0; attempt < MAX_GAP_ATTEMPTS; attempt += 1) {
      await state.failGap('s1', { from: 0, to: 10 }, 'provider down')
    }
    expect(await state.listGaps()).toEqual([])
  })
})

describe('live distillation records a gap', () => {
  it('reports the events the buffer never saw', async () => {
    const root = library()
    const paths = libraryPaths(root)
    const project = targetFor(root, 'alpha-00000001')
    await ensureDir(project.dir)
    const state = new StateStore(paths)
    // The session is already at event 100; the buffer starts at 90.
    await state.setCursor('ses_a', -1, '2026-12-28T00:00:00.000Z')
    const buffer = new TranscriptBuffer(100_000)
    buffer.append(event(90, 'turn/start', { turn: 5 }))
    buffer.append(user(91, '第一句话'))
    buffer.append(event(92, 'turn/start', { turn: 6 }))
    buffer.append(user(93, '第二句话'))

    const result = await distillSession(
      {
        config: resolveConfig(root, {}),
        paths,
        state,
        queue: new KeyedQueue(),
        bounds: resolveConfig(root, {}).scan,
        llm: replying({ facts: [{ claim: '一句话事实', topic: 'x', seq: 91 }] }),
        model: { provider: 'stub', model: 'stub' },
        warn: () => undefined,
        signal: new AbortController().signal,
      },
      project,
      'ses_a',
      buffer,
    )

    expect(result.status).toBe('written')
    expect(result.gap).toEqual({ from: 0, to: 89 })
  })
})

describe('runBackfill', () => {
  /** Dependencies for one back-fill pass. */
  async function depsFor(root: string, llm: LlmStream, query: SessionLogReader | undefined, overrides: Parameters<typeof resolveConfig>[1] = {}) {
    const config = resolveConfig(root, { nightly: { maxBackfills: 3 }, ...overrides })
    const paths = libraryPaths(root)
    return {
      config,
      paths,
      state: new StateStore(paths),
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
        query,
        projectOf: (cwd: string | undefined) => (cwd === undefined ? null : targetFor(root, 'hist-00000001', cwd)),
      },
    }
  }

  it('distils a stored range and clears the gap', async () => {
    const root = library()
    const { state, deps } = await depsFor(root, replying({ facts: [{ claim: '这是历史会话里的事实。', topic: '历史', seq: 1 }] }), readerOf(storedLog(3)))
    await state.addGap('ses_old', { from: 0, to: 5 }, 'adopted-mid-session', '2026-12-28T00:00:00.000Z')

    const report = await runBackfill(deps)
    expect(report.sessions).toBe(1)
    expect(report.facts).toBe(1)
    expect(report.failures).toEqual([])
    expect(await state.listGaps()).toEqual([])

    const dir = join(libraryPaths(root).projects, 'hist-00000001')
    expect(readdirSync(dir).filter(name => name.endsWith('.md') && name !== 'index.md')).toHaveLength(1)
    const provenance = (await readTopic(dir, '历史.md'))?.facts[0]?.provenance ?? ''
    // A recovered fact says where it came from and that it was recovered.
    expect(provenance).toContain('ses_old')
    expect(provenance).toContain('补提炼自')
  })

  it('splits a long gap into several chunks', async () => {
    const root = library()
    const calls: string[] = []
    const llm: LlmStream = {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        calls.push(String(options.messages.length))
        yield { type: 'text-delta', index: 0, text: '{"facts":[]}' } as StreamChunk
      },
    }
    const { state, deps } = await depsFor(root, llm, readerOf(storedLog(40)), { distill: { maxInputBytes: 400 } })
    await state.addGap('ses_long', { from: 0, to: 79 }, 'adopted-mid-session', '2026-12-28T00:00:00.000Z')

    const report = await runBackfill(deps)
    expect(report.chunks).toBeGreaterThan(1)
    expect(calls.length).toBe(report.chunks)
    expect(await state.listGaps()).toEqual([])
  })

  it('keeps the gap and counts the failure when the provider is down', async () => {
    const root = library()
    const { state, deps } = await depsFor(root, failing(), readerOf(storedLog(2)))
    await state.addGap('ses_old', { from: 0, to: 3 }, 'adopted-mid-session', '2026-12-28T00:00:00.000Z')

    const report = await runBackfill(deps)
    expect(report.failures).toHaveLength(1)
    const rows = await state.listGaps()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.gap.attempts).toBe(1)
  })

  it('drops a gap whose session has no working directory', async () => {
    const root = library()
    const { state, deps } = await depsFor(root, replying({ facts: [] }), readerOf(storedLog(2), null))
    await state.addGap('ses_old', { from: 0, to: 3 }, 'adopted-mid-session', '2026-12-28T00:00:00.000Z')

    const report = await runBackfill(deps)
    expect(report.failures[0]).toContain('no working directory')
    expect(await state.listGaps()).toEqual([])
  })

  it('never pays again for a range the cursor already covers', async () => {
    const root = library()
    // A provider that fails loudly: if the model is called at all, this fails.
    const { state, deps } = await depsFor(root, failing(), readerOf(storedLog(3)))
    await state.setCursor('ses_old', 100, '2026-12-28T00:00:00.000Z')
    await state.addGap('ses_old', { from: 0, to: 50 }, 'adopted-mid-session', '2026-12-28T00:00:00.000Z')

    const report = await runBackfill(deps)
    expect(report.facts).toBe(0)
    expect(report.failures).toEqual([])
    expect(await state.listGaps()).toEqual([])
  })

  it('advances the cursor so the same range is not distilled twice', async () => {
    const root = library()
    const { state, deps } = await depsFor(root, replying({ facts: [] }), readerOf(storedLog(3)))
    await state.addGap('ses_old', { from: 0, to: 5 }, 'adopted-mid-session', '2026-12-28T00:00:00.000Z')

    await runBackfill(deps)
    // storedLog(3) ends at seq 5; the back-fill must leave the cursor there.
    expect(await state.cursorOf('ses_old')).toBe(5)
  })

  it('clips a gap whose head the cursor already covers', async () => {
    const root = library()
    const prompts: string[] = []
    const llm: LlmStream = {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        for (const message of options.messages) {
          if (typeof message.content === 'string') continue
          for (const block of message.content) {
            if (block.type === 'text') prompts.push(block.text)
          }
        }
        yield { type: 'text-delta', index: 0, text: '{"facts":[]}' } as StreamChunk
      },
    }
    const { state, deps } = await depsFor(root, llm, readerOf(storedLog(3)))
    await state.setCursor('ses_old', 2, '2026-12-28T00:00:00.000Z')
    await state.addGap('ses_old', { from: 0, to: 5 }, 'adopted-mid-session', '2026-12-28T00:00:00.000Z')

    await runBackfill(deps)
    const prompt = prompts.join('\n')
    // Events 0..2 are already distilled, so their text must not reach the model.
    expect(prompt).not.toContain('事实1')
    expect(prompt).toContain('事实3')
    // Read through the store the run used: the cursor table is cached per instance.
    expect(await deps.state.cursorOf('ses_old')).toBe(5)
  })

  it('does nothing when the profile has no session query', async () => {
    const root = library()
    const { state, deps } = await depsFor(root, replying({ facts: [] }), undefined)
    await state.addGap('ses_old', { from: 0, to: 3 }, 'adopted-mid-session', '2026-12-28T00:00:00.000Z')

    const report = await runBackfill(deps)
    expect(report.sessions).toBe(0)
    expect(await state.listGaps()).toHaveLength(1)
  })

  it('honours the per-night session limit', async () => {
    const root = library()
    const { state, deps } = await depsFor(root, replying({ facts: [] }), readerOf(storedLog(2)))
    await state.addGap('s1', { from: 0, to: 3 }, 'x', '2026-12-28T00:00:00.000Z')
    await state.addGap('s2', { from: 0, to: 3 }, 'x', '2026-12-28T01:00:00.000Z')

    const limited = { ...deps, config: resolveConfig(root, { nightly: { maxBackfills: 1 } }) }
    const report = await runBackfill(limited)
    expect(report.sessions).toBe(1)
    expect(await state.listGaps()).toHaveLength(1)
  })
})
