# dsh-gaia-memory · 设计文档

> 以 markdown 目录为存储的人机共有长期记忆插件：全局知识 + 项目知识两层，会话停止时后台提炼，每晚深度压缩与晋升。

状态：已实现（M1–M3），持续维护中
目标 DSH：0.4.1-alpha.1（`engines.dsh: "0.4.x"`，接受全部 0.4.x，含预发布）

---

## 1. 目标与非目标

### 目标

1. **记忆就是文件。** 每一条知识落在 markdown 里，`git diff` 可审、编辑器可改、插件卸载后仍然可用。
2. **两层作用域。** 通用知识跨项目共享；项目知识只对产生它的项目可见，天然隔离。
3. **零人工维护的写入。** 会话停下来了就提炼一次，不需要你说"记住这个"。
4. **每晚自我收敛。** 白天只追加，夜里才允许压缩、合并、晋升、淘汰。
5. **私人定制不靠改核心。** 提炼用的提示词是可编辑的外部文件；核心代码里没有你的偏好。

### 非目标（明确不做）

- 不做向量检索、不引入 embedding、不跑外部进程（Python sidecar 之类）。
- 不做团队协作、不做自升级框架、不做皮肤系统。
- 不做会话内"续命"（上下文压缩/交接账本）—— 那是另一个问题。
- 第一版不做 Web 面板。
- 不做密钥的硬性正则拦截（已确认：接受风险，仅留可选开关）。

---

## 2. 存储布局

集中式，根目录默认 `<DSH_HOME>/gaia`（通常 `~/.dsh/gaia`），可通过配置改到任意绝对路径。

```
<root>/
├── config.json                  # 可选：覆盖部分运行参数（便于你手改而不用重装插件）
├── prompts/                     # ★ 定制点：提炼提示词，纯 markdown，改了立即生效
│   ├── session-distill.md       # 会话级提炼
│   ├── nightly-compress.md      # 夜间压缩单个主题文件
│   ├── nightly-promote.md       # 跨项目晋升判定
│   └── rules.md                 # 可选：常驻注入的用户自定义规则
├── global/                      # 通用知识
│   ├── index.md                 # 自动生成，勿手改
│   └── <area>/<topic>.md
├── projects/
│   └── <slug>/                  # 一个项目一个目录
│       ├── .project.json        # 项目元信息（根路径、识别方式、首次/最近出现）
│       ├── index.md             # 自动生成
│       └── <area>/<topic>.md
├── state/
│   ├── cursors.json             # 每个会话已提炼到哪个 seq
│   ├── nightly.json             # 上次夜间运行时间与结果摘要
│   └── locks/<scope>.lock       # 写锁（跨进程保护）
└── log/
    ├── distill.jsonl            # 每次提炼/压缩的运行记录
    └── usage.jsonl              # 记忆文件被注入/读取的追踪
```

约定：

- `index.md`、`.project.json`、`state/`、`log/` 由插件拥有，人工手改会被下一次生成覆盖。
- 其余 markdown 文件是**共有**产物：插件写，你也可以写、可以删、可以改。插件每次以磁盘为准。
- 目录层级由提炼器决定，但最多 2 层（`area/topic.md`）—— 再深索引就没法读了。

---

## 3. 记忆文件格式

一个 topic 文件承载同一主题下的事实集合。选 topic 文件而非"一事实一文件"的理由：夜间压缩要**重写**一段知识，topic 文件天然支持"把 10 条压成 3 条"；一事实一文件只能删文件，粒度就丢了。

```markdown
---
title: 部署与回滚
scope: project
tags: [deploy, rollback]
created: 2026-12-28T12:30:00+08:00
updated: 2026-12-28T20:11:00+08:00
facts: 3
---

## 事实

- 迁移步骤必须先于备份，顺序颠倒会导致无法回滚。 ^f-a1b2c3
  - 出处 `ses_abc` #42 · stated · 2026-12-28
- 生产回滚窗口只有 30 分钟。 ^f-b4d5e6
  - 出处 `ses_def` #17 · inferred · 2026-12-28
- ~~旧版用 blue-green 切换，已废弃。~~ ^f-c7d8e9
  - 被 `ses_xyz` #88 推翻 · 2026-12-30
```

字段语义：

| 字段 | 说明 |
|---|---|
| `title` | 主题名，索引用它做一行摘要的开头 |
| `scope` | `project` / `global`，写入时由插件填，模型不能选 |
| `tags` | 用于晋升相似度判定与索引分组 |
| `facts` | 事实条数（未划掉的），供夜间判断是否需要压缩 |
| `^f-xxxxxx` | **事实锚点**，稳定标识。压缩重写时必须保留被保留事实的锚点，这是去重和"被推翻"标记能工作的前提 |
| `^f-…` 下级的缩进行 | 出处：`session id` + `seq` + 置信度 + 日期。压缩时不可丢 |

