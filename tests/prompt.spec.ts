import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadPrompt, seedPrompts, BUILTIN_SESSION_DISTILL, fillTemplate } from '../src/distill/prompt.ts'
import { libraryPaths } from '../src/paths.ts'

/** A scratch library with the directories the plugin expects. */
function library(): ReturnType<typeof libraryPaths> {
  const root = mkdtempSync(join(tmpdir(), 'gaia-prompt-'))
  const paths = libraryPaths(root)
  for (const directory of [paths.global, paths.projects, paths.state, paths.log, paths.prompts]) {
    mkdirSync(directory, { recursive: true })
  }
  return paths
}

describe('seedPrompts', () => {
  it('writes every built-in on first use', async () => {
    const paths = library()
    const created = await seedPrompts(paths)
    expect(created.sort()).toEqual(['nightly-compress.md', 'nightly-promote.md', 'nightly-tags.md', 'session-distill.md'])
    expect(readFileSync(join(paths.prompts, 'session-distill.md'), 'utf8')).toBe(BUILTIN_SESSION_DISTILL)
  })

  it('never overwrites a prompt the user has edited', async () => {
    const paths = library()
    await seedPrompts(paths)
    writeFileSync(join(paths.prompts, 'session-distill.md'), '我自己的提炼规则\n', 'utf8')
    const created = await seedPrompts(paths)
    expect(created).toEqual([])
    expect(readFileSync(join(paths.prompts, 'session-distill.md'), 'utf8')).toBe('我自己的提炼规则\n')
  })

  it('leaves the user rules file alone, because it has no built-in', async () => {
    const paths = library()
    await seedPrompts(paths)
    expect(readdirSync(paths.prompts)).not.toContain('rules.md')
  })
})

describe('loadPrompt', () => {
  it('prefers the file over the fallback', async () => {
    const paths = library()
    writeFileSync(join(paths.prompts, 'session-distill.md'), '自定义\n', 'utf8')
    expect(await loadPrompt(paths, 'session-distill.md', '内置')).toEqual({ text: '自定义\n', source: 'file' })
  })

  it('falls back when the file is missing or blank', async () => {
    const paths = library()
    expect((await loadPrompt(paths, 'session-distill.md', '内置')).source).toBe('builtin')
    writeFileSync(join(paths.prompts, 'session-distill.md'), '   \n', 'utf8')
    expect((await loadPrompt(paths, 'session-distill.md', '内置')).source).toBe('builtin')
  })
})

describe('fillTemplate', () => {
  it('substitutes placeholders and leaves unknown ones', () => {
    expect(fillTemplate('a {{x}} b {{y}}', { x: '1' })).toBe('a 1 b {{y}}')
  })
})
