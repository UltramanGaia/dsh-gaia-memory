/**
 * A deliberately narrow YAML frontmatter reader and writer.
 *
 * Topic files are shared artifacts: a person may hand-edit them, and an editor
 * may rewrite their newlines. This module therefore reads only the shapes the
 * plugin itself writes (`key: scalar`, `key: [a, b]`, and indented sequences)
 * and leaves every other line untouched, so an unfamiliar field survives a
 * plugin write instead of being dropped by a full YAML round-trip.
 *
 * @module dsh-gaia-memory/frontmatter
 */

/** Frontmatter delimiter line, allowing trailing whitespace. */
const DELIMITER = /^---\s*$/
/** A top-level `key:` line. */
const KEY_LINE = /^([A-Za-z][\w-]*)\s*:(.*)$/
/** An indented sequence entry. */
const SEQUENCE_ITEM = /^\s+-\s*(.+?)\s*$/

/** One frontmatter block split from its body. */
export interface Split {
  /** Raw field lines between the delimiters, or undefined when no block exists. */
  raw: string[] | undefined
  /** Everything after the closing delimiter, newline-joined and not trimmed. */
  body: string
}

/**
 * Split a document into its frontmatter lines and body.
 * @param text - the whole file.
 * @returns the split, with `raw` undefined when no terminated block is present.
 */
export function splitDocument(text: string): Split {
  const normalized = text.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length === 0 || !DELIMITER.test(lines[0] as string)) return { raw: undefined, body: normalized }
  for (let index = 1; index < lines.length; index += 1) {
    if (!DELIMITER.test(lines[index] as string)) continue
    return { raw: lines.slice(1, index), body: lines.slice(index + 1).join('\n') }
  }
  // An unterminated block is not frontmatter; the whole file is the body.
  return { raw: undefined, body: normalized }
}

/** Strip one layer of matching quotes. */
function unquote(value: string): string {
  const quoted = /^(["'])(.*)\1$/.exec(value)
  return quoted === null ? value : (quoted[2] as string)
}

/** Split an inline sequence or a bare comma-separated scalar. */
function inlineList(value: string): string[] {
  const bracketed = /^\[(.*)\]$/.exec(value)
  return (bracketed === null ? value : (bracketed[1] as string))
    .split(',')
    .map(entry => unquote(entry.trim()))
    .filter(entry => entry.length > 0)
}

/** Frontmatter values as this reader understands them. */
export type FieldValue = string | string[]

/** Parse frontmatter lines into an ordered field map. */
export function parseFields(raw: readonly string[] | undefined): Map<string, FieldValue> {
  const fields = new Map<string, FieldValue>()
  if (raw === undefined) return fields
  for (let index = 0; index < raw.length; index += 1) {
    const line = raw[index] as string
    const entry = KEY_LINE.exec(line)
    if (entry === null) continue
    const key = entry[1] as string
    const value = (entry[2] as string).trim()
    if (value.length > 0) {
      fields.set(key, value.startsWith('[') ? inlineList(value) : unquote(value))
      continue
    }
    const items: string[] = []
    let cursor = index + 1
    while (cursor < raw.length) {
      const item = SEQUENCE_ITEM.exec(raw[cursor] as string)
      if (item === null) break
      items.push(unquote(item[1] as string))
      cursor += 1
    }
    if (items.length > 0 || value.length === 0) {
      fields.set(key, items)
      index = cursor - 1
    }
  }
  return fields
}

/** Read one field as a single string. */
export function fieldString(fields: Map<string, FieldValue>, key: string): string | undefined {
  const value = fields.get(key)
  if (value === undefined) return undefined
  if (typeof value === 'string') return value.length > 0 ? value : undefined
  return value.length > 0 ? (value[0] as string) : undefined
}

/** Read one field as a string list, accepting a single scalar. */
export function fieldList(fields: Map<string, FieldValue>, key: string): string[] {
  const value = fields.get(key)
  if (value === undefined) return []
  return typeof value === 'string' ? [value] : [...value]
}

/** Render a scalar, quoting only when the value would otherwise be misread. */
function renderScalar(value: string): string {
  return /^[\s:[\]{}#'"&*!|>%@`,]|[:#]\s|[\s]$/.test(value) ? JSON.stringify(value) : value
}

/** Render a list inline, which keeps a topic header to one line per field. */
function renderList(values: readonly string[]): string {
  return `[${values.map(entry => renderScalar(entry)).join(', ')}]`
}

/**
 * Serialize a frontmatter block.
 * @param fields - ordered entries to write; a `string[]` value becomes an inline sequence.
 * @returns the block including both delimiter lines and a trailing newline.
 */
export function renderFields(fields: ReadonlyArray<readonly [string, string | readonly string[]]>): string {
  const lines = ['---']
  for (const [key, value] of fields) {
    if (value === undefined) continue
    lines.push(`${key}: ${typeof value === 'string' ? renderScalar(value) : renderList(value)}`)
  }
  lines.push('---')
  return `${lines.join('\n')}\n`
}