`scope` 由路径决定而非字段：`global/` 下的文件一律是 global，忽略字段值。字段只是给人看的冗余。

---

## 4. 项目识别

一道必须有唯一答案的规则，否则项目库会碎成一堆近似目录。

```
输入：session 的 workingDirectory（ctx.workingDirectory.get(session)）
1. 从该目录向上找最近的 .git：
   - .git 是目录        → 项目根 = 该目录
   - .git 是文件        → 在 worktree 里，读 gitdir 指向的 <repo>/.git/worktrees/<name>，
                          再向上两级得到主仓库 .git 所在目录 → 项目根 = 该目录
2. 找不到 .git → 项目根 = workingDirectory 本身
3. slug = <basename 规范化> + "-" + <sha1(项目根绝对路径) 前 8 位>
   例：dsh-gaia-memory-3f9a2c1b
```

由此得到的性质：

- `/repo` 与 `/repo/packages/api` 下的会话归到同一个项目。
- 同一仓库的多个 git worktree 归到同一个项目（记忆不分裂）。
- 目录移动后会得到新 slug。`.project.json` 里记着旧路径，夜间可在 `resolveByPath` 失效时提示人工归并——第一版只记录、不自动合并。

`.project.json`：

```json
{
  "slug": "dsh-gaia-memory-3f9a2c1b",
  "root": "/home/icsl/git/dsh-gaia-memory",
  "detected": "git",
  "firstSeen": "2026-12-28T12:30:00+08:00",
  "lastSeen": "2026-12-28T20:11:00+08:00"
}
```

---

## 5. 索引生成与注入

### 5.1 索引生成

`index.md` 由扫描目录树生成，不手写（手写索引必然腐化）。

```markdown
# 项目知识索引 — dsh-gaia-memory

根目录：/home/icsl/.dsh/gaia/projects/dsh-gaia-memory-3f9a2c1b
更新：2026-12-28T20:11:00+08:00 · 12 个主题 · 47 条事实

## deploy/
- [部署与回滚](deploy/rollback.md) — 迁移先于备份；回滚窗口 30 分钟 · 3 条 · 12-28
- [迁移流程](deploy/migration.md) — 由 migration-runner 执行，不手跑 · 5 条 · 12-27

## build/
- [构建与产物](build/artifacts.md) — 产物在 dist/，勿提交 · 2 条 · 12-20
```

一行的信息密度刻意控制在：**标题 + 一句话 + 条数 + 更新日**。这是模型判断"要不要读这个文件"所需的全部，多了就是浪费。

### 5.2 注入

一个 system prompt section，名称 `gaia-memory:index`，order 120（落在 100–199 工具指引带）：

```ts
ctx.systemPrompt.section({
  name: 'gaia-memory:index',
  order: config.inject.sectionOrder,
  // text 拿到 AssembleContext，其中带 session → 可以按会话注入对应项目的索引
  text: (context) => renderSection(context.session),
})
```

`renderSection` 的输出：

```text
# Gaia memory

记忆库位置：/home/icsl/.dsh/gaia
当下面某个主题看起来与当前任务相关时，先用文件工具读取该文件，再依据它行动；不要凭索引行猜测内容。

## 通用知识（global/）
<global/index.md 内容，超预算时截断并注明>

## 本项目知识（projects/dsh-gaia-memory-3f9a2c1b/）
<project/index.md 内容>

## 自定义规则
<root>/prompts/rules.md 的内容（存在时）
```

边界：

- **只注入当前项目的索引。** 其他项目的知识不出现，这是隔离的实现方式。
- 拿不到 session（`context.session` 缺失）时只注入 global。
- 总字节上限 `inject.maxBytes`（默认 16384）。超限时先压 project 索引、再压 global 索引，两处都注明被截断。
- **每个会话在进入时冻结一份索引快照，整个会话周期不变。** 会话内新写入的记忆（含其它会话写入与夜间压缩）到下一个会话才可见；拿不到 session 时仍走项目缓存。按项目缓存的索引（自己写入后失效；另有 60 秒 TTL 兜底外部手工编辑）只用于给新会话生成快照，不会写进已运行会话的系统提示词。
- 注入文本**不含 `更新` 时间戳**（磁盘上的 `index.md` 仍保留）。DSH 对变化的 section 采用追加 `system/message` 的方式，每变一次就重发整段；实测长会话曾产生 148 次 Gaia 更新、累计 303 KB，其中 60 次只是时间戳变化。冻结 + 去时间戳后，系统提示词在同一会话内保持稳定（插件重载除外）。

