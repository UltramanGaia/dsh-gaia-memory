# AGENTS.md — dsh-gaia-memory

本文件对任何在本仓库工作的 agent 生效，先于个人习惯。任何取舍先回到下面的「第一性原理」；
设计取舍、被否决的方案与实测数据记在 `DESIGN.md`。

## 这是什么

DSH 的长期记忆插件：**markdown 目录**是存储，`global/` 是跨项目知识，`projects/<slug>/` 是项目知识。
会话停止时后台提炼、只追加；夜间做压缩、退役、晋升、补提炼与标签维护。
不引入数据库、embedding、独立服务进程、Web 面板。人类拥有记忆库，`git diff` 可审。

## 第一性原理

1. **文件是唯一事实来源。**
   索引、游标、缓存、`nightly.json` 都是派生物，必须能从 markdown 文件与日志重建。
   判断一个 bug 先看文件写了什么，而不是看内存里的缓存。

2. **作用域是边界，不是提示词。**
   项目之间由路径隔离；全局知识只能经由夜间晋升写入。会话提炼在**类型层面**拿不到 `global/` 的路径——
   这条不靠模型自觉，靠代码保证。一个项目的知识不允许出现在另一个项目的注入里。

3. **白天只追加，夜间才改写。**
   会话提炼不修改、不删除已有事实。压缩、退役、晋升、淘汰只发生在夜间。
   退役先是「划掉 + 写明被谁推翻」，过了保留期才物理删除；不让任何知识无声消失。

4. **绝不静默丢失，也绝不静默失败。**
   锚点必须被覆盖；没看见的事件区间必须登记为缺口；失败、截断、跳过都必须写日志。
   「没到点」「今天已跑」「被禁用」「跑了但失败」必须能从日志区分。

5. **模型输出是不可信输入。**
   校验锚点是否存在、引用的事件序号是否真的出现、引文是否逐字、标签是否来自已有词汇。
   未知锚点拒绝整次动作（不做部分执行）；格式错误先把坏回答喂回去修；provider 错误不重试；
   截断单独识别（尾部的 JSON 没了，喂回去也修不了）。原则：宁可少写，不可乱写。

6. **可观测性先于自动化。**
   任何调度、跳过、失败路径都要有可查询的痕迹：
   `log/distill.jsonl`（事实与失败）、`log/usage.jsonl`（什么被送到模型眼前）、
   `log/debug.jsonl`（生命周期与调度检查）、`state/nightly.json`（上次夜间摘要）。
   没有日志的「自动」等于赌博。

7. **派生状态必须可重建，欠账必须显式。**
   游标是权威；缺口是欠账（`state/gaps.json`），补提炼成功一块就推进游标并收缩缺口。
   已被游标覆盖的缺口不再花模型调用。可选服务在**调用时**解析（`ctx.get(...)`），不在插件加载时捕获——
   加载顺序不保证，捕获到 `undefined` 会让功能整个进程生命周期静默失效。

8. **时间必须显式。**
   `nightly.at` 按 `nightly.timeZone` 解释；「今天是否跑过」按该时区的当地日期判断，
   不能用宿主日期。读数、测量、验证结论绑定产生它的版本/时间。

9. **硬约束用代码保证，提示词只降低触发概率。**
   「不写 global」「不丢锚点」「不发明标签」「引文必须逐字」都有解析器或校验器兜底。
   改提示词时必须同时问：如果模型不听话，代码能不能拦住？

10. **少而可读，用测量说话。**
    不复制参考实现（`dsh-markdown-memory`、`dsh-auto-memory`）；不加没有数据要求的结构。
    每个阈值、批次、重试次数都要有真实数据校准，并在 `DESIGN.md` 记下测量与失败实验。
    负结果和失败的修复同样要记录。

## 落到代码的硬规则

- 写路径：所有写入经过 `KeyedQueue` 按 scope 串行，临时文件 + rename 原子落盘。
- 会话提炼只 `append`；改写/删除只在夜间（`reconcile` / `compress` / `prune`）。
- 每个事实有稳定锚点 `^f-xxxxxx`；压缩必须覆盖全部在册锚点，缺一个就拒绝整次压缩。
- 退役必须记录原因与取代者；`global/` 只在晋升时写；会话提炼不得持有 global 路径。
- `quote` 必须逐字来自被引事件，否则替换为真实原文截断或丢弃；`quotesReplaced` 进日志。
- 模型 JSON：`collectJson` 三级兜底（首次 / 喂回原文修格式 / 抽象提醒）；截断时放宽 `maxTokens` 并要少量条目；
  provider 失败（抛异常或 `finish.reason.kind = error/aborted`）不重试。
