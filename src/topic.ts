/**
 * One topic file: its metadata, its facts, and the provenance line each fact
 * carries.
 *
 * A topic file holds every fact about one subject. That choice is what makes
 * nightly compaction possible — rewriting ten facts into three is a rewrite of
 * one file — and it is why every fact carries a stable anchor (`^f-xxxxxx`).
 * Compaction must preserve the anchors of the facts it keeps, or deduplication
 * and "this was superseded" marking both stop working.
 *
 * @module dsh-gaia-memory/topic
 */

import { createHash } from 'node:crypto'
import { fieldList, fieldString, parseFields, renderFields, splitDocument } from './frontmatter.ts'

/** Heading that starts the plugin-managed fact list. */
export const FACT_HEADING = '## 事实'

/** Fact-line pattern: a list item, an optional strikethrough, and an anchor. */
const FACT_LINE = /^-\s+(?:~~(.*?)~~|(.*?))\s+\^(f-[0-9a-z]{6})\s*$/
/** Provenance-line pattern: an indented list item under a fact. */
const PROVENANCE_LINE = /^\s+-\s+(.*)$/

/** How firmly a fact is grounded in what the session actually contained. */
export type Confidence = 'stated' | 'observed' | 'inferred'

/** One durable claim about the project or about the user. */
export interface Fact {
  /** Stable identity derived from the claim text, written as `^f-xxxxxx`. */
  anchor: string
  /** The claim, with any strikethrough removed. */
  text: string
  /** Whether a later fact replaced this one. Superseded facts stay until retention expires. */
  superseded: boolean
  /** The provenance line, e.g. ``出处 `ses_abc` #42 · stated · 2026-12-28``. */
  provenance: string
}

/** One parsed topic file. */
export interface TopicDoc {
  /** Human-facing subject name; the index shows it. */
  title: string
  /** Grouping tags, used by promotion and by index grouping. */
  tags: string[]
  /** ISO timestamp of creation, or an empty string when the file predates tracking. */
  created: string
  /** ISO timestamp of the last write. */
  updated: string
  /** Hand-written text after the frontmatter and before the fact heading; preserved verbatim. */
  preamble: string
  /** Facts in file order. */
  facts: Fact[]
}

/** A fact proposed for insertion, before it has an anchor or a timestamp. */
export interface FactInput {
  text: string
  confidence: Confidence
  /** Session that produced the claim. */
  session: string
  /** Event sequence inside that session. */
  seq: number
  /** Verbatim fragment the claim came from, when the model supplied one. */
  quote?: string
  /** Complete provenance line, used by facts that did not come from a session. */
  provenance?: string
  /** Extra note appended to the rendered provenance, e.g. that this was a back-fill. */
  suffix?: string
}

/** Fold a claim to the shape used for equality, so punctuation and spacing cannot fork one fact into two. */
export function normalizeClaim(text: string): string {
  return text
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase()
}

/**
 * Derive a fact's stable anchor from its claim text.
 * @param text - the claim.
 * @returns an anchor id of the form `f-xxxxxx`.
 */
export function anchorFor(text: string): string {
  return `f-${createHash('sha1').update(normalizeClaim(text)).digest('hex').slice(0, 6)}`
}