---

## 6. 会话级提炼

### 6.1 触发

| 事件 | 行为 |
|---|---|
| `agent/status` → `idle` | 为该 agent 设置 90 秒 debounce 定时器；再次转为 `running` 则取消 |
| `agent/disposed` | 立即执行一次收尾提炼（此时 session 尚未 detach，日志可读） |

跳过条件（任一成立则不调模型，直接推进游标）：

- 会话轮数 < `distill.minTurns`（默认 2）—— 寒暄式会话没有可提炼内容。
- 自上次游标以来没有新的 user/assistant 消息。
- 输入折算后超过 `distill.maxInputBytes` 且增量部分也超限 —— 只提炼增量窗口。

### 6.2 输入

从 `session.events` 折叠出文本，只取：

- `user/message` 的 text 块（跳过本插件自己注入的消息）
- `assistant/message` 的 text 块
- 工具调用的**名称与成败**（不取完整输出，量大且噪音多）

范围：`(cursor.seq, 最新 seq]` 的增量。游标记录在 `state/cursors.json`。

附带给模型：

- 当前项目索引全文（让它知道已有主题，尽量追加而非新建）
- 项目根路径与最近修改的文件名（帮助判断知识归属）

### 6.3 输出协议

**条数上限是代码强制的，不依赖提示词文件。** 每次提炼都会在填充后的提示词末尾追加一段"本次最多输出 N 条"，N 取 `distill.maxFactsPerRun`。原因是：自定义提示词若忘了写上限，模型会尽量多地输出，一旦撞上 `maxTokens` 被截断，返回的 JSON 不完整，整次提炼作废——2026-12-28 的真实补提炼就是这样失败的（输入 7404 tokens、输出撞满 4096、解析失败）。修正后同一区间输出 2571 tokens、得到 8 条事实。

模型回答被截断（`finish.reason.kind === 'max-tokens'`）时，失败被标记为**可重试**而不是"回答不可用"：前者是尺寸问题，换更小的窗口或更大的上限能解决；后者重跑多少次都一样。


要求模型返回 JSON（不要求它写文件，文件路由由插件做，保证确定性）：

```json
{
  "facts": [
    {
      "claim": "迁移步骤必须先于备份，否则无法回滚。",
      "topic": "deploy/rollback",
      "title": "部署与回滚",
      "tags": ["deploy"],
      "confidence": "stated",
      "source": { "seq": 42, "quote": "先在测试库跑迁移，确认没问题再备份" }
    }
  ],
  "skip": ["寒暄内容，无需记忆"]
}
```

- `topic` 若命中已有文件 → 追加；否则新建。
- `confidence`：`stated`（用户明说）/ `observed`（从工具输出或代码看到）/ `inferred`（模型推断）。
- `source.seq` 必须是增量窗口内真实存在的 seq，非法则丢弃该条并记日志。

### 6.4 写入

- **只追加，不改写、不删除已有事实。** 改写权归夜间。
- 追加前做一次锚点级去重：与新 claim 归一化后（去空白、去标点、小写）完全相同的既有事实直接跳过。
- 每条落盘写入 `source` 与时间；`session id` 一并写入。
- 一次提炼最多写 `distill.maxFactsPerRun`（默认 8）条，超出截断并在日志里记数。

### 6.5 会话级绝不写 global

这是硬规则，代码保证：会话提炼的函数签名里根本没有 global 路径。全局知识的唯一入口是夜间晋升（§7.3）。

---

## 7. 夜间深度提炼

### 7.1 调度

- `ctx.interval` 每 10 分钟检查一次是否已过今日 `nightly.at`（默认 `03:30`）。

**`at` 读在你住的时区里，不是进程的时区里。** 这是踩过的坑：宿主跑在 UTC，用户在东八区，`03:30` 被解释成 UTC 03:30，实际在北京时间 11:30 才跑——用户眼里就是"夜间任务从来不跑"。`nightly.timeZone` 现在是个显式配置（IANA 名），默认取进程时区，并在加载时打到日志里，所以错配是看得见的。

**调度器每次检查都会留一行痕迹**（`debug: true` 时）：生效时区、配置时刻、当地日期、上次运行日、是否到期、以及今天的目标时刻。没有这行日志时，"没跑"有三种无法区分的原因——还没到点、今天已经跑过、功能被关掉。昨晚那个时区 bug 本来一眼就能看出。

