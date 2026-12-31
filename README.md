# dsh-gaia-memory

**记忆是它的伤口，也是它的地层。**

Markdown-folder long-term memory for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Shared knowledge in `global/`, one directory per project in `projects/`, distilled in the background when a session stops and compacted every night.

中文说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## Why a folder

Every memory engine asks you to move your knowledge into its store. This one does not. Each fact is a markdown file with a stable anchor and a provenance line; the index is generated; nothing is hidden in a database. When the plugin is gone, the folder still reads.

## The two-layer split

| Scope | Holds | Written by |
| --- | --- | --- |
| `global/` | knowledge that applies across repositories | nightly promotion only |
| `projects/<slug>/` | one repository's structure, conventions, dead ends | session distillation and nightly compaction |

Session distillation **cannot** reach `global/` — the code path does not exist. That is the whole safeguard against a single conversation rewriting how every future one behaves: a wrong project fact stays inside one project, and nightly promotion is the only door to shared knowledge.

A project is identified by the nearest `.git` upward, with worktrees and submodules folded into the repository that owns them, so `/repo` and `/repo/packages/api` share one directory instead of forking into two.

## When knowledge is written

- **90 s after a session goes idle** — the increment since the last cursor is distilled.
- **when the agent leaves the registry** — a final pass catches the closing turn.
- **every night at 03:30** — compress bloated topics, reconcile facts against each other, archive topics nobody ever saw, back-fill what the plugin missed, promote shared experience.

Daytime writes are append-only. Rewriting and deleting belong to the nightly pass, which is what gives a wrong daytime fact somewhere to be corrected.

## Facts that stop being true

A library written over days contradicts itself: Monday's "the back-fill is not implemented" is still standing on Tuesday after it shipped. Nightly reconciliation retires what a later fact replaced, what stopped being true, and what says the same thing twice.

Retirement is never deletion — the fact is struck through and its provenance names the replacement (`被 ^f-abc123 推翻：功能已经实现`). The ordinary retention then removes it for good. Nothing disappears without a trace, and a wrong retirement is visible in the file you already own.

Duplicate detection is deliberately conservative: character-bigram similarity catches near-verbatim repeats, a model call catches paraphrase. Rewording that a threshold low enough to catch would also merge facts that merely share a subject.

## Compression keeps every fact

Compaction merges and rewrites, but it may not forget. Every standing anchor must be covered — either as a kept fact's anchor or inside its `mergedAnchors`. An answer that silently drops an anchor is rejected whole, because a real case shrank a 45-fact security topic to 4 and lost 23 anchors in one night. To retire a fact, mark it superseded explicitly; absence is not retirement.

## Tag lists are rebuilt

Tags are the bucket key for cross-project promotion, and they were append-only: the SSRF topic carried 41 of them. Once a topic exceeds `nightly.maxTags` (default 8), one model call re-selects the labels that still describe its standing facts, choosing only from the existing vocabulary. Up to `maxTagTopicsPerNight` (default 10) topics are cleaned per night.

## Quotes are checked

A stored `quote` is a claim about what was said, so it is verified against the cited event: a quote that is not verbatim is replaced with a real excerpt, and the substitution is counted in the journal. This makes a fabricated quotation structurally impossible. It does not prove the quote *supports* the claim — only a reader can judge that.

## What one fact looks like

```markdown
- 迁移步骤必须先于备份，否则无法回滚。 ^f-a1b2c3
  - 出处 `ses_abc` #42 · stated · 2026-12-28
```

The anchor survives compaction and drives deduplication. The provenance records the session, the event sequence, and whether the claim was `stated`, `observed`, or `inferred`. A claim citing a sequence that never appeared in the conversation is dropped rather than credited — fabricated provenance is detectable.

## Install

Requires DSH 0.4.x, including prereleases (declared in `engines.dsh`).

```sh
dsh plugin --profile <name> add /absolute/path/to/dsh-gaia-memory
```

Patch row (`cordis.patch.yml`):

```yaml
- insert:
    - id: gaia-memory
      name: dsh-gaia-memory
      config:
        root: /home/you/.dsh/gaia   # optional; this is the default
```

## Configure without reinstalling

`<root>/config.json` overrides any field of the plugin row, so tuning a budget never touches the profile:

