/**
 * Distillation prompts, loaded from disk when the user has customised them.
 *
 * The prompts are the most likely thing to change, and the least likely thing to
 * need a rebuild. They therefore live as plain markdown under
 * `<root>/prompts/`, and the strings below are only fallbacks: dropping a file
 * with the same name replaces the behaviour without touching code.
 *
 * @module dsh-gaia-memory/distill/prompt
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LibraryPaths } from '../paths.ts'

/** Placeholders a prompt file may use. Unknown placeholders are left alone. */
export interface PromptVariables {
  [name: string]: string
}

/** Substitute `{{name}}` placeholders in one pass, so a value containing braces is safe. */
export function fillTemplate(template: string, variables: PromptVariables): string {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => variables[name] ?? whole)
}

/**
 * Read one prompt file.
 * @param paths - resolved library paths.
 * @param file - file name under `prompts/`.
 * @returns the file's text, or undefined when it does not exist.
 */
export async function readPrompt(paths: LibraryPaths, file: string): Promise<string | undefined> {
  try {
    const text = await readFile(join(paths.prompts, file), 'utf8')
    return text.trim().length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

/**
 * Load a prompt, preferring the user's file over the built-in fallback.
 * @param paths - resolved library paths.
 * @param file - file name under `prompts/`.
 * @param fallback - text used when no file exists.
 * @returns the prompt text and where it came from, for the journal.
 */
export async function loadPrompt(
  paths: LibraryPaths,
  file: string,
  fallback: string,
): Promise<{ text: string; source: 'file' | 'builtin' }> {
  const fromFile = await readPrompt(paths, file)
  return fromFile === undefined ? { text: fallback, source: 'builtin' } : { text: fromFile, source: 'file' }
}

/** Built-in session-distillation prompt. */
export const BUILTIN_SESSION_DISTILL = `你是一个记忆提炼器。你的唯一任务是从下面这段会话增量中，抽取值得长期保留的事实。

## 什么值得记

- 用户明确表达的偏好、约束、习惯（"我们不用 X"、"提交前必须跑 Y"）。
- 项目的结构性事实：目录职责、服务边界、数据流走向。
- 踩过的坑与失败的尝试，尤其是"为什么这条路走不通"。
- 非显然的约定：命名规则、版本策略、部署顺序、环境差异。

## 什么不要记

- 临时性的操作细节、一次性的调试步骤。
- 寒暄、确认、情绪表达。
- **对本次任务本身的叙述**：谁决定了什么、本次先做哪一步、做到哪了、还剩什么。
  这些在任务结束的那一刻就过期了，写进记忆只会误导以后的人。
  判断标准：这条事实在一年后还有用吗？没有就别记。
- 同一件事的重复表述。一条事实只记一次，不要把一个结论拆成几条说。
- 从这个窗口看不出来的推测。宁可少记，不要编。
- 密钥、token、密码、个人隐私。即使出现也不要抄录。

## 输出格式

只输出一个 JSON 对象，不要解释，不要代码围栏：

{
  "facts": [
    {
      "claim": "一句陈述，用陈述句，不带'用户说'之类的前缀",
      "topic": "部署与回滚",
      "title": "部署与回滚",
      "tags": ["deploy"],
      "confidence": "stated",
      "seq": 42,
      "quote": "用户的原话片段"
    }
  ]
}

字段规则：

- claim：尽量贴近原意，允许必要的概括，但不得添加窗口里没有的信息。使用会话本来的语言。
- topic：这条事实归属的主题。如果已有主题列表里有合适的，直接复用它的名字；否则起一个简短的名字。
- confidence：stated=用户明说；observed=从工具输出或代码看到；inferred=你的推断。
- seq：这条事实来自哪一行，必须填会话文本里真实出现的 \`#数字\`，不许编造。
- quote：支撑这条事实的原话片段，**必须逐字复制会话里的原文**，不要改写、不要拼接。
  系统会拿它和会话原文比对，改写过的会被替换掉。可以省略，省略时系统会自己截取。

没有值得记的内容时返回 {"facts": []}。

## 已有主题

{{index}}

## 会话增量

{{conversation}}
`

/** Built-in nightly compaction prompt. */
export const BUILTIN_NIGHTLY_COMPRESS = `你是一个记忆压缩器。下面是一个主题文件里的全部事实，请把它们压缩成更少的条目。

## 规则

- 可以合并讲同一件事的多条事实，可以改写措辞使其更精确、更少冗余。
- 合并时，保留其中一条事实的锚点，其余被吸收的锚点放进 mergedAnchors。
- 只能使用下面出现过的锚点。不要发明新锚点，不要使用没有列出的锚点。
- 不许添加原文没有的信息。压缩是减少，不是扩充。
- **每一条事实的锚点都必须保留**：要么作为某条压缩后事实的 anchor，要么放进它的 mergedAnchors。不得省略、不得遗漏。想标为失效的内容用 superseded: true 标出，不要不输出。
- 事实总数至少保留 1 条。如果这个主题只有一条事实且无法压缩，原样返回。

## 输出格式

只输出一个 JSON 对象，不要解释，不要代码围栏：

{
  "facts": [
    {
      "anchor": "f-a1b2c3",
      "text": "压缩后的陈述，使用原语言",
      "superseded": false,
      "mergedAnchors": ["f-d4e5f6"]
    }
  ]
}

## 主题

标题：{{title}}
标签：{{tags}}
当前事实数：{{count}}

## 事实

{{facts}}
`

/** Built-in promotion prompt: decide whether one tag's facts are shared truth. */
export const BUILTIN_NIGHTLY_PROMOTE = `你在决定某些经验是否该从"单项目知识"晋升为"通用知识"。

下面列出的每条事实来自**不同的项目**，但被打上了同一个标签。请判断：这些是不是跨项目通用的经验？

## 判定标准

- 如果它们表达的是同一条通用规律（同一套工具链的约定、同一类操作的习惯、同一个踩坑模式），就晋升：把它写成一条不依赖具体项目的陈述。
- 如果它们只是同一个技术栈的巧合、或者各自依赖本项目的特殊结构，就不要晋升，返回空列表。
- 宁可不晋升，也不要写一条只能用在某一个项目里的"通用"知识。

## 输出格式

只输出一个 JSON 对象，不要解释，不要代码围栏：

{
  "facts": [
    { "claim": "通用陈述，不要出现'这个项目'之类的限定", "title": "简短主题名", "tags": ["tag"] }
  ]
}

最多返回 2 条。没有值得晋升的就返回 {"facts": []}。

## 标签

{{tag}}

## 各项目中的事实

{{facts}}
`

/** Prompts seeded into `<root>/prompts/` so the built-in rules are editable. */
/** Built-in nightly tag-cleanup prompt. */
export const BUILTIN_NIGHTLY_TAGS = `你是一个记忆标签整理器。下面是一个主题的标题、当前标签，以及它仍然有效的全部事实。
请从当前标签中选出最能概括这些事实的最多 {{max}} 个标签。

## 规则

- 只能从「当前标签」里选，不要发明新的标签。
- 标签要能概括**当前仍然有效**的事实，已经和这些事实无关的请去掉。
- 宁少勿滥：2–5 个通常就够了。实在没有合适的可以返回空数组。
- 不要改动或复述事实，只输出标签。

## 输出格式

只输出一个 JSON 对象，不要解释，不要代码围栏：

{"tags": ["tag-one", "tag-two"]}

## 主题

标题：{{title}}
当前标签（共 {{count}} 个）：{{tags}}

## 事实

{{facts}}
`

const SEEDED_PROMPTS: ReadonlyArray<readonly [string, string]> = [
  ['session-distill.md', BUILTIN_SESSION_DISTILL],
  ['nightly-compress.md', BUILTIN_NIGHTLY_COMPRESS],
  ['nightly-promote.md', BUILTIN_NIGHTLY_PROMOTE],
  ['nightly-tags.md', BUILTIN_NIGHTLY_TAGS],
]

/**
 * Write the built-in prompts into the library the first time it is used.
 *
 * Without this, customising extraction means reading the plugin source to learn
 * what to override. An existing file is never touched, so a tuned prompt
 * survives every reload and upgrade.
 * @param paths - resolved library paths.
 * @returns the file names that were created.
 */
export async function seedPrompts(paths: LibraryPaths): Promise<string[]> {
  const created: string[] = []
  for (const [file, text] of SEEDED_PROMPTS) {
    const target = join(paths.prompts, file)
    try {
      await readFile(target, 'utf8')
      continue
    } catch {
      // Only a missing file is seeded.
    }
    try {
      await writeFile(target, text, 'utf8')
      created.push(file)
    } catch {
      // A read-only library still works from the built-ins.
    }
  }
  return created
}

/** Built-in nightly reconciliation prompt. */
export const BUILTIN_NIGHTLY_RECONCILE = `你在核查一个记忆库内部的一致性。

下面列出的是一个作用域里所有仍然有效的事实，每条带锚点和所在的主题文件。请找出**不再成立**的，并说明为什么。

## 什么该退役

1. **被取代**：后一条事实描述的现状已经推翻了前一条（功能从"没做"变成"已做"，方案从 A 改成 B，阈值从 12 调整成 8）。让旧的退役，\`by\` 指向新的锚点。
2. **被推翻且无替代**：明确是错的、或已被删除的功能，没有对应的新事实。给 \`why\`，不要给 \`by\`。
3. **重复**：两条事实说的是同一件事，只是措辞不同。留一条（信息更全或时间更早的），另一条退役，\`by\` 指向保留的那条。
4. **过程叙述**：记录"谁决定了什么"、"本次先做哪一步"、"做到哪了"的事实。任务结束后没有任何用处，直接退役，给 \`why\`（如"过程叙述，任务结束后无价值"），不要给 \`by\`。

## 怎么判断新旧

每条事实前面有 \`@日期\`，列表按日期从早到晚排列。**日期更晚的是更新的现状**：两条冲突时，让日期早的退役、\`by\` 指向日期晚的那条。

## 什么不该退役

- 两条事实都成立、只是角度不同（一条讲原因，一条讲做法）。
- 看起来相关但适用条件不同（不同环境、不同模块、不同版本）。
- 你不确定的。**宁可漏掉，不要误杀**——退役是可见的（划掉），但错误退役会让知识静默消失。

## 输出格式

只输出一个 JSON 对象，不要解释，不要代码围栏：

{
  "retire": [
    { "anchor": "f-aaaaaa", "by": "f-bbbbbb", "why": "一句话说明为什么旧的失效" }
  ]
}

- anchor 必须来自下面列表，by 也必须是列表里存在的锚点。
- 没有 \`by\` 时必须写 \`why\`。
- 没有需要退役的就返回 {"retire": []}。

## 作用域

{{scope}}（共 {{count}} 条）

## 事实

{{facts}}
`