一次运行算在哪个"天"，同样按时区当地日期判断：宿主已经是 12-29，而上海还是 12-28 时，去重键必须是上海日期，否则跨过 UTC 零点会多跑一次。
- 用 `state/nightly.json` 的 `lastRunAt` 判重，避免进程重启后重复跑。
- 错过（进程当时不在）则在下次启动后的第一个检查点补跑一次，且补跑标记写入日志。
- 夜间模型独立配置（`nightly.model`），不跟随会话。

### 7.2 压缩（compress）

对每个主题文件，满足以下任一条件才压缩：

- `facts` 条数 > `nightly.compressAbove`（默认 12）
- 距 `updated` 超过 `nightly.staleDays`（默认 14）且每天命中过

压缩动作：把该文件全文交给模型，要求按 `prompts/nightly-compress.md` 重写，约束：

- 合并语义重复的事实
- 保留的每条事实必须保留原 `^f-` 锚点与出处行
- **每一条在册事实的锚点都必须被覆盖**：要么成为某条压缩后事实的 anchor，要么进入它的 `mergedAnchors`。代码强制校验，缺一个就拒绝整次压缩（`compaction dropped N anchor(s): ...`）
- 被后续事实取代的，加删除线 `<del>` 并标注推翻者，保留 `nightly.supersededRetentionDays`（默认 30）天才可物理删除
- 不得新增窗口内不存在的信息（压缩不是再提炼）

锚点覆盖这一条是补上的漏洞。之前的提示词允许"已被取代的可以省略锚点"，2026-12-31 实测就出现了 `SSRF-安全.md` 从 45 条在册直接压成 4 条、23 个锚点凭空消失——压缩变成了遗忘。现在"标记失效"必须显式写 `superseded: true`，而不是不输出。

单次夜间最多压缩 `nightly.maxTopicsPerNight`（默认 20）个文件，按"最久未压缩"排序。

### 7.3 晋升（promote）

1. 收集所有项目的事实，按 `tags` 分桶。
2. 同一 tag 出现在 ≥ `nightly.promoteAfter`（默认 2）个不同项目 → 候选。
3. 把候选事实交给模型，要求判断"这是跨项目通用的经验，还是同一技术栈的巧合"，返回 `{promote: bool, claim, title, tags}`。
4. 通过的写入 `global/<area>/<topic>.md`，并在来源项目的事实上标注 `promoted-to: global/...`（不删除项目侧副本——项目上下文里它有直接用途）。

### 7.4 淘汰（prune）

- 划掉（`~~`）且超过 `supersededRetentionDays` 的事实 → 物理删除。
- 主题文件压缩后 `facts` 为 0 → 删除文件并重建索引。
- `usage.jsonl` 里 `inject.n` 次从未被模型读过、且创建超过 `nightly.pruneAfterDays`（默认 90）的文件 → 移入 `state/archived/` 而非删除（可恢复）。

### 7.5 缺口与补提炼（gap / backfill）

**缺口**是"游标没走到、buffer 也没看见"的事件区间。它只在一种情况下产生：插件比会话启动得晚。三种来源——插件重载、重启 dsh 后恢复旧会话、首次安装时已有会话在跑。

检测分两处：

- **接管时立即判定**。`agent/created` 拿到会话时，事件 `0..seq-1` 已经存在；若游标落后，区间 `[游标+1, seq-1]` 就是缺口。fork 继承的前缀（`inheritedEventCount`）被排除——那属于父会话，补了会重复。
- **提炼时补判**。buffer 记录见过的最小 seq，若 `游标+1 < 最小 seq`，同样登记。

缺口登记进 `state/gaps.json`，重叠或相邻的区间合并为一条，每条带 `attempts`。

**补提炼**在夜间执行，走 `ctx.sessionQuery.readSession()`——这是官方通道，"读一份完整逻辑会话日志而不让它变成 live"，对 persisted 会话同样有效。流程：

1. 取一条缺口，读会话日志，按区间切出事件；
2. 用与会话提炼**完全相同**的折叠函数与提示词，折成文本；
3. 按 `distill.maxInputBytes` 切块，逐块提炼，每块成功后把缺口收缩（可断点续做）；
4. 失败三次的缺口丢弃——毒区间不该每晚都花一次模型调用；
5. 会话 header 没有 cwd 的缺口直接丢弃，因为那个字段永不改变，它永远补不上。

补出来的事实在出处里标注 `补提炼自 <原始日期>`：它们是今天写下的、关于几天前对话的知识，必须自己说出来。这是"时间穿越"唯一诚实的处理方式——append-only 存储里无法保证旧事实与新事实的时序一致。

