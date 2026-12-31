/**
 * Parsing and validating what the distillation model returns.
 *
 * A model answer is untrusted input. Nothing it says is written until it has
 * been parsed, checked against the window it was shown, and filtered: a claim
 * must cite a sequence number that actually appears in the conversation text,
 * which makes fabricated provenance detectable instead of silently recorded.
 *
 * @module dsh-gaia-memory/distill/protocol
 */

import type { Confidence } from '../topic.ts'

/** One validated fact proposal. */
export interface ProposedFact {
  /** The claim as the model stated it. */
  claim: string
  /** Subject the fact belongs to. */
  topic: string
  /** Display title used when the topic file has to be created. */
  title: string
  /** Grouping tags. */
  tags: string[]
  /** How firmly the claim is grounded. */
  confidence: Confidence
  /** Event sequence the claim cites. */
  seq: number
  /** Verbatim supporting fragment, when supplied. */
  quote?: string
}

/** Outcome of reading one model answer. */
export type ParseOutcome =
  | { ok: true; facts: ProposedFact[] }
  | { ok: false; error: string }

/** Accepted spelling of the confidence field. */
const CONFIDENCES = new Set<string>(['stated', 'observed', 'inferred'])

/**
 * Extract the outermost JSON object from an answer that may be fenced or padded.
 * @param text - raw model output.
 * @returns the parsed object, or undefined when no object parses.
 */
function extractObject(text: string): Record<string, unknown> | undefined {
  const withoutFence = text.replace(/^[\s\S]*?```(?:json)?\s*\n/, '').replace(/\n```[\s\S]*$/, '')
  const candidates = [withoutFence, text]
  for (const candidate of candidates) {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start < 0 || end <= start) continue
    try {
      const parsed: unknown = JSON.parse(candidate.slice(start, end + 1))
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // Try the next candidate.
    }
  }
  return undefined
}

/** Read a string field, trimmed. */
function stringOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Read a tag list, dropping non-strings and empties. */
function tagsOf(value: unknown): string[] {
  if (!Array.isArray(value)) {
    const single = stringOf(value)
    return single.length > 0 ? [single] : []
  }
  return value.map(entry => stringOf(entry)).filter(entry => entry.length > 0).slice(0, 8)
}

/**
 * Parse and validate a distillation answer.
 * @param raw - the model's raw text.
 * @param allowedSeqs - sequence numbers that actually appear in the window shown.
 * @returns validated proposals, or the reason the answer was unusable.
 */
export function parseDistillAnswer(raw: string, allowedSeqs: ReadonlySet<number>): ParseOutcome {
  const object = extractObject(raw)
  if (object === undefined) return { ok: false, error: 'answer contained no JSON object' }
  const list = object['facts']
  if (!Array.isArray(list)) return { ok: false, error: 'answer has no facts array' }

  const facts: ProposedFact[] = []
  let invalid = 0
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) {
      invalid += 1
      continue
    }
    const record = entry as Record<string, unknown>
    const claim = stringOf(record['claim'])
    if (claim.length === 0) {
      invalid += 1
      continue
    }
    const seq = typeof record['seq'] === 'number' ? Math.trunc(record['seq']) : Number.NaN
    if (!Number.isSafeInteger(seq) || !allowedSeqs.has(seq)) {
      // Fabricated or stale provenance: the claim is dropped rather than credited.
      invalid += 1
      continue
    }
    const confidenceRaw = stringOf(record['confidence']).toLowerCase()
    const title = stringOf(record['title'])
    const topic = stringOf(record['topic']) || title || claim.slice(0, 24)
    const quote = stringOf(record['quote'])
    const fact: ProposedFact = {
      claim,
      topic,
      title: title || topic,
      tags: tagsOf(record['tags']),
      confidence: CONFIDENCES.has(confidenceRaw) ? (confidenceRaw as Confidence) : 'stated',
      seq,
    }
    if (quote.length > 0) fact.quote = quote
    facts.push(fact)
  }

  if (facts.length === 0) {
    return invalid > 0
      ? { ok: false, error: `all ${invalid} proposals were invalid` }
      : { ok: true, facts: [] }
  }
  return { ok: true, facts }
}

/**
 * Collect the sequence numbers a conversation window actually rendered.
 * @param conversation - the `#seq`-annotated transcript text.
 * @returns the set of cited sequence numbers.
 */
