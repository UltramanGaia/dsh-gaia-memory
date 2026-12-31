/**
 * Plugin configuration: the schema a profile row is validated against, the
 * built-in defaults, and the resolution that folds a row, an on-disk
 * `config.json`, and those defaults into one frozen value.
 *
 * Two sources exist on purpose. A row's `config` lives in the profile patch and
 * needs a profile recomposition to change; `<root>/config.json` sits beside the
 * memory it tunes, so adjusting a budget never requires touching the profile.
 *
 * @module dsh-gaia-memory/config
 */

import z from '@deepseek-ai/schemastery'

/** One provider route and model id, as `ctx.llm.stream()` expects them. */
export interface ModelRoute {
  /** Registered provider route. */
  provider: string
  /** Provider-owned model id. */
  model: string
}

/** Section injection bounds. */
export interface InjectConfig {
  /** Prompt section order (default 120, inside the 100–199 tool-guidance band). */
  sectionOrder?: number
  /** Total byte bound for the whole injected section (default 16384). */
  maxBytes?: number
  /** Whether `<root>/prompts/rules.md` is appended to the section (default true). */
  includeRules?: boolean
  /** How long a generated index is reused before the directory is scanned again (default 60000). */
  cacheTtlMs?: number
}

/** Session-level distillation. */
export interface DistillConfig {
  /** Whether an idle agent schedules a distillation (default true). */
  onIdle?: boolean
  /** Idle time before that distillation runs (default 90000). */
  idleDelayMs?: number
  /** Whether an agent that leaves the registry runs a final distillation (default true). */
  onDispose?: boolean
  /** Conversations with fewer turns than this are skipped (default 2). */
  minTurns?: number
  /** Byte bound for the conversation text handed to the model (default 120000). */
  maxInputBytes?: number
  /** Most facts one run may write (default 8). */
  maxFactsPerRun?: number
  /** Route used for distillation; omitted follows the session's own model. */
  model?: ModelRoute
  /** Response token bound for one distillation (default 4096). */
  maxTokens?: number
  /** Whether claims narrating this run instead of the world are dropped (default true). */
  dropNarration?: boolean
}

/** Nightly compaction. */
export interface NightlyConfig {
  /** Whether the nightly pass runs at all (default true). */
  enabled?: boolean
  /** Wall-clock time, `HH:MM` (default `03:30`), read in {@link timeZone}. */
  at?: string
  /**
   * IANA zone the time is read in (default: the process's zone).
   *
   * Set this whenever the host runs in a different zone than you live in — a
   * container on UTC would otherwise schedule "nightly" at 11:30 your time.
   */
  timeZone?: string
  /** Route used by the nightly pass; omitted follows the profile's default model. */
  model?: ModelRoute
  /** A topic with more facts than this is compressed (default 12). */
  compressAbove?: number
  /** Topics untouched for this many days are compressed even when small (default 14). */
  staleDays?: number
  /** How long a superseded fact is kept before physical deletion (default 30). */
  supersededRetentionDays?: number
  /** Archived (never-read) topics older than this many days leave the active tree (default 90). */
  pruneAfterDays?: number
  /** Whether facts are reconciled nightly against each other (default true). */
  reconcile?: boolean
  /** How many standing facts a scope needs before reconciliation runs (default 8). */
  reconcileAbove?: number
  /** Most facts one reconciliation call may review (default 120). */
  maxFactsToReview?: number
  /** A topic with more tags than this gets its tag list rewritten (default 8). */
  maxTags?: number
  /** Most topics a single night may re-tag (default 10). */
  maxTagTopicsPerNight?: number
  /** Whether outstanding gaps are back-filled from stored logs (default true). */
  backfill?: boolean
  /** Most sessions a single night may back-fill (default 2). */
  maxBackfills?: number
  /** Whether recurring experience may be promoted into `global/` (default true). */
  promote?: boolean
  /** A tag shared by at least this many projects may be promoted to global (default 2). */
  promoteAfter?: number
  /** Most topics compressed in one night (default 20). */
  maxTopicsPerNight?: number
  /** Most sessions back-filled in one night (default 10). */
  maxSessionsPerNight?: number
  /** Whether a missed nightly run happens at the next opportunity (default true). */
  catchUp?: boolean
}