**游标是权威。** 补提炼每成功一块就同时推进游标（`setCursor` 到该块的 `to`），并且在开始前先比对游标：区间若已被游标覆盖，直接丢弃缺口、不调模型；只被覆盖了头部，就把头部裁掉。

没有这一条会怎样：缺口被消费掉了，游标却没动，于是下次接管时 `recordAdoptionGap` 又发现"游标落后"，把同一区间重新登记一遍——同一段对话被买第二次，措辞不同，文本去重挡不住，记忆里就出现一堆近重复。2026-12-28 实测出现过：一个主题被同一段内容喂到 18 条。

`sessionQuery` 是可选服务（`ctx.get('sessionQuery')`），缺失时补提炼整体降级为只登记不补。

**可选服务必须在调用时解析，不能在插件加载时捕获。** 加载顺序不保证服务已经挂载；一旦捕获到 `undefined`，补提炼会在整个进程生命周期里静默跳过——2026-12-29/30 两晚就是如此，5 条缺口一直 attempts=0。现在每次夜间运行现场 `ctx.get`。

---

### 7.6 一致性核查（reconcile）

记忆库会自己和自己矛盾：周一记下"补提炼没做"，周二功能上线，那条事实还立着。append-only 换来了安全，代价是陈旧。

夜间两步修掉它，都不删除——划掉并写明被谁取代，由常规淘汰在保留期后物理删除：

1. **确定性去重**（无模型）。字符二元组 Jaccard ≥ 0.82 判为同一陈述，保留先出现的，退役后出现的。实测标定：近逐字重复约 0.86，同义改写约 0.32。阈值定在 0.82 是刻意的——低到能吃下改写的阈值，也会把"只是主题相同"的两条事实合并，而错误退役会让知识静默消失。
2. **模型核查**（一次调用/作用域）。把该作用域全部在册事实（锚点 + 文件 + 文本，上限 `maxFactsToReview`）交给模型，要它指出不再成立的，返回 `{anchor, by?, why}`。`by` 指向取代它的锚点，无替代时 `why` 必填。**任何未知锚点都拒绝整个回答**——退役作用于已存知识，照着一份不可信的映射动手比跳过一晚更糟。

提示词里明确写了"宁可漏掉，不要误杀"，并要求它同时退役**过程叙述**（谁决定了什么、本次做到哪了）——这类事实代码只能拦新的，已经写进去的只能靠这一趟清。

两处实测校准，都是先跑坏再修的：

1. **分批**。57 条事实一次性交出去时，模型不回答 JSON 而是开始长篇解释，那次调用彻底作废且没有任何日志。改成每批 40 条、逐批调用并逐批记账后，同一批数据得到了正确的退役结果。
2. **失败必须留痕**。第一次失败时 `collectAnswer` 抛出的路径没有写日志，于是"核查跑了但什么都没发生"看起来和"核查没跑"一模一样。现在每个批次无论是模型报错、解析失败还是被截断，都会写一行 `kind: "reconcile"` 的日志。
3. **让模型自己改格式**，而不是只告诉它"你错了"。现在的 `collectJson` 是三级兜底：

   - **首次**：正常提示词。
   - **格式修复**：把模型的散文回答**原样喂回去**，附上要求的 JSON 形状，要求"只转换格式，保留你原来的结论，不要重新思考"。模型通常已经有结论、只是没按格式说，这一步比抽象的提醒有效得多。
   - **抽象提醒**：回答为空时退回"你上次不是合法 JSON"这类提示。

   还有一条与格式无关、却被同一个循环覆盖的失败：**截断**。实测某批三次尝试共输出 6144 tokens、每次都停在 2048 上限——问题不是格式而是容量。所以截断后的重试会把 `maxTokens` 翻倍（上限 8192），并要求"只输出最重要的少量条目"。

   实测前后对比（同一库、同一夜、6 批）：加格式修复前 4 批里 2 批失败；加格式修复后降到 1 批失败（其中一批 `attempts=2` 被修复救回）；再放开截断上限后 **6 批全部成功**，3 批靠修复完成，退役 8 条。

   压缩、晋升、会话提炼、一致性核查四条流水线共用这个循环，各自只提供自己的 `formatHint`。

### 6.6 出处校验

`quote` 不是证据，除非逐字。提炼完会用渲染窗口里的 `#seq → 原文` 反查：引文能在原文里找到（折叠空白与标点，长度 ≥ 8）才保留；找不到就替换成该行真实原文的截断，并计入日志的 `quotesReplaced`。

