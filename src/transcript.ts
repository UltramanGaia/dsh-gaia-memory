/**
 * The conversation window a distillation reads.
 *
 * Events arrive through `session/event`, one committed append at a time, and are
 * folded into a bounded text buffer. Only what a distillation needs survives:
 * user and assistant prose, plus the *names* of tools that were called. Tool
 * output is deliberately not kept — it dominates the volume and carries the
 * work product rather than the knowledge.
 *
 * Plugin-sourced messages are excluded. A recalled memory is context this
 * plugin already owns, and re-distilling it would let memory feed on itself.
 *
 * The same fold is reused by the nightly back-fill, which reads a stored log
 * instead of a live feed. That is why {@link entriesOf} is a free function
 * rather than a method: one definition of "what a message contributes" serves
 * both paths.
 *
 * @module dsh-gaia-memory/transcript
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** One line of the distilled conversation. */
export interface TranscriptEntry {
  /** Event sequence the line came from, used as the provenance `#seq`. */
  seq: number
  /** Who produced it. */
  role: 'user' | 'assistant' | 'tool'
  /** Normalized single-line text. */
  text: string
  /** Event time in epoch milliseconds, used to date a back-filled fact honestly. */
  time?: number
}

/** A window of the conversation, ready to be rendered into a prompt. */
export interface TranscriptWindow {
  /** Rendered text, empty when the window holds nothing. */
  text: string
  /** Highest sequence included; the cursor to advance to after a successful run. */
  toSeq: number
  /** Number of turns started inside the window. */
  turns: number
  /** Whether earlier content had to be dropped to fit the byte bound. */
  truncated: boolean
}

/** Collapse whitespace so one message cannot occupy a whole prompt line budget. */
function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Concatenate the text blocks of one message. */
function proseOf(content: readonly { type: string }[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') {
      const text = (block as { text?: string }).text
      if (typeof text === 'string' && text.length > 0) parts.push(text)
    }
  }
  return flatten(parts.join('\n'))
}

/** Tool names invoked by one assistant message. */
function toolNamesOf(content: readonly { type: string }[]): string[] {
  const names: string[] = []
  for (const block of content) {
    if (block.type === 'tool-call') {
      const name = (block as { name?: string }).name
      if (typeof name === 'string' && name.length > 0) names.push(name)
    }
  }
  return names
}

/**
 * Fold one committed event into zero or more transcript lines.
 *
 * Messages another producer injected are skipped: only what the person actually
 * wrote, and what the model answered, is the user's knowledge.
 * @param event - one committed session event.
 * @returns the lines this event contributes, in order.
 */
export function entriesOf(event: SessionEvent): TranscriptEntry[] {
  if (event.type === 'user/message') {
    const message = event.data
    if (message.source.kind !== 'user') return []
    const text = proseOf(message.content)
    return text.length === 0 ? [] : [{ seq: event.seq, role: 'user', text, time: event.time }]
  }
  if (event.type === 'assistant/message') {
    const entries: TranscriptEntry[] = []
    const text = proseOf(event.data.message.content)
    if (text.length > 0) entries.push({ seq: event.seq, role: 'assistant', text, time: event.time })
    for (const name of toolNamesOf(event.data.message.content)) {
      entries.push({ seq: event.seq, role: 'tool', text: name, time: event.time })
    }
    return entries
  }
  return []
}

/** Render one entry as a prompt line. */
export function renderEntry(entry: TranscriptEntry): string {
  const tag = entry.role === 'user' ? 'U' : entry.role === 'assistant' ? 'A' : 'T'
  return `[${tag} #${entry.seq}] ${entry.text}`
}

/**
 * Render entries committed after a cursor, newest-first fit.
 * @param entries - the candidate entries, in ascending sequence order.
 * @param fromSeq - last sequence already distilled; `-1` means everything.
 * @param maxBytes - byte bound for the rendered text.
 * @returns the rendered lines and whether the front had to be dropped.
 */
