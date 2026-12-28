import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TranscriptBuffer } from '../src/transcript.ts'

/** Minimal committed-event stand-in; only the fields the buffer reads are present. */
function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, type, data, time: 0 } as unknown as SessionEvent
}

/** A user message produced by the person. */
function userMessage(seq: number, text: string, kind: 'user' | 'other' = 'user'): SessionEvent {
  return event(seq, 'user/message', {
    source: kind === 'user' ? { kind: 'user' } : { kind: 'model-selection' },
    content: [{ type: 'text', text }],
  })
}

/** An assistant message with prose and one tool call. */
function assistantMessage(seq: number, text: string, tool?: string): SessionEvent {
  const content: unknown[] = [{ type: 'text', text }]
  if (tool !== undefined) content.push({ type: 'tool-call', name: tool, arguments: '{}' })
  return event(seq, 'assistant/message', { message: { content }, turn: 1, step: 1 })
}

describe('TranscriptBuffer', () => {
  it('renders user, assistant, and tool names, but no injected context', () => {
    const buffer = new TranscriptBuffer(10_000)
    buffer.append(event(1, 'turn/start', {}))
    buffer.append(userMessage(2, '提交前要先跑迁移'))
    buffer.append(assistantMessage(3, '好的', 'bash'))
    buffer.append(userMessage(4, '这是别的插件注入的上下文', 'other'))

    const window = buffer.since(-1, 10_000)
    expect(window.text).toContain('[U #2] 提交前要先跑迁移')
    expect(window.text).toContain('[A #3] 好的')
    expect(window.text).toContain('[T #3] bash')
    expect(window.text).not.toContain('别的插件注入的上下文')
    expect(window.toSeq).toBe(4)
    expect(window.turns).toBe(1)
  })

  it('returns only what follows the cursor', () => {
    const buffer = new TranscriptBuffer(10_000)
    buffer.append(userMessage(2, '第一轮'))
    buffer.append(userMessage(5, '第二轮'))
    const window = buffer.since(2, 10_000)
    expect(window.text).toBe('[U #5] 第二轮')
    expect(window.toSeq).toBe(5)
  })

  it('reports an empty window instead of moving the cursor backwards', () => {
    const buffer = new TranscriptBuffer(10_000)
    buffer.append(userMessage(2, '第一轮'))
    const window = buffer.since(9, 10_000)
    expect(window.text).toBe('')
    expect(window.toSeq).toBe(9)
  })

  it('keeps the newest lines and says it truncated', () => {
    const buffer = new TranscriptBuffer(10_000)
    for (let seq = 1; seq <= 30; seq += 1) buffer.append(userMessage(seq, `第 ${seq} 行内容`))
    const window = buffer.since(-1, 120)
    expect(window.truncated).toBe(true)
    expect(window.text).toContain('#30')
    expect(window.text).not.toContain('#1]')
  })

  it('honours its own retention bound', () => {
    const buffer = new TranscriptBuffer(400)
    for (let seq = 1; seq <= 40; seq += 1) buffer.append(userMessage(seq, `第 ${seq} 行足够长的一点内容`))
    // The oldest lines fall out of the buffer itself, not just the rendered window.
    expect(buffer.since(-1, 100_000).text).not.toContain('#1]')
    expect(buffer.since(-1, 100_000).text).toContain('#40')
  })
})