这条修的是一个具体缺陷：`记忆库位置 ^f-aa0a86` 的 claim 讲"路径 hash 与 worktree 归一化"，而它的 quote 只有「1. 集中式」三个字——引文真实存在，却支撑不了那句话。校验能保证"引文是真的"，不能保证"引文支持结论"，后者只能靠读的人。

### 6.7 过程性事实过滤

"用户决定 A、B、C 一次做完"这类事实在任务结束的瞬间就过期了。两道处理：

- **提示词**：明确列为不要记的内容，并给出判断标准"这条事实在一年后还有用吗"。
- **代码**：`distill.dropNarration`（默认开）。只有当claim **同时**命中"讲述用户指令"的开头（用户决定/要求/选择…）**和**"指向本次执行"的标记（本次/这一轮/一次做完/接下来…）时才丢弃。两个条件同时成立才动手，所以"用户要求所有回复用中文"能活下来——它是指令，但不属于某一次执行。

### 7.7 标签维护（tags）

标签是跨项目晋升的分桶键，但它的写入方式是并集：每条新事实把自己的标签并进主题，只增不减。实测 `SSRF-安全.md` 在十几轮后挂了 41 个标签，等于同时参加 41 个晋升桶。

超过 `nightly.maxTags`（默认 8）的主题会被一次模型调用重选标签：

- 只能从**已有标签**里选，不能发明新标签（未知标签直接拒绝回答）
- 只看仍然有效的事实；与现状无关的标签去掉
- 不改 `updated`，不写事实；结果写回主题文件
- 每晚最多处理 `nightly.maxTagTopicsPerNight`（默认 10）个主题

标签为空是合法的（这个主题确实没有合适标签）。模型答不出、或答案里出现新标签时，保留原标签并记 failure。

## 8. 配置项

```ts
export interface Config {
  /** 记忆库根目录。默认 <DSH_HOME>/gaia */
  root?: string
  enabled?: boolean

  inject: {
    sectionOrder: number      // 120
    maxBytes: number          // 16384，两段索引合计上限
    includeRules: boolean     // true，注入 prompts/rules.md
    cacheTtlMs: number        // 60000
  }

  distill: {
    onIdle: boolean           // true
    idleDelayMs: number       // 90000
    onDispose: boolean        // true
    minTurns: number          // 2
    maxInputBytes: number     // 120000
    maxFactsPerRun: number    // 8
    model?: { provider: string; model: string }  // 省略 = 跟随会话模型
    maxTokens: number         // 4096
    dropNarration: boolean    // true，丢弃"谁决定了什么"式的过程叙述
  }

  nightly: {
    enabled: boolean          // true
    at: string                // "03:30"，按 timeZone 解释
    timeZone: string          // IANA 名，默认进程时区；宿主为 UTC 时必须显式设置
    model?: { provider: string; model: string }  // 省略 = nightly.model → distill.model → profile 默认模型
    reconcile: boolean        // true，关闭则不做一致性核查
    reconcileAbove: number    // 8，作用域内至少这么多条事实才核查
    maxFactsToReview: number  // 120，一次核查最多看多少条
    maxTags: number           // 8，主题标签超过这个数就重选
    maxTagTopicsPerNight: number // 10，每晚最多重标几个主题
    backfill: boolean         // true，关闭则缺口只登记不补
    maxBackfills: number      // 2，每晚最多补几个会话
    promote: boolean          // true，关闭则完全不写 global/
    compressAbove: number     // 12
    staleDays: number         // 14
    supersededRetentionDays:  // 30
    pruneAfterDays: number    // 90
    promoteAfter: number      // 2
    maxTopicsPerNight: number // 20
    maxSessionsPerNight: number // 10
    catchUp: boolean          // true
  }

  /** 可选：简单子串黑名单，默认空。命中则丢弃该条事实并记日志。 */
  denyContains?: string[]

  /** 是否把生命周期决策写入 log/debug.jsonl（默认 false）。 */
  debug?: boolean

  /** 可选：目录扫描边界 */
  scan: { maxDepth: number; maxFiles: number; ignore: string[] }
}
```

`config.json`（放 `<root>/`）可以覆盖上述任意字段，优先级高于插件 row 的 `config`。这样调整参数不必重装插件，也不必改 profile 的 patch。

---

## 9. 模块划分

