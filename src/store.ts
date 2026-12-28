/**
 * Reading and writing the topic files of one scope.
 *
 * Every write goes through a temporary file and a rename, so a crash mid-write
 * leaves the previous version intact rather than a half-written topic. Every
 * read tolerates anything: a file another tool mangled is skipped, not fatal.
 *
 * @module dsh-gaia-memory/store
 */

import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { INDEX_FILE } from './paths.ts'
import type { ScanConfig } from './config.ts'
import { mergeFacts, parseTopic, serializeTopic } from './topic.ts'
import type { FactInput, MergeResult, TopicDoc } from './topic.ts'

/** How a scope's files are walked. */
export type WalkBounds = Required<ScanConfig>

/** One topic file with its relative path and parsed content. */
export interface ScannedTopic {
  /** Path relative to the scope directory, `/`-separated, ending in `.md`. */
  rel: string
  /** Parsed document. */
  doc: TopicDoc
}

/** Create a directory tree, ignoring the already-exists case. */
export async function ensureDir(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true })
}

/**
 * Turn a model-suggested subject into a safe relative path.
 * @param suggested - e.g. `deploy/rollback`, `部署与回滚`, or a path with `.md`.
 * @param fallback - subject to use when nothing usable remains.
 * @returns a relative `.md` path with at most two segments.
 */
export function normalizeTopicPath(suggested: string, fallback: string): string {
  const clean = (segment: string): string => segment
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64)

  const segments = suggested
    .replace(/\\/g, '/')
    .replace(/\.md$/i, '')
    .split('/')
    .map(part => clean(part.trim()))
    .filter(part => part.length > 0)
  // Deeper trees make the index unreadable; the deepest two segments carry the meaning.
  const kept = segments.slice(-2)
  if (kept.length > 0) return `${kept.join('/')}.md`
  const spare = clean(fallback)
  return `${spare.length > 0 ? spare : 'notes'}.md`
}

/**
 * Walk one scope directory for topic files.
 * @param scopeDir - absolute scope directory.
 * @param bounds - depth, count, and exclusion bounds.
 * @returns relative paths, sorted, at most `bounds.maxFiles`.
 */
export async function listTopicFiles(scopeDir: string, bounds: WalkBounds): Promise<string[]> {
  const found: string[] = []
  const walk = async (absolute: string, prefix: string, depth: number): Promise<void> => {
    let entries
    try {
      entries = await readdir(absolute, { withFileTypes: true })
    } catch {
      if (depth === 0) throw new Error(`gaia-memory: scope directory ${JSON.stringify(scopeDir)} is not readable`)
      return
    }
    const nested: string[] = []
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isFile()) {
        if (!entry.name.endsWith('.md') || rel === INDEX_FILE) continue
        found.push(rel)
        continue
      }
      if (!entry.isDirectory()) continue
      if (depth + 1 >= bounds.maxDepth) continue
      if (bounds.ignore.includes(entry.name)) continue
      nested.push(entry.name)
    }
    for (const name of nested) await walk(join(absolute, name), prefix === '' ? name : `${prefix}/${name}`, depth + 1)
  }
  await walk(scopeDir, '', 0)
  found.sort()
  return found.slice(0, bounds.maxFiles)
}

/**
 * Read and parse one topic file.
 * @param scopeDir - absolute scope directory.
 * @param rel - path relative to it.
 * @returns the parsed document, or undefined when the file is unreadable.
 */
export async function readTopic(scopeDir: string, rel: string): Promise<TopicDoc | undefined> {
  try {
    const text = await readFile(join(scopeDir, rel), 'utf8')
    return parseTopic(text, basename(rel).replace(/\.md$/, ''))
  } catch {
    return undefined
  }
}

/**
 * Read every topic file in a scope.
 * @param scopeDir - absolute scope directory.
 * @param bounds - walk bounds.
 * @returns the parsed topics in path order; unreadable files are omitted.
 */
export async function scanScope(scopeDir: string, bounds: WalkBounds): Promise<ScannedTopic[]> {
  const files = await listTopicFiles(scopeDir, bounds)
  const scanned = await Promise.all(files.map(async (rel) => {
    const doc = await readTopic(scopeDir, rel)
    return doc === undefined ? undefined : { rel, doc }
  }))
  return scanned.filter((entry): entry is ScannedTopic => entry !== undefined)
}

/**
 * Write one topic file atomically.
 * @param scopeDir - absolute scope directory.
 * @param rel - path relative to it.
 * @param doc - document to serialize.
 * @param scope - which library the file belongs to.
 */
export async function writeTopic(scopeDir: string, rel: string, doc: TopicDoc, scope: 'project' | 'global'): Promise<void> {
  const absolute = join(scopeDir, rel)
  await ensureDir(dirname(absolute))
  const temporary = `${absolute}.tmp-${process.pid}`
  await writeFile(temporary, serializeTopic(doc, scope), 'utf8')
  await rename(temporary, absolute)
}

/**
 * Move one topic file into an archive directory, preserving its relative path.
 * @param scopeDir - absolute scope directory.
 * @param rel - path relative to it.
 * @param archiveDir - absolute archive directory.
 */
export async function archiveTopic(scopeDir: string, rel: string, archiveDir: string): Promise<void> {
  const target = join(archiveDir, rel)
  await ensureDir(dirname(target))
  try {
    await rename(join(scopeDir, rel), target)
  } catch {
    // A file that vanished needs no archival.
  }
}

/**
 * Delete one topic file.
 * @param scopeDir - absolute scope directory.
 * @param rel - path relative to it.
 */
export async function removeTopic(scopeDir: string, rel: string): Promise<void> {
  try {
    await unlink(join(scopeDir, rel))
  } catch {
    // A file that is already gone needs no removal.
  }
}

/** Result of appending to a topic file. */
export interface AppendOutcome extends MergeResult {
  /** Path the facts landed in. */
  rel: string
  /** Whether the file was created by this call. */
  created: boolean
}

/**
 * Append facts to a topic, creating it when it does not exist.
 * @param scopeDir - absolute scope directory.
 * @param rel - normalized relative path.
 * @param subject - title and tags used when the file has to be created.
 * @param inputs - proposals from one distillation run.
 * @param now - ISO timestamp written to `updated` and used for provenance dates.
 * @param scope - which library the file belongs to.
 * @returns what was written.
 */
export async function appendToTopic(
  scopeDir: string,
  rel: string,
  subject: { title: string; tags: readonly string[] },
  inputs: readonly FactInput[],
  now: string,
  scope: 'project' | 'global',
): Promise<AppendOutcome> {
  const existing = await readTopic(scopeDir, rel)
  const created = existing === undefined
  const doc: TopicDoc = existing ?? {
    title: subject.title.length > 0 ? subject.title : basename(rel).replace(/\.md$/, ''),
    tags: [...subject.tags],
    created: now,
    updated: now,
    preamble: '',
    facts: [],
  }
  if (!created && doc.title.length === 0) doc.title = subject.title
  const merged = mergeFacts(doc, inputs)
  if (merged.added.length === 0) return { ...merged, rel, created }
  doc.updated = now
  for (const tag of subject.tags) if (!doc.tags.includes(tag)) doc.tags.push(tag)
  await writeTopic(scopeDir, rel, doc, scope)
  return { ...merged, rel, created }
}
