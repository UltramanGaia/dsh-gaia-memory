import { describe, expect, it } from 'vitest'
import { anchorFor, mergeFacts, normalizeClaim, parseTopic, serializeTopic } from '../src/topic.ts'
import type { FactInput, TopicDoc } from '../src/topic.ts'

/** One proposal with a stable shape. */
function input(text: string, seq = 7): FactInput {
  return { text, confidence: 'stated', session: 'ses_test', seq }
}

/** An empty document. */
function emptyDoc(): TopicDoc {
  return { title: '部署与回滚', tags: ['deploy'], created: '2026-12-28T00:00:00.000Z', updated: '2026-12-28T00:00:00.000Z', preamble: '', facts: [] }
}

describe('normalizeClaim', () => {
  it('ignores spacing and punctuation differences', () => {
    expect(normalizeClaim('迁移 先于 备份。')).toBe(normalizeClaim('迁移先于备份'))
  })
})

describe('anchorFor', () => {
  it('is stable across rewording that normalization removes', () => {
    expect(anchorFor('迁移先于备份。')).toBe(anchorFor('迁移 先于  备份'))
    expect(anchorFor('迁移先于备份')).toMatch(/^f-[0-9a-f]{6}$/)
  })
})

describe('topic round trip', () => {
  it('preserves facts, provenance, tags and preamble', () => {
    const doc = emptyDoc()
    doc.preamble = '这一节是手写的背景说明。'
    mergeFacts(doc, [input('迁移步骤必须先于备份，否则无法回滚。', 42), input('回滚窗口只有 30 分钟。', 17)])

    const text = serializeTopic(doc, 'project')
    const parsed = parseTopic(text, 'fallback')

    expect(parsed.title).toBe('部署与回滚')
    expect(parsed.tags).toEqual(['deploy'])
    expect(parsed.preamble).toBe('这一节是手写的背景说明。')
    expect(parsed.facts.map(fact => fact.text)).toEqual([
      '迁移步骤必须先于备份，否则无法回滚。',
      '回滚窗口只有 30 分钟。',
    ])
    expect(parsed.facts[0]?.provenance).toContain('`ses_test` #42 · stated')
    expect(parsed.facts[0]?.anchor).toBe(anchorFor('迁移步骤必须先于备份，否则无法回滚。'))
  })

  it('keeps a superseded fact through a round trip', () => {
    const doc = emptyDoc()
    mergeFacts(doc, [input('旧版用 blue-green 切换。')])
    const superseded = doc.facts[0]
    expect(superseded).toBeDefined()
    superseded!.superseded = true

    const parsed = parseTopic(serializeTopic(doc), 'fallback')
    expect(parsed.facts).toHaveLength(1)
    expect(parsed.facts[0]?.superseded).toBe(true)
    expect(parsed.facts[0]?.text).toBe('旧版用 blue-green 切换。')
  })

  it('treats a file without a fact heading as prose rather than as facts', () => {
    const parsed = parseTopic('---\ntitle: 手写笔记\n---\n\n- 这不是事实，只是列表\n', 'fallback')
    expect(parsed.title).toBe('手写笔记')
    expect(parsed.facts).toEqual([])
  })
})

describe('mergeFacts', () => {
  it('never adds the same claim twice, however it is punctuated', () => {
    const doc = emptyDoc()
    mergeFacts(doc, [input('迁移先于备份。', 1)])
    const second = mergeFacts(doc, [input('迁移 先于 备份', 2), input('回滚窗口 30 分钟。', 3)])
    expect(second.duplicates).toBe(1)
    expect(second.added).toHaveLength(1)
    expect(doc.facts).toHaveLength(2)
  })
})