/** Today's date as `YYYY-MM-DD` in local time. */
export function today(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

/** Format one provenance line. */
export function renderProvenance(input: FactInput, date: string): string {
  const quote = input.quote === undefined || input.quote.trim().length === 0
    ? ''
    : ` · 原话「${input.quote.trim().replace(/\s+/g, ' ').slice(0, 120)}」`
  const suffix = input.suffix === undefined || input.suffix.length === 0 ? '' : ` · ${input.suffix}`
  return `出处 \`${input.session}\` #${input.seq} · ${input.confidence} · ${date}${quote}${suffix}`
}

/** Build a fact from a proposal, assigning its anchor. */
export function factFrom(input: FactInput, date = today()): Fact {
  const text = input.text.trim().replace(/\s+/g, ' ')
  return {
    anchor: anchorFor(text),
    text,
    superseded: false,
    provenance: input.provenance ?? renderProvenance(input, date),
  }
}

/**
 * Parse one topic file.
 * @param text - the whole file.
 * @param fallbackTitle - title to use when the frontmatter has none (usually the file stem).
 * @returns the parsed document, with an empty fact list when no fact heading exists.
 */
export function parseTopic(text: string, fallbackTitle: string): TopicDoc {
  const split = splitDocument(text)
  const fields = parseFields(split.raw)
  const body = split.body

  const bodyLines = body.split('\n')
  let headingAt = -1
  for (let index = 0; index < bodyLines.length; index += 1) {
    if ((bodyLines[index] as string).trim() === FACT_HEADING) {
      headingAt = index
      break
    }
  }
  // Without the heading a file is treated as free prose: nothing in it is
  // reinterpreted as a fact, which keeps hand-written notes out of the pipeline.
  const preamble = (headingAt < 0 ? bodyLines : bodyLines.slice(0, headingAt)).join('\n')
  const factRegion = headingAt < 0 ? '' : bodyLines.slice(headingAt + 1).join('\n')

  const facts: Fact[] = []
  for (const line of factRegion.split('\n')) {
    const fact = FACT_LINE.exec(line)
    if (fact !== null) {
      const text = (fact[1] ?? fact[2] ?? '').trim()
      const anchor = fact[3] as string
      if (text.length === 0) continue
      facts.push({ anchor, text, superseded: fact[1] !== undefined, provenance: '' })
      continue
    }
    const provenance = PROVENANCE_LINE.exec(line)
    const last = facts[facts.length - 1]
    if (provenance !== null && last !== undefined && last.provenance === '') {
      last.provenance = (provenance[1] as string).trim()
    }
  }

  return {
    title: fieldString(fields, 'title') ?? fallbackTitle,
    tags: fieldList(fields, 'tags'),
    created: fieldString(fields, 'created') ?? '',
    updated: fieldString(fields, 'updated') ?? '',
    preamble: preamble.trim(),
    facts,
  }
}

/**
 * Serialize one topic file.
 * @param doc - the document to render.
 * @param scope - which library the file belongs to; the path decides, the field only documents it.
 * @returns the full file text, ending with a newline.
 */
export function serializeTopic(doc: TopicDoc, scope: 'project' | 'global' = 'project'): string {
  const active = doc.facts.filter(fact => !fact.superseded).length
  const header = renderFields([
    ['title', doc.title],
    ['scope', scope],
    ['tags', doc.tags],
    ['created', doc.created],
    ['updated', doc.updated],
    ['facts', String(active)],
  ])
  const blocks: string[] = []
  if (doc.preamble.length > 0) blocks.push(doc.preamble)
  blocks.push(FACT_HEADING)
  const lines: string[] = []
  for (const fact of doc.facts) {
    lines.push(`- ${fact.superseded ? `~~${fact.text}~~` : fact.text} ^${fact.anchor}`)
    if (fact.provenance.length > 0) lines.push(`  - ${fact.provenance}`)
  }
  blocks.push(lines.join('\n'))
  return `${header}\n${blocks.filter(block => block.length > 0).join('\n\n')}\n`
}

/** Outcome of merging proposed facts into a document. */
export interface MergeResult {
  /** The document, updated in place. */
  doc: TopicDoc
  /** Facts that were actually appended. */
  added: Fact[]
  /** Proposals dropped because an equivalent fact already existed. */
  duplicates: number
}

/**
 * Mark one fact as no longer standing, recording why.
 *
 * Retirement is never deletion: the fact keeps its text behind a strikethrough
 * and gains a provenance note naming what replaced it. The nightly prune
 * eventually removes it, which gives a wrong fact a lifetime long enough to be
 * noticed and short enough not to be permanent.
 * @param doc - the document to update in place.
 * @param anchor - anchor of the fact to retire.
 * @param note - why it no longer stands, e.g. `被 ^f-abc123 推翻`.
 * @returns whether a fact was retired.
 */
export function retireFact(doc: TopicDoc, anchor: string, note: string): boolean {
  const fact = doc.facts.find(entry => entry.anchor === anchor)
  if (fact === undefined || fact.superseded) return false
  fact.superseded = true
  fact.provenance = fact.provenance.length > 0 ? `${fact.provenance} · ${note}` : note
  return true
}

/**
 * Append facts that the document does not already state.
 *
 * Equality is on normalized claim text, so rewording punctuation or spacing
 * cannot smuggle the same fact in twice. An existing fact is never modified:
 * only the nightly pass may rewrite or retire one.
 * @param doc - the document to extend.
 * @param inputs - proposals from one distillation run.
 * @param date - provenance date.
 * @returns the merge outcome.
 */
export function mergeFacts(doc: TopicDoc, inputs: readonly FactInput[], date = today()): MergeResult {
  const known = new Set(doc.facts.map(fact => normalizeClaim(fact.text)))
  const added: Fact[] = []
  let duplicates = 0
  for (const input of inputs) {
    const text = input.text.trim().replace(/\s+/g, ' ')
    if (text.length === 0) continue
    const key = normalizeClaim(text)
    if (known.has(key)) {
      duplicates += 1
      continue
    }
    known.add(key)
    const fact = factFrom({ ...input, text }, date)
    doc.facts.push(fact)
    added.push(fact)
  }
  return { doc, added, duplicates }
}