export function citedSeqs(conversation: string): Set<number> {
  const found = new Set<number>()
  for (const match of conversation.matchAll(/#(\d+)\]/g)) {
    const seq = Number(match[1])
    if (Number.isSafeInteger(seq)) found.add(seq)
  }
  return found
}

/** One fact after compaction: a possibly rewritten claim under its original anchor. */
export interface CompressedFact {
  /** Anchor of the fact this line stands for; must be one the topic already had. */
  anchor: string
  /** Possibly rewritten claim text. */
  text: string
  /** Whether the line is marked as superseded. */
  superseded: boolean
  /** Anchors this line absorbed, listed in the provenance for traceability. */
  mergedAnchors: string[]
}

/** Outcome of reading one compaction answer. */
export type CompressOutcome =
  | { ok: true; facts: CompressedFact[] }
  | { ok: false; error: string }

/**
 * Parse and validate a compaction answer.
 *
 * Compaction may reword, merge, and retire — but it may not invent. Every anchor
 * it returns must already exist in the topic, and no anchor may appear twice:
 * either rule broken rejects the whole answer, because a silently fabricated
 * anchor would attach new content to provenance that never supported it.
 * @param raw - the model's raw text.
 * @param knownAnchors - anchors present in the topic before compaction.
 * @returns the rewritten fact list, or the reason it was rejected.
 */
export function parseCompressAnswer(raw: string, knownAnchors: ReadonlySet<string>): CompressOutcome {
  const object = extractObject(raw)
  if (object === undefined) return { ok: false, error: 'answer contained no JSON object' }
  const list = object['facts']
  if (!Array.isArray(list)) return { ok: false, error: 'answer has no facts array' }
  if (list.length === 0) return { ok: false, error: 'compaction may not empty a topic' }

  const seen = new Set<string>()
  const facts: CompressedFact[] = []
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) return { ok: false, error: 'fact entry was not an object' }
    const record = entry as Record<string, unknown>
    const anchor = stringOf(record['anchor'])
    const text = stringOf(record['text'])
    if (text.length === 0) return { ok: false, error: 'a compacted fact had no text' }
    if (!knownAnchors.has(anchor)) return { ok: false, error: `unknown anchor ${JSON.stringify(anchor)}` }
    if (seen.has(anchor)) return { ok: false, error: `anchor ${anchor} appeared twice` }
    seen.add(anchor)

    const merged: string[] = []
    const rawMerged = record['mergedAnchors']
    if (Array.isArray(rawMerged)) {
      for (const candidate of rawMerged) {
        const absorbed = stringOf(candidate)
        if (!knownAnchors.has(absorbed)) return { ok: false, error: `unknown merged anchor ${JSON.stringify(absorbed)}` }
        if (seen.has(absorbed)) return { ok: false, error: `anchor ${absorbed} appeared twice` }
        seen.add(absorbed)
        merged.push(absorbed)
      }
    }
    facts.push({ anchor, text, superseded: record['superseded'] === true, mergedAnchors: merged })
  }
  // Compression reduces redundancy; it does not get to forget facts. Every
  // standing anchor must map to exactly one compacted fact. A silent omission
  // is how a 45-fact topic shrank to 4 and lost 23 anchors in one night.
  const missing = [...knownAnchors].filter(anchor => !seen.has(anchor))
  if (missing.length > 0) {
    const named = missing.slice(0, 10)
    return { ok: false, error: `compaction dropped ${missing.length} anchor(s): ${named.join(', ')}${missing.length > 10 ? ' …' : ''}` }
  }
  return { ok: true, facts }
}

/** One cross-project claim proposed for promotion. */
export interface PromotedFact {
  /** The generalised claim. */
  claim: string
  /** Subject the claim belongs to under `global/`. */
  title: string
  /** Grouping tags for the global topic. */
  tags: string[]
}

/** Outcome of reading one promotion answer. */
export type PromoteOutcome =
  | { ok: true; facts: PromotedFact[] }
  | { ok: false; error: string }

/** Most claims one promotion call may return. */
const MAX_PROMOTED = 2

/**
 * Parse and validate a promotion answer.
 *
 * Promotion has no anchors to check against, so its own limit is the guard: at
 * most two claims per call, and an empty list is a legitimate answer meaning
 * "these are coincidences, not shared experience".
 * @param raw - the model's raw text.
 * @returns the proposed claims, or the reason the answer was unusable.
 */
