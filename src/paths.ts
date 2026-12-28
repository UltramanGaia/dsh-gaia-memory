/**
 * Where memory lives and which project a session belongs to.
 *
 * Project identity is the one rule that has to have a single answer: a session
 * opened at `/repo`, one opened at `/repo/packages/api`, and one opened inside
 * a git worktree of `/repo` are all the same project, so their knowledge lands
 * in one directory instead of three near-duplicates. The rule is therefore
 * "nearest `.git` upward, with worktree and submodule layout normalized".
 *
 * @module dsh-gaia-memory/paths
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/** Global knowledge directory name under the root. */
export const GLOBAL_DIR = 'global'

/** Project knowledge parent directory name under the root. */
export const PROJECTS_DIR = 'projects'

/** The name of the generated index file inside every scope directory. */
export const INDEX_FILE = 'index.md'

/**
 * Resolve the memory-library root.
 * @param configured - `config.root`, when the profile sets one.
 * @returns an absolute root path.
 * @throws TypeError when a configured root is relative.
 */
export function resolveRoot(configured: string | undefined): string {
  if (configured !== undefined && configured.length > 0) {
    if (!isAbsolute(configured)) {
      throw new TypeError(`gaia-memory: root must be an absolute path, got ${JSON.stringify(configured)}`)
    }
    return resolve(configured)
  }
  const home = process.env['DSH_HOME']
  const base = home !== undefined && home.length > 0 ? home : join(homedir(), '.dsh')
  return join(base, 'gaia')
}

/** Normalize one path for hashing and comparison. */
function canonical(path: string): string {
  return resolve(path)
}

/**
 * Find the project root for a working directory.
 *
 * Resolution order: nearest ancestor holding `.git`; a worktree or submodule
 * `.git` file is followed to the repository that owns it, so every worktree of
 * one repository shares one project. Without any `.git`, the directory itself
 * is the project.
 * @param directory - a session's working directory.
 * @returns the absolute project root and how it was found.
 */
export function findProjectRoot(directory: string): { root: string; detected: 'git' | 'worktree' | 'directory' } {
  let current = canonical(directory)
  for (;;) {
    const marker = join(current, '.git')
    try {
      const stat = statSync(marker)
      if (stat.isDirectory()) return { root: current, detected: 'git' }
      const declared = /^gitdir:\s*(.+)$/m.exec(readFileSync(marker, 'utf8'))
      if (declared !== null) {
        const gitdir = resolve(current, declared[1]!.trim())
        // `/repo/.git/worktrees/<name>` and `/repo/.git/modules/<name>` both sit
        // two levels below the owning repository's root.
        const parent = dirname(gitdir)
        const grandparent = dirname(parent)
        if (basename(grandparent) === '.git') {
          return { root: dirname(grandparent), detected: 'worktree' }
        }
      }
      return { root: current, detected: 'git' }
    } catch {
      // No marker here; keep walking up.
    }
    const parent = dirname(current)
    if (parent === current) return { root: canonical(directory), detected: 'directory' }
    current = parent
  }
}

/**
 * Derive the directory name a project's knowledge lives under.
 *
 * Readable prefix plus a short content hash of the absolute root: renaming a
 * checkout keeps the hash and therefore the directory, while two projects with
 * the same basename stay apart.
 * @param root - absolute project root.
 * @returns a directory name safe on every filesystem.
 */
export function projectSlug(root: string): string {
  const label = basename(canonical(root))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  const digest = createHash('sha1').update(canonical(root)).digest('hex').slice(0, 8)
  return `${label.length > 0 ? label : 'project'}-${digest}`
}

/** Absolute directories the plugin reads and writes. */
export interface LibraryPaths {
  /** Memory-library root. */
  root: string
  /** `global/` — cross-project knowledge. */
  global: string
  /** `projects/` — parent of every project scope. */
  projects: string
  /** `state/` — cursors, nightly bookkeeping, locks. */
  state: string
  /** `log/` — distillation and usage journals. */
  log: string
  /** `prompts/` — user-editable distillation prompts. */
  prompts: string
  /** `prompts/rules.md` — optional text injected with every index. */
  rules: string
  /** `config.json` — on-disk parameter overlay. */
  configFile: string
}

/**
 * Compute every directory the plugin touches under one root.
 * @param root - absolute memory-library root.
 * @returns the directory set; nothing is created here.
 */
export function libraryPaths(root: string): LibraryPaths {
  const state = join(root, 'state')
  const prompts = join(root, 'prompts')
  return {
    root,
    global: join(root, GLOBAL_DIR),
    projects: join(root, PROJECTS_DIR),
    state,
    log: join(root, 'log'),
    prompts,
    rules: join(prompts, 'rules.md'),
    configFile: join(root, 'config.json'),
  }
}

/**
 * Absolute directory holding one project's knowledge.
 * @param paths - resolved library paths.
 * @param slug - result of {@link projectSlug}.
 * @returns the project scope directory.
 */
export function projectDirectory(paths: LibraryPaths, slug: string): string {
  return join(paths.projects, slug)
}

/**
 * List the project scope directories that exist.
 * @param paths - resolved library paths.
 * @returns absolute directories, sorted by name.
 */
export function listProjectScopes(paths: LibraryPaths): string[] {
  try {
    return readdirSync(paths.projects, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => join(paths.projects, entry.name))
      .sort()
  } catch {
    return []
  }
}

/**
 * Read `<root>/config.json` when present.
 * @param file - absolute path of the overlay.
 * @returns the parsed object, or undefined when the file is absent or unusable.
 */
export function readConfigOverlay(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}
