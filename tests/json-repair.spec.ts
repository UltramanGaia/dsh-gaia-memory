import { describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { collectJson } from '../src/distill/llm.ts'
import type { LlmStream } from '../src/distill/llm.ts'

/** A stream that answers with the next scripted reply on each call. */
function scripted(replies: readonly { text: string; truncated?: boolean; error?: string }[]): { llm: LlmStream; prompts: string[] } {
  const prompts: string[] = []
  let call = 0
  const llm: LlmStream = {
    async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      for (const message of options.messages) {
        if (typeof message.content === 'string') continue
        for (const block of message.content) {
          if (block.type === 'text') prompts.push(block.text)
        }
      }
      const reply = replies[Math.min(call, replies.length - 1)] ?? { text: '' }
      call += 1
      yield { type: 'text-delta', index: 0, text: reply.text } as StreamChunk
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } } as StreamChunk
      if (reply.truncated === true) {
        yield { type: 'finish', reason: { kind: 'max-tokens' } } as StreamChunk
      } else if (reply.error !== undefined) {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { message: reply.error, code: 'provider_error', status: 503 } },
        } as StreamChunk
      } else {
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
      }
    },
  }
  return { llm, prompts }
}

/** A model that fails outright. */
function broken(): LlmStream {
  return {
    // eslint-disable-next-line require-yield
    async *stream(): AsyncIterable<StreamChunk> {
      throw new Error('provider down')
    },
  }
}

/** Parse a JSON object carrying a `facts` array of claims. */
function parseClaims(raw: string): { ok: true; value: string[] } | { ok: false; error: string } {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return { ok: false, error: 'no JSON object' }
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as { facts?: { claim?: string }[] }
    if (!Array.isArray(parsed.facts)) return { ok: false, error: 'no facts array' }
    return { ok: true, value: parsed.facts.map(fact => fact.claim ?? '') }
  } catch {
    return { ok: false, error: 'not JSON' }
  }
}

const TASK = {
  provider: 'stub',
  model: 'stub',
  system: '只输出 JSON。',
  prompt: '把事实提炼成 JSON。',
  maxTokens: 1024,
  signal: undefined,
  formatHint: '{"facts":[{"claim":"..."}]}',
  parse: parseClaims,
}

describe('collectJson', () => {
  it('takes a well-formed answer on the first try', async () => {
    const { llm, prompts } = scripted([{ text: '{"facts":[{"claim":"一"}]}' }])
    const outcome = await collectJson({ ...TASK, llm })
    expect(outcome.ok).toBe(true)
    expect(outcome.value).toEqual(['一'])
    expect(outcome.attempts).toBe(1)
    expect(prompts).toHaveLength(1)
  })

  it('feeds a prose answer back with the schema and asks for a format fix', async () => {
    const prose = '我检查了一下，第 3 条和第 7 条是重复的，应该退役第 7 条。'
    const { llm, prompts } = scripted([
      { text: prose },
      { text: '{"facts":[{"claim":"修好了"}]}' },
    ])
    const outcome = await collectJson({ ...TASK, llm })

    expect(outcome.ok).toBe(true)
    expect(outcome.value).toEqual(['修好了'])
    expect(outcome.attempts).toBe(2)
    // The repair prompt must actually contain the model's own words plus the schema.
    expect(prompts[1]).toContain('我检查了一下')
    expect(prompts[1]).toContain('{"facts":[{"claim":"..."}]}')
    expect(prompts[1]).toContain('不要重新思考')
    // The prompt must name what was wrong, not just say "not JSON".
    expect(prompts[1]).toContain('本次的问题：no JSON object')
  })

  it('falls back to an abstract nudge when the answer was empty', async () => {
    const { llm, prompts } = scripted([
      { text: '   ' },
      { text: '{"facts":[{"claim":"二"}]}' },
    ])
    const outcome = await collectJson({ ...TASK, llm })
    expect(outcome.ok).toBe(true)
    expect(prompts[1]).toContain('不是合法 JSON')
  })

  it('asks for fewer entries instead of converting a truncated answer', async () => {
    const { llm, prompts } = scripted([
      { text: '{"facts":[{"claim":"被截断的答', truncated: true },
      { text: '{"facts":[{"claim":"三"}]}' },
    ])
    const outcome = await collectJson({ ...TASK, llm })
    expect(outcome.ok).toBe(true)
    expect(prompts[1]).toContain('被长度上限截断')
    expect(prompts[1]).not.toContain('不要重新思考')
  })

  it('reports a failure carried on the finish chunk as a provider error, with its detail', async () => {
    const { llm, prompts } = scripted([{ text: '', error: 'upstream overloaded' }])
    const outcome = await collectJson({ ...TASK, llm })
    expect(outcome.ok).toBe(false)
    expect(outcome.kind).toBe('provider')
    expect(outcome.error).toContain('upstream overloaded')
    expect(outcome.error).toContain('503')
    // One attempt: a provider failure is not a formatting failure to repair.
    expect(outcome.attempts).toBe(1)
    expect(prompts).toHaveLength(1)
  })

  it('does not retry a provider failure', async () => {
    const outcome = await collectJson({ ...TASK, llm: broken() })
    expect(outcome.ok).toBe(false)
    expect(outcome.kind).toBe('provider')
    expect(outcome.attempts).toBe(1)
    expect(outcome.error).toBe('provider down')
  })

  it('gives up after the attempt limit and reports a formatting failure', async () => {
    const { llm } = scripted([{ text: '还是散文。' }])
    const outcome = await collectJson({ ...TASK, llm, attempts: 3 })
    expect(outcome.ok).toBe(false)
    expect(outcome.kind).toBe('format')
    expect(outcome.attempts).toBe(3)
  })

  it('sums the token cost of every attempt', async () => {
    const { llm } = scripted([{ text: '散文' }, { text: '{"facts":[]}' }])
    const outcome = await collectJson({ ...TASK, llm })
    expect(outcome.tokens).toEqual({ in: 20, out: 10 })
  })
})