```json
{
  "inject": { "maxBytes": 16384 },
  "distill": { "idleDelayMs": 90000 },
  "nightly": {
    "at": "03:30",
    "timeZone": "Asia/Shanghai",
    "reconcile": true,
    "backfill": true,
    "maxBackfills": 2,
    "maxTags": 8,
    "promote": true
  },
  "debug": false
}
```

`nightly.at` is read in `nightly.timeZone` (an IANA name), which defaults to the process's own zone. **Set it whenever the host runs in a different zone than you live in** — a container on UTC would otherwise schedule "nightly" at 11:30 for a user in UTC+8. The effective zone is logged at plugin load, so a mismatch is visible rather than silent.

`nightly.model` omitted falls back to `distill.model`, then the profile's default model. Set `nightly.promote: false` to keep `global/` untouched entirely.

## Customise the extraction rules

`<root>/prompts/` beats the built-ins. The built-in files are written there on first load, so there is something concrete to edit; an existing file is never overwritten. Changes take effect on the next run:

- `session-distill.md` — what counts as a fact worth keeping
- `nightly-compress.md` — how a bloated topic collapses into fewer facts
- `nightly-promote.md` — whether recurring experience is shared truth or coincidence
- `rules.md` — you create this one; its text is injected alongside the index on every request

## Known limits

- **Recall is an always-present index.** The model sees one line per topic and reads the file it needs. There is no vector search and no trigger matching.
- **The index is frozen for the life of a session.** Memory written mid-session (by this session, another session, or the nightly pass) becomes visible in the next session, not in the running one. This keeps the system prompt stable: DSH re-sends a whole section whenever it changes, which measured as 148 updates and 303 KB in one long session. The injected text also omits the clock so an unchanged index does not churn.
- **Distillation costs tokens you cannot see in the session.** `<root>/log/distill.jsonl` records facts written, tokens spent, and duration per run.
- **The nightly schedule is zone-aware but not zone-guessing.** If the host clock and your clock disagree, the pass runs at the wrong hour until you set `nightly.timeZone`.
- **A provider failure that arrives on the stream's finish chunk is reported as a provider error** (with message, code and HTTP status), not mistaken for a model formatting problem. A provider outage costs that night's maintenance; the nightly still retries the next night.
- **The nightly pass needs the process to be running.** A missed night runs at the next opportunity; with `nightly.catchUp: false` a slot missed by more than six hours is skipped.
- **Sessions that started before the plugin did are recovered, not lost.** An event range the live feed never saw is recorded as a *gap* and re-read from the stored log at night, in byte-bounded chunks. Recovered facts say `补提炼自 <date>` in their provenance, because they were written today about a conversation that may be days old.
- **A gap is never paid twice.** A successful back-fill advances the cursor as well as clearing the gap, so a reload cannot re-detect a range that was already read. A gap the cursor already covers is dropped without a model call.
- **A gap that fails three times is dropped**, and a session with no recorded working directory can never be back-filled. A session whose log was never flushed cannot be recovered either — the log itself does not exist.
- **`debug: true` writes `log/debug.jsonl`** with every lifecycle decision, which is how to answer "why is my memory empty".
- **No secret redaction.** `denyContains` is an opt-in substring list and is empty by default.
- **Model answers are repaired, not just retried.** When a pass answers in prose, its own words are fed back with the required schema and a "convert this, do not rethink" instruction; when the answer was cut off, the token bound doubles instead. Measured on one library: 2 of 4 batches failing became 0 of 6.
- **Paraphrase deduplication depends on the model.** A deterministic pass only merges near-verbatim repeats, because a looser threshold would merge facts that merely share a subject.
- **Task narration is filtered heuristically.** A claim that both narrates the user's instruction and points at this run is dropped; `distill.dropNarration: false` turns that off.
- **Usage means "surfaced", not "read".** `log/usage.jsonl` records which topics an injected index listed; the model's own file reads are not observable, so archival uses the weaker signal.
- **Host filesystem only.** Reads and writes use `node:fs`, not the `ctx.fs` provider seam.

## Development

```sh
pnpm typecheck
pnpm test        # builds lib/ then runs the unit suite
```

## Design

[DESIGN.md](DESIGN.md) records the reasoning, including the decisions that were rejected.

## License

MIT
