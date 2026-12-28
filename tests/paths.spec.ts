import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findProjectRoot, projectSlug, resolveRoot } from '../src/paths.ts'

/** Create a throwaway directory tree. */
function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'gaia-paths-'))
}

describe('resolveRoot', () => {
  it('rejects a relative root instead of guessing one', () => {
    expect(() => resolveRoot('memory')).toThrow(/absolute/)
  })

  it('honours DSH_HOME', () => {
    const previous = process.env['DSH_HOME']
    process.env['DSH_HOME'] = '/tmp/gaia-home'
    try {
      expect(resolveRoot(undefined)).toBe('/tmp/gaia-home/gaia')
    } finally {
      if (previous === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = previous
    }
  })
})

describe('findProjectRoot', () => {
  it('walks up to the nearest .git directory', () => {
    const base = scratch()
    mkdirSync(join(base, 'repo', '.git'), { recursive: true })
    mkdirSync(join(base, 'repo', 'packages', 'api'), { recursive: true })
    expect(findProjectRoot(join(base, 'repo', 'packages', 'api'))).toEqual({ root: join(base, 'repo'), detected: 'git' })
  })

  it('folds a git worktree into the repository that owns it', () => {
    const base = scratch()
    const repo = join(base, 'repo')
    mkdirSync(join(repo, '.git', 'worktrees', 'feature'), { recursive: true })
    const worktree = join(base, 'feature')
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'feature')}\n`)
    expect(findProjectRoot(worktree)).toEqual({ root: repo, detected: 'worktree' })
  })

  it('falls back to the directory itself without version control', () => {
    const base = scratch()
    const loose = join(base, 'loose')
    mkdirSync(loose, { recursive: true })
    // `/tmp` has no `.git`, so the walk must terminate at the filesystem root.
    expect(findProjectRoot(loose)).toEqual({ root: loose, detected: 'directory' })
  })
})

describe('projectSlug', () => {
  it('is stable for one path and distinct for two same-named projects', () => {
    const first = projectSlug('/home/a/demo')
    const again = projectSlug('/home/a/demo')
    const second = projectSlug('/home/b/demo')
    expect(first).toBe(again)
    expect(first).not.toBe(second)
    expect(first).toMatch(/^demo-[0-9a-f]{8}$/)
  })

  it('keeps a usable label for a non-ASCII directory', () => {
    expect(projectSlug('/home/a/记忆插件')).toMatch(/^project-[0-9a-f]{8}$/)
  })
})
