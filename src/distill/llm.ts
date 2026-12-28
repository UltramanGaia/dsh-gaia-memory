/**
 * The one place a model answer is collected.
 *
 * Distillation and compaction both stream a single one-shot request and need the
 * same two things out of it: the text and what it cost. Keeping that here means
 * neither pipeline can drift on how a stream is drained or how usage is summed.
 *
 * @module dsh-gaia-memory/distill/llm
 */

import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

/** The model-call surface this plugin needs, narrowed to what it uses. */
export interface LlmStream {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/** A collected answer. */
export interface CollectedAnswer {
  /** Concatenated text deltas. */
  text: string
  /** Summed input and output tokens, or zeros when the adapter reported none. */
  tokens: { in: number; out: number }
  /**
   * Whether the provider stopped because the answer hit its token bound.
   *
   * A truncated answer usually parses as garbage: the opening brace is there
   * and the closing one is not. Reporting it separately lets a caller tell
   * "the model answered badly" from "the window was too big for one answer",
   * which are different problems with different fixes.
   */
  truncated: boolean
}

/**
 * Drain one streamed model call.
 * @param llm - the runtime's model service.
 * @param options - the complete request.
 * @returns the answer text and its token cost.
 * @throws whatever the provider threw; callers decide whether to retry.
 */
export async function collectAnswer(llm: LlmStream, options: GenerateOptions): Promise<CollectedAnswer> {
  const parts: string[] = []
  const tokens = { in: 0, out: 0 }
  let truncated = false
  for await (const chunk of llm.stream(options)) {
    if (chunk.type === 'text-delta') parts.push(chunk.text)
    else if (chunk.type === 'usage') {
      tokens.in += chunk.usage.inputTokens
      tokens.out += chunk.usage.outputTokens
    } else if (chunk.type === 'finish' && chunk.reason.kind === 'max-tokens') truncated = true
  }
  return { text: parts.join(''), tokens, truncated }
}

/**
 * Build the messages array for one one-shot request.
 * @param prompt - the whole instruction and payload.
 * @param system - system slot text.
 * @returns a single user message.
 */
export function oneShot(prompt: string, system: string): GenerateOptions['messages'] {
  return [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
}

/**
 * Instruction appended when a model answered with something other than JSON.
 *
 * Nightly passes have no second chance until tomorrow, so a prose answer costs a
 * whole night's maintenance. One retry that names the failure converts most of
 * those into a usable answer.
 */
export const JSON_RETRY_SUFFIX = `

## 注意

你上一次的回答不是合法 JSON。这次只输出那个 JSON 对象本身：不要解释、不要前后缀、不要代码围栏。`
