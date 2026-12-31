/**
 * dsh-gaia-memory — markdown-folder long-term memory for DeepSeek Harness.
 *
 * Two libraries, one format. `global/` holds knowledge that applies everywhere;
 * `projects/<slug>/` holds knowledge about one repository. Each is a directory of
 * topic files plus a generated `index.md`, and every request carries the index of
 * *this session's* project, so two projects cannot see each other's memory.
 *
 * Knowledge is written by a background distillation when a session stops, and
 * only ever appended there. Compaction, promotion, and retirement belong to the
 * nightly pass, which is what gives a wrong daytime fact somewhere to be fixed.
 *
 * @module dsh-gaia-memory
 */

import { mkdirSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
// Importing the agent package merges the agent events into the typed Events map.
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
// Brings the `ctx.workingDirectory` augmentation into scope.
import type {} from '@deepseek-ai/dsh-working-directory'
import type { Config as ConfigValue } from './config.ts'
import { resolveConfig } from './config.ts'
import { runNightly } from './distill/nightly.ts'
import { seedPrompts } from './distill/prompt.ts'
import type { SessionLogReader } from './distill/backfill.ts'
import { detectGap, distillSession } from './distill/session.ts'
import type { LlmStream, ProjectTarget } from './distill/session.ts'
import { IndexInjector } from './inject.ts'
import { findProjectRoot, libraryPaths, projectDirectory, projectSlug, readConfigOverlay, resolveRoot } from './paths.ts'
import { KeyedQueue } from './queue.ts'
import { dayKey, isDue, todayTarget } from './schedule.ts'
import { StateStore } from './state.ts'
import { ensureDir } from './store.ts'
import type { WalkBounds } from './store.ts'
import { TranscriptBuffer } from './transcript.ts'
import { UsageJournal } from './usage.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'gaia-memory'

/** Services this plugin cannot work without. */
export const inject = ['systemPrompt', 'llm', 'workingDirectory', 'agents']

export { Config } from './config.ts'

/** Consecutive distillation failures after which one session stops retrying. */
const MAX_FAILURES = 3

/** How often the nightly slot is checked while the process runs. */
const NIGHTLY_POLL_MS = 10 * 60_000

/** How late a missed slot may still be caught up when `nightly.catchUp` is off. */
const CATCH_UP_WINDOW_MS = 6 * 60 * 60_000

/** Per-agent runtime state, torn down with the agent or with the plugin. */
interface AgentState {
  buffer: TranscriptBuffer
  listeners: (() => void)[]
  timer: NodeJS.Timeout | undefined
  running: boolean
  failures: number
  closed: boolean
  /** Sequence at which a run was last skipped, so an unchanged window is not retried. */
  skippedAt: number
}

/** A resolved project target plus the directory it was derived from. */
interface CachedProject {
  project: ProjectTarget
  at: number
}

/**
 * Register the memory section and the distillation lifecycle for the lifetime
 * of `ctx`.
 * @param ctx - plugin context; every registration is disposed with it.
 * @param row - profile row configuration.
 * @throws when the root or a bound is invalid.
 */
export function apply(ctx: Context, row: ConfigValue): void {
  const root = resolveRoot(row.root)
  const config = resolveConfig(root, row, readConfigOverlay(join(root, 'config.json')))
  if (!config.enabled) {
    ctx.logger.info('gaia-memory: disabled by configuration')
    return
  }

  const paths = libraryPaths(root)
  for (const directory of [paths.global, paths.projects, paths.state, paths.log, paths.prompts]) {
    mkdirSync(directory, { recursive: true })
  }

  // Make the built-in extraction rules discoverable and editable on first use.
  void seedPrompts(paths)
    .then(created => {
      if (created.length > 0) ctx.logger.info('gaia-memory: seeded prompts %o', created)
    })
    .catch(() => undefined)

  const bounds: WalkBounds = config.scan
  const state = new StateStore(paths)
  const queue = new KeyedQueue()
  const usage = new UsageJournal(join(paths.log, 'usage.jsonl'))
  const injector = new IndexInjector(paths, config, bounds, usage)
  const controllers = new Set<AbortController>()
  const agents = new Map<string, AgentState>()
  const projects = new Map<string, CachedProject>()
  /** The memory section each session started with; frozen for that session. */
  const sessionSnapshots = new WeakMap<Session, string>()

  /** Warn without letting a memory failure reach the agent event chain. */
  const warn = (message: unknown): void => {
    ctx.logger.warn('gaia-memory: %o', message)
  }

  /** Record one lifecycle decision when tracing is on. */
  const trace = (event: string, detail?: unknown): void => {
    if (!config.debug) return
    void state.trace(event, detail)
  }

  /** Resolve a working directory to its project, memoized. */
  const projectFromCwd = (directory: string | undefined): ProjectTarget | null => {
    if (directory === undefined || directory.length === 0) return null
    const cached = projects.get(directory)
    if (cached !== undefined && Date.now() - cached.at < 300_000) return cached.project
    const found = findProjectRoot(directory)
    const slug = projectSlug(found.root)
    const project: ProjectTarget = {
      slug,
      root: found.root,
      label: basename(found.root) || slug,
      dir: projectDirectory(paths, slug),
    }
    projects.set(directory, { project, at: Date.now() })
    return project
  }

  /** Resolve one session's project, preferring the live working directory. */
  const projectOf = (session: Session): ProjectTarget | null => {
    let directory: string | undefined
    try {
      directory = ctx.workingDirectory.get(session)
    } catch {
      directory = undefined
    }
    if (directory === undefined || directory.length === 0) {
      const fromHeader = (session.header as { cwd?: string }).cwd
      directory = typeof fromHeader === 'string' && fromHeader.length > 0 ? fromHeader : undefined
    }
    return projectFromCwd(directory)
  }

  /**
   * Stored-log reader, present only when the profile mounts session search.
   *
   * Resolved at call time rather than at load: a recomposition can mount the
   * service after this plugin activates, and a load-time capture would then be
   * undefined for the rest of the process — which is exactly how gap back-fill
   * silently stopped running while five gaps stayed unpaid.
   */
  const sessionQuery = (): SessionLogReader | undefined =>
    (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessionQuery') as SessionLogReader | undefined

  /**
   * Record the events this plugin can no longer see for one session.
   *
   * Adoption is the moment the loss becomes definite: everything committed
   * before it will never reach the live buffer. Fork-inherited history is
   * excluded — it belongs to the parent session and would duplicate its facts.
   */
  const recordAdoptionGap = async (agent: Agent): Promise<void> => {
    const sessionId = String(agent.id)
    const inherited = agent.session.inheritedEventCount
    const end = agent.session.seq - 1
    const cursor = await state.cursorOf(sessionId)
    const from = Math.max(cursor + 1, inherited)
    if (end < from) return
    await state.addGap(sessionId, { from, to: end }, 'adopted-mid-session', new Date().toISOString())
    trace('gap-recorded', { session: sessionId, from, to: end })
  }

  /** Record that this project has been seen, so a moved checkout can be traced later. */
  const touchProject = async (project: ProjectTarget): Promise<void> => {
    const file = join(project.dir, '.project.json')
    let firstSeen = new Date().toISOString()
    try {
      const existing = JSON.parse(await readFile(file, 'utf8')) as { firstSeen?: string }
      if (typeof existing.firstSeen === 'string') firstSeen = existing.firstSeen
    } catch {
      // A missing or malformed marker simply gets rewritten.
    }
    const body = { slug: project.slug, root: project.root, firstSeen, lastSeen: new Date().toISOString() }
    await writeFile(file, `${JSON.stringify(body, undefined, 2)}\n`, 'utf8').catch(() => undefined)
  }

  /** The session's own turn number, which a late-adopted buffer cannot reconstruct. */
  const sessionTurns = (agent: Agent): number => {
    try {
      return ctx.agents.turnBoundaryOf(agent.session).lastTurn
    } catch {
      return 0
    }
  }

  /**
   * Render a session's memory section once and freeze it for that session.
   *
   * Mid-session memory writes still change the library, but must not change
   * this session's system prompt: DSH appends every changed section as a new
   * system message, so a live index would re-send the whole section on every
   * distillation and timestamp tick. New knowledge is picked up by the next
   * session, which is the audience memory is written for anyway.
   */
  const primeSessionSection = async (session: Session, project: ProjectTarget | null): Promise<void> => {
    if (project !== null) await ensureDir(project.dir)
    const text = await injector.refresh(project)
    if (!sessionSnapshots.has(session)) sessionSnapshots.set(session, text)
  }

  /** Route for one agent's distillation: configured, else the session's own model. */
  const modelOf = (agent: Agent): { provider: string; model: string } | undefined =>
    config.distill.model ?? agent.model.current() ?? undefined

  /** Cancel a pending idle distillation. */
  const clearTimer = (state: AgentState): void => {
    if (state.timer === undefined) return
    clearTimeout(state.timer)
    state.timer = undefined
  }

  /** Run one distillation and account for its outcome. */
  const distill = async (agent: Agent, agentState: AgentState): Promise<void> => {
    if (agentState.running || agentState.closed) return
    // A window already judged too thin is not reconsidered until something new
    // arrives; otherwise every idle transition would re-run the same evaluation.
    if (agentState.skippedAt >= 0 && agentState.skippedAt === agentState.buffer.lastSeq) return
    agentState.running = true
    const controller = new AbortController()
    controllers.add(controller)
    try {
      const sessionId = String(agent.id)
      const project = projectOf(agent.session)
      if (project === null) {
        // No working directory means no project scope; advance so the session is
        // not reconsidered on every idle transition.
        if (agentState.buffer.lastSeq >= 0) await state.setCursor(sessionId, agentState.buffer.lastSeq, new Date().toISOString())
        return
      }
      await ensureDir(project.dir)
      await touchProject(project)

      const model = modelOf(agent)
      if (model === undefined) {
        warn('no model route available for distillation; skipping')
        return
      }
      const result = await distillSession(
        { config, paths, state, queue, bounds, llm: ctx.llm as unknown as LlmStream, model, warn, signal: controller.signal },
        project,
        sessionId,
        agentState.buffer,
        { turns: sessionTurns(agent) },
      )
      trace('distill', { session: sessionId, status: result.status, detail: 'reason' in result ? result.reason : undefined, toSeq: result.toSeq })
      if (result.gap !== undefined) {
        await state.addGap(sessionId, result.gap, 'window-started-late', new Date().toISOString())
        trace('gap-recorded', { session: sessionId, ...result.gap })
      }
      if (result.status === 'failed') agentState.failures += 1
      else if (result.status === 'written') agentState.failures = 0
      if (result.status === 'skipped') {
        agentState.skippedAt = result.toSeq
        if (result.reason === 'no new text') return
        // Silence here would make "why is my memory empty" unanswerable.
        await state.appendLog({
          at: new Date().toISOString(),
          kind: 'session',
          session: sessionId,
          project: project.slug,
          ok: false,
          error: `skipped: ${result.reason}`,
        })
      }
      if (agentState.failures >= MAX_FAILURES) {
        warn(`distillation failed ${agentState.failures} times for session ${sessionId}; giving up until the nightly pass`)
      }
      injector.invalidate()
      if (result.status === 'written') void injector.refresh(project).catch(() => undefined)
    } catch (error: unknown) {
      agentState.failures += 1
      warn(error)
    } finally {
      controllers.delete(controller)
      agentState.running = false
    }
  }

  /** Schedule a distillation once the agent has been idle long enough. */
  const schedule = (agent: Agent, agentState: AgentState): void => {
    if (!config.distill.onIdle || agentState.closed) return
    if (agentState.failures >= MAX_FAILURES) return
    clearTimer(agentState)
    agentState.timer = setTimeout(() => {
      agentState.timer = undefined
      void distill(agent, agentState)
    }, config.distill.idleDelayMs)
    agentState.timer.unref?.()
  }

  /** Attach one agent's buffer and listeners. */
  const setup = (agent: Agent): void => {
    if (agents.has(String(agent.id))) return
    const agentState: AgentState = {
      buffer: new TranscriptBuffer(config.distill.maxInputBytes * 2),
      listeners: [],
      timer: undefined,
      running: false,
      failures: 0,
      closed: false,
      skippedAt: -1,
    }
    agents.set(String(agent.id), agentState)

    const offEvent = agent.ctx.on('session/event', (session: Session, event: SessionEvent) => {
      if (session !== agent.session) return
      agentState.buffer.append(event)
    })
    agentState.listeners.push(offEvent)

    const project = projectOf(agent.session)
    trace('agent-setup', { session: String(agent.id), project: project?.slug ?? null })
    void recordAdoptionGap(agent).catch(error => warn(error))
    void primeSessionSection(agent.session, project).catch(error => warn(error))
    schedule(agent, agentState)
  }

  ctx.on('agent/created', (payload: { agent: Agent }): undefined => {
    try {
      setup(payload.agent)
    } catch (error: unknown) {
      warn(error)
    }
    return undefined
  })

  ctx.on('agent/status', (payload: { agent: Agent; status: string }) => {
    const agentState = agents.get(String(payload.agent.id))
    if (agentState === undefined) return
    trace('status', { session: String(payload.agent.id), status: payload.status })
    if (payload.status === 'running') clearTimer(agentState)
    else if (payload.status === 'idle') schedule(payload.agent, agentState)
  })

  ctx.on('agent/disposed', (payload: { agent: Agent }) => {
    const agentState = agents.get(String(payload.agent.id))
    if (agentState === undefined) return
    clearTimer(agentState)
    trace('disposed', { session: String(payload.agent.id), failures: agentState.failures })
    for (const off of agentState.listeners) {
      try {
        off()
      } catch {
        // A listener already unwound with its scope.
      }
    }
    agentState.listeners = []
    if (config.distill.onDispose && agentState.failures < MAX_FAILURES) {
      // The agent is gone but its session log is still readable here, so the
      // closing turn is captured instead of waiting for the nightly pass.
      void distill(payload.agent, agentState).finally(() => {
        agentState.closed = true
        agents.delete(String(payload.agent.id))
      })
      return
    }
    agentState.closed = true
    agents.delete(String(payload.agent.id))
  })

  ctx.systemPrompt.section({
    name: 'gaia-memory:index',
    order: config.inject.sectionOrder,
    // Memory text is literal: a note containing `{{...}}` must survive as written.
    interpolate: false,
    text: (assembly: AssembleContext) => {
      try {
        const session = assembly.session
        if (session === undefined) return injector.cached(null)
        const snapshot = sessionSnapshots.get(session)
        if (snapshot !== undefined) return snapshot
        // Not primed yet: serve the cache for this first assembly, and let the
        // snapshot take over when the background priming finishes.
        return injector.cached(projectOf(session))
      } catch (error: unknown) {
        warn(error)
        return ''
      }
    },
  })

  const zone = config.nightly.timeZone
  ctx.logger.info('gaia-memory: nightly pass scheduled for %s in %s', config.nightly.at, zone)

  /** The profile's default route, read without depending on its package's types. */
  const defaultRoute = (): { provider: string; model: string } | undefined => {
    // Reflected rather than injected: profiles without an agent-default-model
    // service still load this plugin, they just have no route to fall back on.
    const service = ctx.reflect.get('agentDefaultModel') as
      | { currentSelection(): { provider: string; model: string } }
      | undefined
    try {
      return service?.currentSelection()
    } catch {
      return undefined
    }
  }

  let nightlyRunning = false

  /** Run the nightly pass once per day, at or after its slot. */
  const runNightlyIfDue = async (): Promise<void> => {
    if (!config.nightly.enabled || nightlyRunning) return
    const now = new Date()
    const today = dayKey(now, zone)
    const recorded = await state.loadNightly()
    const due = isDue(now, zone, config.nightly.at, recorded.lastRunDay)
    // "Nightly did not run" has three indistinguishable causes without this line:
    // the slot has not arrived, it already ran today, or the pass is disabled.
    trace('nightly-check', {
      zone,
      at: config.nightly.at,
      today,
      lastRunDay: recorded.lastRunDay ?? null,
      due,
      target: todayTarget(now, zone, config.nightly.at).toISOString(),
    })
    if (!due) return
    // With catch-up off, a slot missed by more than the window is simply skipped.
    const target = todayTarget(now, zone, config.nightly.at)
    if (!config.nightly.catchUp && now.getTime() - target.getTime() > CATCH_UP_WINDOW_MS) return

    const route = config.nightly.model ?? config.distill.model ?? defaultRoute()
    if (route === undefined) {
      warn('nightly pass has no model route; set nightly.model')
      return
    }

    nightlyRunning = true
    const controller = new AbortController()
    controllers.add(controller)
    const started = Date.now()
    try {
      const summary = await runNightly({
        config,
        paths,
        state,
        queue,
        bounds,
        llm: ctx.llm as unknown as LlmStream,
        model: route,
        warn,
        signal: controller.signal,
        usage,
        ...((() => {
          const query = sessionQuery()
          return query === undefined ? {} : { query }
        })()),
        projectOf: projectFromCwd,
      }, now)
      trace('nightly', summary)
      await state.appendLog({
        at: new Date().toISOString(),
        kind: 'nightly',
        facts: summary.facts,
        ms: Date.now() - started,
        ok: summary.failures.length === 0,
        ...(summary.failures.length > 0 ? { error: summary.failures.slice(0, 5).join(' | ') } : {}),
      })
      await state.saveNightly({
        lastRunAt: new Date().toISOString(),
        lastRunDay: today,
        summary: `scopes=${summary.scopes} compressed=${summary.compressed} pruned=${summary.pruned} dropped=${summary.dropped} archived=${summary.archived} reviewed=${summary.reviewed} retired=${summary.retired} tags=${summary.tagsCleaned} backfilled=${summary.backfilled} +facts=${summary.factsBackfilled} promoted=${summary.promoted} facts=${summary.facts}`,
      })
      injector.invalidate()
      void injector.refresh(null).catch(() => undefined)
    } catch (error: unknown) {
      warn(error)
      await state.appendLog({
        at: new Date().toISOString(),
        kind: 'nightly',
        ms: Date.now() - started,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      controllers.delete(controller)
      nightlyRunning = false
    }
  }

  const nightlyTimer = setInterval(() => {
    void runNightlyIfDue()
  }, NIGHTLY_POLL_MS)
  nightlyTimer.unref?.()
  // One early check so a slot missed while the process was down is caught up.
  const nightlyWarmUp = setTimeout(() => {
    void runNightlyIfDue()
  }, 20_000)
  nightlyWarmUp.unref?.()

  // Agents that were already live when this plugin loaded — a recomposition or
  // an HMR reload — never emit `agent/created` again, so they are adopted here.
  // Their history is not replayed; only events from this point are distilled.
  for (const agent of ctx.agents.list()) {
    try {
      setup(agent)
    } catch (error: unknown) {
      warn(error)
    }
  }

  // Warm the scope every new session in this profile is most likely to need.
  void injector.refresh(null).catch(() => undefined)

  ctx.effect(() => () => {
    clearInterval(nightlyTimer)
    clearTimeout(nightlyWarmUp)
    for (const off of [...agents.values()].flatMap(entry => entry.listeners)) {
      try {
        off()
      } catch {
        // Already disposed with its scope.
      }
    }
    for (const entry of agents.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.closed = true
    }
    agents.clear()
    for (const controller of controllers) controller.abort()
    controllers.clear()
  })
}