export function renderWindow(
  entries: readonly TranscriptEntry[],
  fromSeq: number,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const selected = entries.filter(entry => entry.seq > fromSeq)
  const lines: string[] = []
  let used = 0
  let truncated = false
  for (let index = selected.length - 1; index >= 0; index -= 1) {
    const line = renderEntry(selected[index] as TranscriptEntry)
    const cost = Buffer.byteLength(line, 'utf8') + 1
    if (used + cost > maxBytes) {
      truncated = true
      break
    }
    used += cost
    lines.unshift(line)
  }
  return { text: lines.join('\n'), truncated }
}

/**
 * Index a rendered window by the event sequence each line came from.
 *
 * Distillation quotes a fragment as evidence, and that quote is only worth
 * storing if it is verbatim. Re-reading the rendered window is the cheapest way
 * to check: the text is already assembled, and a line carries its own sequence.
 * @param text - a window rendered by {@link renderEntry}.
 * @returns the line text per sequence.
 */
export function linesBySeq(text: string): Map<number, string> {
  const lines = new Map<number, string>()
  for (const line of text.split('\n')) {
    const match = /^\[[UAT] #(\d+)\] (.*)$/.exec(line)
    if (match === null) continue
    const seq = Number(match[1])
    if (Number.isSafeInteger(seq)) lines.set(seq, (match[2] ?? '').trim())
  }
  return lines
}

/** Bounded, incrementally filled conversation buffer for one session. */
export class TranscriptBuffer {
  private readonly entries: TranscriptEntry[] = []
  private readonly turnSeqs: number[] = []
  private bytes = 0
  private floorSeq = -1
  private earliestSeq = -1

  /**
   * @param limitBytes - total text this buffer may retain before dropping the oldest lines.
   */
  constructor(private readonly limitBytes: number) {}

  /** Highest sequence ever appended, or -1 before the first event. */
  get lastSeq(): number {
    return this.floorSeq
  }

  /** Lowest sequence ever appended, or -1 before the first event. */
  get oldestSeq(): number {
    return this.earliestSeq
  }

  /** Push one line, trimming from the front until the byte bound holds. */
  private push(entry: TranscriptEntry): void {
    this.entries.push(entry)
    this.bytes += Buffer.byteLength(entry.text, 'utf8') + 16
    while (this.bytes > this.limitBytes && this.entries.length > 1) {
      const dropped = this.entries.shift()
      if (dropped === undefined) break
      this.bytes -= Buffer.byteLength(dropped.text, 'utf8') + 16
    }
  }

  /**
   * Fold one committed session event into the buffer.
   * @param event - the event as delivered by `session/event`.
   */
  append(event: SessionEvent): void {
    this.floorSeq = Math.max(this.floorSeq, event.seq)
    this.earliestSeq = this.earliestSeq < 0 ? event.seq : Math.min(this.earliestSeq, event.seq)
    if (event.type === 'turn/start') {
      this.turnSeqs.push(event.seq)
      return
    }
    for (const entry of entriesOf(event)) this.push(entry)
  }

  /**
   * Render the lines committed after a cursor.
   * @param fromSeq - last sequence already distilled; `-1` means everything.
   * @param maxBytes - byte bound for the rendered text.
   * @returns the window, with `toSeq` never moving backwards.
   */
  since(fromSeq: number, maxBytes: number): TranscriptWindow {
    const turns = this.turnSeqs.filter(seq => seq > fromSeq).length
    const selected = this.entries.filter(entry => entry.seq > fromSeq)
    if (selected.length === 0) {
      // Everything up to the buffer floor has been considered, even when none of
      // it was worth rendering, so the cursor may still move forward.
      return { text: '', toSeq: Math.max(fromSeq, this.floorSeq, 0), turns, truncated: false }
    }
    const rendered = renderWindow(selected, fromSeq, maxBytes)
    // Advance past every considered event, not just the rendered ones: a filtered
    // message must not be reconsidered on the next run.
    const toSeq = Math.max(fromSeq, this.floorSeq, ...selected.map(entry => entry.seq))
    return { text: rendered.text, toSeq, turns, truncated: rendered.truncated }
  }
}