```
src/
├── index.ts            # apply()：装配、注册 section、挂事件、起夜间定时器
├── config.ts           # Config schema（schemastery）+ 默认值 + config.json 合并
├── paths.ts            # root 解析、项目识别（git/worktree 归一化）、slug
├── frontmatter.ts      # 窄 YAML 读写（只认本插件用到的字段）
├── topic.ts            # topic 文件的解析/序列化、事实锚点操作
├── store.ts            # 目录扫描、读写、锚点去重、原子写
├── index-gen.ts        # 索引生成
├── inject.ts           # section 渲染、按项目缓存、预算裁剪
├── transcript.ts       # session.events → 提炼输入文本
├── distill/
│   ├── session.ts      # 会话级流水线
│   ├── nightly.ts      # 夜间编排：补提炼 → 压缩 → 晋升 → 淘汰 → 重建索引
│   ├── prompt.ts       # 提示词加载（外部文件优先，内置兜底）
│   └── protocol.ts     # 模型 JSON 输出的解析与校验
├── state.ts            # cursors / nightly / log 追加
└── queue.ts            # 串行写队列 + 跨进程锁
```

依赖方向单向：`index → distill → {store, topic, paths} → 类型`。没有反向引用，任何一层都能单独测试。

---

## 10. 并发、失败与可观测

**并发。** 所有写路径经过 `queue.ts`：按 scope 路径串行；跨进程用 `state/locks/<scope>.lock`（内容 `{pid, at}`，超过 5 分钟视为陈旧可抢占）。夜间与白天撞车时夜间让路——白天优先，因为用户在场。

**失败。** 所有事件处理器外层捕获，绝不把异常抛回 agent 事件链。提炼失败时**不推进游标**，退避重试（同一会话最多连续 3 次，之后等夜间补提炼）。锁冲突跳过本次。

模型调用有两种失败，必须分开：抛异常，和**在 `finish` 块上带 `reason.kind = error` 结束**。后者不抛异常，若只看异常就会被当成"模型答了但没 JSON"，日志里只剩 `answer contained no JSON object` 且 token 为 0——2026-12-30 整晚 14 个核查批次全失败却查不出原因，就是这个盲点。`collectAnswer` 现在会取出 `failure` 的 message / code / status，`collectJson` 将其归为 `provider` 失败，不做格式修复重试。

**可观测。** `log/distill.jsonl` 每行一次运行：

```json
{"at":"2026-12-28T20:11:00+08:00","kind":"session","session":"ses_abc","project":"dsh-gaia-memory-3f9a2c1b","range":[41,88],"facts":3,"skipped":1,"tokens":{"in":2140,"out":310},"ms":4210,"ok":true}
```

这是后台提炼唯一的透明度来源。第一版不做面板，但这份日志要能回答三个问题：昨晚跑了吗、写了什么、花了多少。

**幂等。** 游标推进与文件写入不在同一原子操作里（md 文件没法做事务）。采用"先写文件、后写游标"的顺序：宁可重复追加（被锚点去重挡住），也不丢事实。

---

## 11. 已知风险（已确认接受）

| 风险 | 状态 | 说明 |
|---|---|---|
| 自动写入无人工审核 | 接受 | 缓解：只能追加、带出处、夜间才可改删；`confidence` 区分 stated/observed/inferred |
| 允许概括改写 | 接受 | 缓解：`source.quote` 保留原话片段，可回溯；压缩时禁止引入新信息 |
| 不做密钥硬拦截 | 接受 | 缓解：`denyContains` 空位可随时填；`state/archived/` 保留可恢复；记忆库是纯文本，手工 `grep` 可清理 |
| 记忆膨胀 | 必须有对策 | 压缩 + 淘汰 + 晋升从 M2 就上线，不等攒到 5000 条 |
| 项目目录迁移 | 已知 | 目录移动会产生新 slug；`.project.json` 记录旧路径，人工可归并 |
| 提炼消耗不可见 | 已知 | 记 token 数进日志，但你不会收到通知 |
| 补提炼的事实时序不一致 | 已缓解 | 旧对话的事实写进已有新事实的库，可能并存矛盾；出处标注 `补提炼自 <日期>`，交给夜间压缩合并 |
| 补提炼的上下文溢出 | 已缓解 | 按字节切块、逐块推进、可断点续做；提示词末尾强制附加"最多 N 条"上限，防止回答撑爆 `maxTokens` 被截断 |
| 重复补提炼产生近重复事实 | 已修复（历史残留待压缩） | 游标在补提炼成功时同步推进，已被覆盖的缺口不再调模型；历史残留的近重复事实由夜间压缩合并 |
| 模型偶尔不按 JSON 回答 | 已缓解 | 分批 + 把坏回答喂回让它改格式 + 截断时放开上限 + 每次调用留痕；实测把 4 批 2 失败降到 6 批 0 失败 |
| 中文同义改写去不掉 | 已知 | 确定性去重只吃近逐字重复（实测 0.86 vs 同义 0.32）；改写靠模型核查，模型判断有漏有误，故提示词要求"宁可漏掉" |
| 错误退役不可见地发生 | 已缓解 | 退役是划掉 + 注明被谁取代，文件里看得见；保留期内可手工恢复 |
| 崩溃会话不留记忆 | 部分覆盖 | 会话日志若已 flush，夜间补提炼能恢复；从未 flush 的会话日志本身不存在，无从恢复 |