/** Directory walk bounds. */
export interface ScanConfig {
  /** Directory levels walked below a scope root (default 3). */
  maxDepth?: number
  /** Most topic files read per scope (default 500). */
  maxFiles?: number
  /** Directory names skipped at every level (default `.git`, `node_modules`, `archive`). */
  ignore?: string[]
}

/** Raw configuration, as a profile row or `config.json` may supply it. */
export interface Config {
  /** Absolute memory-library root. Defaults to `<DSH_HOME>/gaia`. */
  root?: string
  /** Master switch; a disabled plugin registers nothing (default true). */
  enabled?: boolean
  inject?: InjectConfig
  distill?: DistillConfig
  nightly?: NightlyConfig
  /** Optional literal substrings that disqualify a fact. Empty by default. */
  denyContains?: string[]
  /** Write lifecycle decisions to `log/debug.jsonl` (default false). */
  debug?: boolean
  scan?: ScanConfig
}

/** Configuration with every default applied and no optional section left out. */
export interface ResolvedConfig {
  root: string
  inject: Required<InjectConfig>
  distill: Omit<Required<DistillConfig>, 'model'> & { model: ModelRoute | undefined }
  nightly: Omit<Required<NightlyConfig>, 'model'> & { model: ModelRoute | undefined }
  denyContains: string[]
  enabled: boolean
  debug: boolean
  scan: Required<ScanConfig>
}

// Schemastery materializes a missing nested object as `{}`, so the route's
// fields cannot be schema-required; `modelRoute` decides what an empty route means.
const MODEL_ROUTE = z.object({
  provider: z.string(),
  model: z.string(),
})

/** Schemastery validation for {@link Config}. Invalid values fail plugin load. */
export const Config: z<Config> = z.object({
  root: z.string(),
  enabled: z.boolean(),
  inject: z.object({
    sectionOrder: z.number(),
    maxBytes: z.number(),
    includeRules: z.boolean(),
    cacheTtlMs: z.number(),
  }),
  distill: z.object({
    onIdle: z.boolean(),
    idleDelayMs: z.number(),
    onDispose: z.boolean(),
    minTurns: z.number(),
    maxInputBytes: z.number(),
    maxFactsPerRun: z.number(),
    model: MODEL_ROUTE,
    maxTokens: z.number(),
    dropNarration: z.boolean(),
  }),
  nightly: z.object({
    enabled: z.boolean(),
    at: z.string(),
    timeZone: z.string(),
    model: MODEL_ROUTE,
    compressAbove: z.number(),
    staleDays: z.number(),
    supersededRetentionDays: z.number(),
    pruneAfterDays: z.number(),
    reconcile: z.boolean(),
    reconcileAbove: z.number(),
    maxFactsToReview: z.number(),
    maxTags: z.number(),
    maxTagTopicsPerNight: z.number(),
    backfill: z.boolean(),
    maxBackfills: z.number(),
    promote: z.boolean(),
    promoteAfter: z.number(),
    maxTopicsPerNight: z.number(),
    maxSessionsPerNight: z.number(),
    catchUp: z.boolean(),
  }),
  denyContains: z.array(String),
  debug: z.boolean(),
  scan: z.object({
    maxDepth: z.number(),
    maxFiles: z.number(),
    ignore: z.array(String),
  }),
})

/** The shape of {@link DEFAULTS}: every default, with the optional model routes left out. */
export interface Defaults {
  enabled: boolean
  debug: boolean
  inject: Required<InjectConfig>
  distill: Required<Omit<DistillConfig, 'model'>>
  nightly: Required<Omit<NightlyConfig, 'model'>>
  denyContains: string[]
  scan: Required<ScanConfig>
}