export function parsePromoteAnswer(raw: string): PromoteOutcome {
  const object = extractObject(raw)
  if (object === undefined) return { ok: false, error: 'answer contained no JSON object' }
  const list = object['facts']
  if (!Array.isArray(list)) return { ok: false, error: 'answer has no facts array' }
  const facts: PromotedFact[] = []
  for (const entry of list.slice(0, MAX_PROMOTED)) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    const claim = stringOf(record['claim'])
    if (claim.length === 0) continue
    const title = stringOf(record['title'])
    facts.push({ claim, title: title.length > 0 ? title : claim.slice(0, 24), tags: tagsOf(record['tags']) })
  }
  return { ok: true, facts }
}

/** One fact the reconciliation wants taken out of circulation. */
export interface RetireOp {
  /** Anchor of the fact to retire. */
  anchor: string
  /** Anchor of the fact that replaces it, when one does. */
  by?: string
  /** Why it no longer stands. */
  why: string
}

/** Outcome of reading one reconciliation answer. */
export type ReconcileOutcome =
  | { ok: true; ops: RetireOp[] }
  | { ok: false; error: string }

/** Most retirements one reconciliation call may return. */
const MAX_RETIRE = 20

/**
 * Parse and validate a reconciliation answer.
 *
 * Every anchor must already exist and each retired fact may be named once. A
 * fabricated anchor rejects the whole answer: unlike a claim, a retirement acts
 * on knowledge that is already stored, so acting on an unverified map is worse
 * than skipping the night.
 * @param raw - the model's raw text.
 * @param knownAnchors - anchors present in the scope.
 * @returns the validated operations, or the reason the answer was unusable.
 */
export function parseReconcileAnswer(raw: string, knownAnchors: ReadonlySet<string>): ReconcileOutcome {
  const object = extractObject(raw)
  if (object === undefined) return { ok: false, error: 'answer contained no JSON object' }
  const list = object['retire']
  if (!Array.isArray(list)) return { ok: false, error: 'answer has no retire array' }

  const seen = new Set<string>()
  const ops: RetireOp[] = []
  for (const entry of list.slice(0, MAX_RETIRE)) {
    if (typeof entry !== 'object' || entry === null) return { ok: false, error: 'entry was not an object' }
    const record = entry as Record<string, unknown>
    const anchor = stringOf(record['anchor'])
    if (!knownAnchors.has(anchor)) return { ok: false, error: `unknown anchor ${JSON.stringify(anchor)}` }
    if (seen.has(anchor)) return { ok: false, error: `anchor ${anchor} appeared twice` }
    seen.add(anchor)
    const by = stringOf(record['by'])
    if (by.length > 0) {
      if (by === anchor) return { ok: false, error: `anchor ${anchor} replaced itself` }
      if (!knownAnchors.has(by)) return { ok: false, error: `unknown replacement ${JSON.stringify(by)}` }
    }
    const why = stringOf(record['why'])
    // Retiring without a named replacement needs an explicit reason.
    if (by.length === 0 && why.length === 0) return { ok: false, error: `anchor ${anchor} retired without a reason` }
    ops.push(by.length > 0 ? { anchor, by, why } : { anchor, why })
  }
  return { ok: true, ops }
}

/** One topic's rewritten tag list. */
export type TagsOutcome =
  | { ok: true; tags: string[] }
  | { ok: false; error: string }

/**
 * Parse and validate a tag-cleanup answer.
 *
 * The answer may only pick from the existing tags: a cleanup pass shrinks a tag
 * list, it does not introduce a new vocabulary. A tag that was never present is
 * an invented one and rejects the whole answer.
 * @param raw - the model's raw text.
 * @param knownTags - tags the topic already carried.
 * @param max - most tags the answer may keep.
 * @returns the trimmed tag list, or the reason the answer was unusable.
 */
export function parseTagsAnswer(raw: string, knownTags: ReadonlySet<string>, max: number): TagsOutcome {
  const object = extractObject(raw)
  if (object === undefined) return { ok: false, error: 'answer contained no JSON object' }
  const list = object['tags']
  if (!Array.isArray(list)) return { ok: false, error: 'answer has no tags array' }
  const tags: string[] = []
  for (const entry of list) {
    const tag = stringOf(entry)
    if (tag.length === 0) continue
    if (!knownTags.has(tag)) return { ok: false, error: `unknown tag ${JSON.stringify(tag)}` }
    if (!tags.includes(tag)) tags.push(tag)
  }
  return { ok: true, tags: tags.slice(0, max) }
}