---

## 12. 里程碑

**M1 — 能读能写（最小闭环）**
配置与路径、项目识别、topic 文件读写、索引生成、按会话注入、会话级提炼（追加）、游标、日志、串行写队列。
验收：一场真实会话结束后，项目目录里出现一条带出处的正确记忆；下一次同项目新会话的 system prompt 里能看到它；另一个项目的会话看不到它。

**M2 — 能收敛（夜间）**
夜间调度、压缩、索引重建、补提炼、淘汰（删除线过期与空文件）。
验收：造一个含 20 条重复事实的主题文件，夜间运行后条数下降且锚点与出处完整保留。

**M3 — 能跨项目（晋升）+ 定制打磨**
晋升流水线、`usage.jsonl`、`prompts/` 外部化与文档、可选面板。

---

## 13. 实现状态

| 里程碑 | 状态 | 证据 |
|---|---|---|
| M1 能读能写 | 已完成并实测 | 真实会话产出 3 个主题 4 条带出处的事实；下一轮系统提示可见；其他项目目录为空 |
| M2 能收敛 | 已完成 | 压缩、删除线过期淘汰、空主题删除、索引重建，共 24 项夜间测试 |
| M3 能跨项目 | 已完成 | 同一 tag 跨 ≥2 个项目才晋升；`promote: false` 可整体关闭 |
| 调度时区 | 已完成 | `nightly.timeZone`；实测宿主 UTC + 用户 UTC+8 会把 03:30 变成 11:30 |
| 缺口检测与补提炼 | 已完成 | 接管时登记、提炼时补判；夜间按区间补，切块可续，失败三次放弃 |
| 一致性核查 | 已完成 | 确定性去重 + 模型核查；退役只划掉、记录被谁取代 |
| 出处校验 | 已完成 | 引文必须能在被引事件里找到，否则替换为真实原文截断 |
| 过程性事实过滤 | 已完成 | 提示词 + 双条件代码过滤 |
| 压缩锚点保护 | 已完成 | 每个在册锚点必须被覆盖，缺一个就拒绝整次压缩 |
| 标签维护 | 已完成 | 超过 `maxTags` 的主题由模型从已有标签重选，每晚限 10 个 |
| 索引注入 | 已完成 | 注入文本无时间戳；按会话冻结索引，实测会话内记忆新增不改系统提示词 |
| prompts 外部化 | 已完成 | `prompts/{session-distill,nightly-compress,nightly-promote,rules}.md` 优先于内置 |
| usage 追踪 | 已完成 | `log/usage.jsonl` 记录被注入的主题集合；夜间据此归档从未出现的主题 |
| 面板 | 未做 | 第一版不含面板；`log/distill.jsonl` 与 `log/usage.jsonl` 是透明度来源 |

测试覆盖 14 个文件 150 项，`pnpm typecheck` 与 `pnpm test` 均通过。

实测中发现并修掉的两个缺陷，记在这里以免重犯：

1. **跳过窗口被无限重试**：`minTurns` 不达标时既不推进游标也不记账，导致每次 idle 都重跑一次判断并重复写日志。修法是记录"上次被跳过的 seq"，窗口没变就不再评估。
2. **缓存键空间冲突**：项目索引缓存与整段渲染缓存共用一个 `Map` 且键相同，导致项目索引被嵌套进自己。修法是拆成 `scopes` 与 `sections` 两个表。

## 14. 与参考实现的关系

| 参考 | 借用的判断 | 明确不借的 |
|---|---|---|
| `dsh-markdown-memory` | 索引注入的位置与预算意识、注入去重必须基于 session log 而非内存变量、`AssembleContext` 拿到 session | 没有写入路径、每项目隔离缺失、触发器是字面匹配 |
| `dsh-auto-memory` | "事件 vs 事实"分离、由时间驱动的收敛、出处可追溯 | 6 万行的巨石结构、团队/升级/皮肤等旁支、Python sidecar、embedding |

本设计的取舍都写在正文里，没有一处是"因为参考实现这么做所以这么做"。