/** Every built-in default, in one place, so docs and code cannot drift. */
export const DEFAULTS: Defaults = {
  enabled: true,
  inject: {
    sectionOrder: 120,
    maxBytes: 16_384,
    includeRules: true,
    cacheTtlMs: 60_000,
  },
  distill: {
    onIdle: true,
    idleDelayMs: 90_000,
    onDispose: true,
    minTurns: 2,
    maxInputBytes: 120_000,
    maxFactsPerRun: 8,
    maxTokens: 4096,
    dropNarration: true,
  },
  nightly: {
    enabled: true,
    at: '03:30',
    timeZone: '',
    compressAbove: 12,
    staleDays: 14,
    supersededRetentionDays: 30,
    pruneAfterDays: 90,
    reconcile: true,
    reconcileAbove: 8,
    maxFactsToReview: 120,
    maxTags: 8,
    maxTagTopicsPerNight: 10,
    backfill: true,
    maxBackfills: 2,
    promote: true,
    promoteAfter: 2,
    maxTopicsPerNight: 20,
    maxSessionsPerNight: 10,
    catchUp: true,
  },
  denyContains: [],
  debug: false,
  scan: {
    maxDepth: 3,
    maxFiles: 500,
    ignore: ['.git', 'node_modules', 'archive'],
  },
}

/** Replace `undefined` fields in `override` with the matching default, recursively. */
function overlay<T extends object>(base: T, override: Record<string, unknown> | undefined): T {
  if (override === undefined) return base
  const merged: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined || value === null) continue
    const current = merged[key]
    if (typeof value === 'object' && !Array.isArray(value) && typeof current === 'object' && current !== null && !Array.isArray(current)) {
      merged[key] = overlay(current as object, value as Record<string, unknown>)
      continue
    }
    merged[key] = value
  }
  return merged as T
}

/** Throw a load-time error naming the offending field. */
function fail(message: string): never {
  throw new TypeError(`gaia-memory: ${message}`)
}

/** Require a positive safe integer. */
function positive(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) fail(`${field} must be a positive safe integer, got ${String(value)}`)
  return value
}

