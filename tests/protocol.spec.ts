import { describe, expect, it } from 'vitest'
import { citedSeqs, parseDistillAnswer } from '../src/distill/protocol.ts'

const WINDOW = '[U #10] 我们不用 pnpm 的 workspace\n[A #11] 明白\n'

describe('citedSeqs', () => {
  it('reads the sequences the transcript actually rendered', () => {
    expect([...citedSeqs(WINDOW)].sort()).toEqual([10, 11])
  })
})

describe('parseDistillAnswer', () => {
  it('accepts a plain JSON answer', () => {
    const outcome = parseDistillAnswer(
      JSON.stringify({ facts: [{ claim: '不用 workspace', topic: '工具链', seq: 10, confidence: 'stated' }] }),
      citedSeqs(WINDOW),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.facts).toHaveLength(1)
    expect(outcome.facts[0]?.confidence).toBe('stated')
    expect(outcome.facts[0]?.title).toBe('工具链')
  })

  it('accepts an answer wrapped in a code fence', () => {
    const fenced = '```json\n{"facts":[{"claim":"不用 workspace","topic":"工具链","seq":11}]}\n```'
    const outcome = parseDistillAnswer(fenced, citedSeqs(WINDOW))
    expect(outcome.ok).toBe(true)
  })

  it('drops a claim whose provenance was fabricated', () => {
    // `#999` never appeared in the window, so the claim is not credited.
    const outcome = parseDistillAnswer(
      JSON.stringify({ facts: [{ claim: '编造的事实', topic: 'x', seq: 999 }] }),
      citedSeqs(WINDOW),
    )
    expect(outcome.ok).toBe(false)
  })

  it('keeps the valid claims when a sibling is invalid', () => {
    const outcome = parseDistillAnswer(
      JSON.stringify({
        facts: [
          { claim: '有效', topic: 'a', seq: 10 },
          { claim: '编造', topic: 'b', seq: 999 },
        ],
      }),
      citedSeqs(WINDOW),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.facts.map(fact => fact.claim)).toEqual(['有效'])
  })

  it('reports an empty fact list as success', () => {
    const outcome = parseDistillAnswer('{"facts":[]}', citedSeqs(WINDOW))
    expect(outcome).toEqual({ ok: true, facts: [] })
  })

  it('defaults an unknown confidence to stated rather than inventing one', () => {
    const outcome = parseDistillAnswer(
      JSON.stringify({ facts: [{ claim: 'a', topic: 'x', seq: 10, confidence: 'certain' }] }),
      citedSeqs(WINDOW),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.facts[0]?.confidence).toBe('stated')
  })

  it('rejects an answer with no JSON at all', () => {
    expect(parseDistillAnswer('我记得你们不用 workspace。', new Set())).toEqual({
      ok: false,
      error: 'answer contained no JSON object',
    })
  })
})