- `parseCompressAnswer` 校验全覆盖；`parseReconcileAnswer` 校验锚点存在；`parseTagsAnswer` 只允许已有标签。
- 调度器每次检查写一行 `nightly-check`（时区、配置时刻、当地日期、上次运行日、是否到期、目标时刻）。
- 系统提示词里的记忆索引**按 session 冻结**（会话开始时快照，整个会话周期不变）；注入文本不含时间戳/时钟。
  记忆写入只影响下一个会话；不要为了「实时」去刷新正在运行的会话的 section——DSH 会把每次变化追加成整段 system message。
- 夜间失败仍更新 `lastRunDay`（避免同一天反复重跑），但 `summary.failures` 与日志必须保留失败原因。
- 提示词：`<root>/prompts/{session-distill,nightly-compress,nightly-promote,nightly-tags,rules}.md` 优先于内置；
  首次落盘，**已有文件永不覆盖**；用户可只改文件、不重装。
- 配置：`<root>/config.json` 覆盖 profile row；默认值集中在 `src/config.ts` 的 `DEFAULTS`；
  非法值在加载时报出字段名。
- 不引入数据库 / embedding / 外部服务；不修改 profile 的 `package.json` / `cordis.patch.yml`
  （用 `plugin_manager` 安装/重载）；不提交 `lib/`、`node_modules/`、真实会话与密钥。

## 工作流程

1. 先读 `DESIGN.md`（设计取舍）、`README.md`（用户可见行为），再改代码。
2. 改行为先加/改测试：`pnpm typecheck`、`pnpm test`（后者会先构建 `lib/` 再跑单测）。
3. 改动后装进 web profile 并用真实会话验证，不只相信单测：
   `plugin_manager` → `install_bundle /home/icsl/git/dsh-gaia-memory` 或 `set_plugin include:gaia-memory enabled:true`。
   **只改 `<root>/config.json` 时 `set_plugin` 可能不重新装配**；必要时 `enabled:false` 再 `enabled:true`。
4. 验证要看可复核的证据：`~/.dsh/gaia/log/distill.jsonl`、`state/nightly.json`、实际主题文件，
   而不是只看进程在跑。恢复测试前改过的配置/调试开关。
5. 提交：`feat:` / `fix:` 前缀 + 中文正文；写清「为什么」和实测证据；一件事一个提交。
6. 发现设计被实践推翻时，更新 `DESIGN.md` 与用户文档（`README.md` / `docs/DETAIL.md`），
   不把未实现的写成已实现。

## 当前已知缺口（更新于 2026-12-31）

- 夜间核查/压缩偶尔因模型输出撞 `maxTokens` 失败；失败留痕，下一夜重试；可改 `nightly.model` 缓解。
- 补提炼默认每夜 2 个会话，已有未付缺口；大缺口无「每晚最多几块」上限（用户明确要求先不加）。
- 标签会在两次夜间清理之间重新增长；超过 `nightly.maxTags` 才在夜间重选。
- 曾经的一次压缩把 `SSRF-安全.md` 从 45 条压成 4 条、丢了 23 个锚点（当时没有锚点守卫）；
  文件无法自动恢复，细节只在会话日志里。已加锚点覆盖守卫。
- 无向量检索、无 Web UI、不做密钥正则拦截（`denyContains` 默认为空）、不自动回补已关闭会话（只能靠 gaps）。
- `debug: true` 仍开着（`log/debug.jsonl` 持续增长）。

## 常改文件

| 目的 | 位置 |
| --- | --- |
| 装配与调度 | `src/index.ts` |
| 参数与默认值 | `src/config.ts` |
| 主题文件读写/锚点 | `src/topic.ts`、`src/store.ts` |
| 索引与注入 | `src/index-gen.ts`、`src/inject.ts` |
| 会话提炼 | `src/distill/session.ts`、`src/transcript.ts` |
| 夜间各阶段 | `src/distill/nightly.ts`、`reconcile.ts`、`backfill.ts`、`tags.ts` |
| 模型输出校验/修复 | `src/distill/protocol.ts`、`llm.ts` |
| 调度时区 | `src/schedule.ts` |
| 提示词 | `src/distill/prompt.ts`，运行时副本在 `<root>/prompts/` |
| 测试 | `tests/*.spec.ts` |
