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
- **every night at 03:30** — compress bloated topics, retire superseded facts, archive topics nobody ever saw, back-fill what the plugin missed, promote shared experience.

Daytime writes are append-only. Rewriting and deleting belong to the nightly pass, which is what gives a wrong daytime fact somewhere to be corrected.

## What one fact looks like

```markdown
- 迁移步骤必须先于备份，否则无法回滚。 ^f-a1b2c3
  - 出处 `ses_abc` #42 · stated · 2026-12-28
```

The anchor survives compaction and drives deduplication. The provenance records the session, the event sequence, and whether the claim was `stated`, `observed`, or `inferred`. A claim citing a sequence that never appeared in the conversation is dropped rather than credited — fabricated provenance is detectable.

## Install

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
  "nightly": { "at": "03:30", "model": { "provider": "litellm", "model": "gpt-5.6-sol" }, "backfill": true, "maxBackfills": 2, "promote": true },
  "debug": false
}
```

`nightly.model` omitted falls back to `distill.model`, then the profile's default model. Set `nightly.promote: false` to keep `global/` untouched entirely.

## Customise the extraction rules

`<root>/prompts/` beats the built-ins. The built-in files are written there on first load, so there is something concrete to edit; an existing file is never overwritten. Changes take effect on the next run:

- `session-distill.md` — what counts as a fact worth keeping
- `nightly-compress.md` — how a bloated topic collapses into fewer facts
- `nightly-promote.md` — whether recurring experience is shared truth or coincidence
- `rules.md` — you create this one; its text is injected alongside the index on every request

## Known limits

- **Recall is an always-present index.** The model sees one line per topic and reads the file it needs. There is no vector search and no trigger matching.
- **Distillation costs tokens you cannot see in the session.** `<root>/log/distill.jsonl` records facts written, tokens spent, and duration per run.
- **The nightly pass needs the process to be running.** A missed night runs at the next opportunity; with `nightly.catchUp: false` a slot missed by more than six hours is skipped.
- **Sessions that started before the plugin did are recovered, not lost.** An event range the live feed never saw is recorded as a *gap* and re-read from the stored log at night, in byte-bounded chunks. Recovered facts say `补提炼自 <date>` in their provenance, because they were written today about a conversation that may be days old.
- **A gap is never paid twice.** A successful back-fill advances the cursor as well as clearing the gap, so a reload cannot re-detect a range that was already read. A gap the cursor already covers is dropped without a model call.
- **A gap that fails three times is dropped**, and a session with no recorded working directory can never be back-filled. A session whose log was never flushed cannot be recovered either — the log itself does not exist.
- **`debug: true` writes `log/debug.jsonl`** with every lifecycle decision, which is how to answer "why is my memory empty".
- **No secret redaction.** `denyContains` is an opt-in substring list and is empty by default.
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
