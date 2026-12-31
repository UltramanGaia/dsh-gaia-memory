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
  /**
   * Provider-reported failure delivered on the stream's finish chunk.
   *
   * Adapters may end a failed call with `finish.reason = { kind: 'error' }`
   * instead of throwing. Ignoring it made a provider outage look like a model
   * that answered without JSON, which is why one night of reconcile failed with
   * zero tokens and no explanation.
   */
  failure: { message: string; code: string; status?: number } | undefined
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
  let failure: CollectedAnswer['failure']
  for await (const chunk of llm.stream(options)) {
    if (chunk.type === 'text-delta') parts.push(chunk.text)
    else if (chunk.type === 'usage') {
      tokens.in += chunk.usage.inputTokens
      tokens.out += chunk.usage.outputTokens
    } else if (chunk.type === 'finish') {
      if (chunk.reason.kind === 'max-tokens') truncated = true
      else if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
        const { message, code, status } = chunk.reason.failure
        failure = status === undefined ? { message, code } : { message, code, status }
      }
    }
  }
  return { text: parts.join(''), tokens, truncated, failure }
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

/** What one model pass produced, across however many attempts it took. */
export interface JsonOutcome<T> {
  /** Whether a parseable answer was obtained. */
  ok: boolean
  /** The parsed value, present only when `ok`. */
  value: T | undefined
  /** Why it failed: no usable answer was obtained, or the request itself failed. */
  kind: 'ok' | 'format' | 'provider'
  /** Failure reason, present only when not `ok`. */
  error: string | undefined
  /** Summed token cost across every attempt. */
  tokens: { in: number; out: number }
  /** How many model calls were spent. */
  attempts: number
  /** Whether the last attempt was cut off by the token bound. */
  truncated: boolean
}

/** What {@link collectJson} needs to drive one parse-and-repair loop. */
export interface JsonTask<T> {
  /** The runtime's model service. */
  llm: LlmStream
  /** Provider route. */
  provider: string
  /** Model id. */
  model: string
  /** System slot text. */
  system: string
  /** The full instruction and payload for the first attempt. */
  prompt: string
  /** Response token bound per attempt. */
  maxTokens: number
  /** Cancellation, shared by every attempt. */
  signal: AbortSignal | undefined
  /** The JSON shape the answer must have, quoted back when repairing. */
  formatHint: string
  /** Validates one raw answer. */
  parse: (raw: string) => { ok: true; value: T } | { ok: false; error: string }
  /** Most attempts, including the first. Defaults to 3. */
  attempts?: number
}

/** Build the prompt that asks for a format fix rather than an answer. */
function repairPrompt(badAnswer: string, formatHint: string, reason: string): string {
  return [
    '你上一次的输出没有通过校验。下面把它原样给你。',
    '请**只把它转换成要求的 JSON 格式**：保留你原来的结论，不要新增、不要删除、不要重新思考。',
    `本次的问题：${reason}`,
    '只输出 JSON 对象本身，不要解释、不要代码围栏。',
    '',
    '## 你上一次的输出',
    '',
    '```',
    badAnswer.trim().slice(0, 12_000),
    '```',
    '',
    '## 要求的格式',
    '',
    formatHint,
  ].join('\n')
}

/**
 * Ask the model for JSON, and make it fix its own formatting when it does not.
 *
 * A model that explains rather than answers is not a dead end — it usually has
 * the conclusion already, in prose. Feeding that prose back with the schema and
 * "convert this, do not rethink" recovers the answer far more often than telling
 * it, abstractly, that it failed. The abstract nudge is kept as the last resort.
 *
 * A *truncated* answer is not repairable: the tail is gone, so the only useful
 * move is to ask again for fewer entries.
 * @param task - prompt, schema, parser, and model route.
 * @returns the parsed value, or the failure with its total cost.
 */
export async function collectJson<T>(task: JsonTask<T>): Promise<JsonOutcome<T>> {
  const limit = Math.max(1, task.attempts ?? 3)
  const tokens = { in: 0, out: 0 }
  let lastError = 'no attempt made'
  let lastTruncated = false
  let bad = ''

  /**
   * A cut-off answer is a capacity problem, so the retry widens the bound
   * instead of only shortening the request. Observed: three reconcile attempts
   * each stopped at exactly 2048 tokens, so the batch never had room to finish.
   */
  const run = async (prompt: string): Promise<{ text: string; failure: CollectedAnswer['failure'] }> => {
    const bound = lastTruncated ? Math.min(task.maxTokens * 2, 8192) : task.maxTokens
    const answer = await collectAnswer(task.llm, {
      provider: task.provider,
      model: task.model,
      system: task.system,
      messages: oneShot(prompt, task.system),
      maxTokens: bound,
      ...(task.signal === undefined ? {} : { signal: task.signal }),
    })
    tokens.in += answer.tokens.in
    tokens.out += answer.tokens.out
    lastTruncated = answer.truncated
    return { text: answer.text, failure: answer.failure }
  }

  for (let attempt = 1; attempt <= limit; attempt += 1) {
    let prompt: string
    if (attempt === 1) prompt = task.prompt
    else if (lastTruncated) {
      // The tail was cut off, so there is nothing to convert; ask for less.
      prompt = `${task.prompt}\n\n## 注意\n\n上一次的输出被长度上限截断了。这次只输出最重要的少量条目（不超过 5 条），确保 JSON 完整闭合。`
    } else if (bad.trim().length > 0) {
      prompt = repairPrompt(bad, task.formatHint, lastError)
    } else {
      prompt = `${task.prompt}${JSON_RETRY_SUFFIX}`
    }

    let raw: string
    try {
      const answer = await run(prompt)
      raw = answer.text
      // Some adapters report a failed call on the finish chunk rather than by
      // throwing. Without this check the caller would parse an empty answer and
      // blame the model's formatting.
      if (answer.failure !== undefined) {
        const status = answer.failure.status === undefined ? '' : ` (HTTP ${answer.failure.status})`
        lastError = `provider error: ${answer.failure.message}${status} [${answer.failure.code}]`
        return { ok: false, kind: 'provider', value: undefined, error: lastError, tokens, attempts: attempt, truncated: lastTruncated }
      }
    } catch (error: unknown) {
      lastError = error instanceof Error ? error.message : String(error)
      // A provider error is not a formatting problem; report it as it is.
      return { ok: false, kind: 'provider', value: undefined, error: lastError, tokens, attempts: attempt, truncated: lastTruncated }
    }

    const parsed = task.parse(raw)
    if (parsed.ok) {
      return { ok: true, kind: 'ok', value: parsed.value, error: undefined, tokens, attempts: attempt, truncated: lastTruncated }
    }
    lastError = parsed.error
    bad = raw
  }

  return { ok: false, kind: 'format', value: undefined, error: lastError, tokens, attempts: limit, truncated: lastTruncated }
}