/** Require a non-negative safe integer. */
function nonNegative(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${field} must be a non-negative safe integer, got ${String(value)}`)
  return value
}

/**
 * Resolve the zone the nightly time is read in.
 *
 * An empty value means "whatever zone this process runs in", which is right on a
 * machine whose clock matches its owner's. It is wrong inside a UTC container,
 * so the effective zone is logged at load and can be overridden.
 */
function resolveTimeZone(value: string): string {
  if (value.length === 0) return Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC'
  try {
    // Throws for an unknown zone name.
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return value
  } catch {
    fail(`nightly.timeZone is not a known IANA time zone: ${JSON.stringify(value)}`)
  }
}

/** Parse and validate an `HH:MM` wall-clock time. */
function clockTime(value: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value)
  if (match === null) fail(`nightly.at must be HH:MM, got ${JSON.stringify(value)}`)
  return value
}

/**
 * Validate one optional model route.
 *
 * An absent route and an empty object both mean "not configured". A route with
 * only half of its pair is a typo and fails the load rather than being ignored.
 */
function modelRoute(value: Partial<ModelRoute> | undefined, field: string): ModelRoute | undefined {
  if (value === undefined) return undefined
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider.length === 0 && model.length === 0) return undefined
  if (provider.length === 0) fail(`${field}.provider is required when ${field}.model is set`)
  if (model.length === 0) fail(`${field}.model is required when ${field}.provider is set`)
  return { provider, model }
}

/**
 * Fold defaults, a profile row, and an on-disk overlay into the value the rest
 * of the plugin reads.
 * @param root - resolved absolute memory-library root.
 * @param row - configuration from the profile row, already schema-validated.
 * @param overlayFile - parsed `<root>/config.json`, when one exists.
 * @returns the resolved configuration.
 * @throws TypeError when a bound is malformed; the message names the field.
 */
export function resolveConfig(root: string, row: Config, overlayFile?: Record<string, unknown>): ResolvedConfig {
  const merged = overlay(overlay(DEFAULTS, row as Record<string, unknown>), overlayFile)
  // Model routes are optional, so they cannot live in DEFAULTS; the overlay wins over the row.
  const overlayDistill = overlayFile?.['distill'] as Record<string, unknown> | undefined
  const overlayNightly = overlayFile?.['nightly'] as Record<string, unknown> | undefined
  const distillModel = modelRoute(
    (overlayDistill?.['model'] as ModelRoute | undefined) ?? row.distill?.model,
    'distill.model',
  )
  const nightlyModel = modelRoute(
    (overlayNightly?.['model'] as ModelRoute | undefined) ?? row.nightly?.model,
    'nightly.model',
  )
  const inject = merged.inject
  const distill = merged.distill
  const nightly = merged.nightly
  const scan = merged.scan

  positive(inject.maxBytes, 'inject.maxBytes')
  nonNegative(inject.cacheTtlMs, 'inject.cacheTtlMs')
  nonNegative(inject.sectionOrder, 'inject.sectionOrder')
  positive(distill.maxInputBytes, 'distill.maxInputBytes')
  positive(distill.maxFactsPerRun, 'distill.maxFactsPerRun')
  positive(distill.maxTokens, 'distill.maxTokens')
  positive(distill.idleDelayMs, 'distill.idleDelayMs')
  nonNegative(distill.minTurns, 'distill.minTurns')
  clockTime(nightly.at)
  const timeZone = resolveTimeZone(nightly.timeZone)
  positive(nightly.compressAbove, 'nightly.compressAbove')
  positive(nightly.staleDays, 'nightly.staleDays')
  positive(nightly.supersededRetentionDays, 'nightly.supersededRetentionDays')
  positive(nightly.pruneAfterDays, 'nightly.pruneAfterDays')
  positive(nightly.reconcileAbove, 'nightly.reconcileAbove')
  positive(nightly.maxFactsToReview, 'nightly.maxFactsToReview')
  positive(nightly.maxTags, 'nightly.maxTags')
  positive(nightly.maxTagTopicsPerNight, 'nightly.maxTagTopicsPerNight')
  positive(nightly.maxBackfills, 'nightly.maxBackfills')
  positive(nightly.promoteAfter, 'nightly.promoteAfter')
  positive(nightly.maxTopicsPerNight, 'nightly.maxTopicsPerNight')
  positive(nightly.maxSessionsPerNight, 'nightly.maxSessionsPerNight')
  positive(scan.maxDepth, 'scan.maxDepth')
  positive(scan.maxFiles, 'scan.maxFiles')
  for (const name of scan.ignore) {
    if (typeof name !== 'string' || name.length === 0 || /[/\\]/.test(name)) {
      fail(`scan.ignore entries must be bare directory names, got ${JSON.stringify(name)}`)
    }
  }
  for (const needle of merged.denyContains) {
    if (typeof needle !== 'string' || needle.length === 0) fail('denyContains entries must be non-empty strings')
  }

  return Object.freeze({
    root,
    enabled: merged.enabled !== false,
    inject: {
      sectionOrder: inject.sectionOrder,
      maxBytes: inject.maxBytes,
      includeRules: inject.includeRules !== false,
      cacheTtlMs: inject.cacheTtlMs,
    },
    distill: {
      onIdle: distill.onIdle !== false,
      idleDelayMs: distill.idleDelayMs,
      onDispose: distill.onDispose !== false,
      minTurns: distill.minTurns,
      maxInputBytes: distill.maxInputBytes,
      maxFactsPerRun: distill.maxFactsPerRun,
      model: distillModel,
      maxTokens: distill.maxTokens,
      dropNarration: distill.dropNarration !== false,
    },
    nightly: {
      enabled: nightly.enabled !== false,
      at: nightly.at,
      timeZone,
      model: nightlyModel,
      compressAbove: nightly.compressAbove,
      staleDays: nightly.staleDays,
      supersededRetentionDays: nightly.supersededRetentionDays,
      pruneAfterDays: nightly.pruneAfterDays,
      reconcile: nightly.reconcile !== false,
      reconcileAbove: nightly.reconcileAbove,
      maxFactsToReview: nightly.maxFactsToReview,
      maxTags: nightly.maxTags,
      maxTagTopicsPerNight: nightly.maxTagTopicsPerNight,
      backfill: nightly.backfill !== false,
      maxBackfills: nightly.maxBackfills,
      promote: nightly.promote !== false,
      promoteAfter: nightly.promoteAfter,
      maxTopicsPerNight: nightly.maxTopicsPerNight,
      maxSessionsPerNight: nightly.maxSessionsPerNight,
      catchUp: nightly.catchUp !== false,
    },
    denyContains: [...merged.denyContains],
    debug: merged.debug === true,
    scan: { maxDepth: scan.maxDepth, maxFiles: scan.maxFiles, ignore: [...scan.ignore] },
  })
}
