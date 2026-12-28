import { describe, expect, it } from 'vitest'
import { DEFAULTS, resolveConfig } from '../src/config.ts'

const ROOT = '/tmp/gaia-config'

describe('resolveConfig', () => {
  it('fills every default when the row is empty', () => {
    const config = resolveConfig(ROOT, {})
    expect(config.enabled).toBe(true)
    expect(config.inject).toEqual(DEFAULTS.inject)
    expect(config.distill).toEqual({ ...DEFAULTS.distill, model: undefined })
    expect(config.nightly.at).toBe('03:30')
    expect(config.nightly.model).toBeUndefined()
  })

  it('lets a partial row override one field without losing its siblings', () => {
    const config = resolveConfig(ROOT, { inject: { maxBytes: 4096 } })
    expect(config.inject.maxBytes).toBe(4096)
    expect(config.inject.sectionOrder).toBe(DEFAULTS.inject.sectionOrder)
    expect(config.inject.includeRules).toBe(true)
  })

  it('lets the on-disk overlay win over the profile row', () => {
    const config = resolveConfig(ROOT, { inject: { maxBytes: 4096 } }, { inject: { maxBytes: 8192 } })
    expect(config.inject.maxBytes).toBe(8192)
  })

  it('reads an overlay model route', () => {
    const config = resolveConfig(ROOT, {}, { nightly: { model: { provider: 'p', model: 'm' } } })
    expect(config.nightly.model).toEqual({ provider: 'p', model: 'm' })
  })

  it('prefers the row model route when the overlay has none', () => {
    const config = resolveConfig(ROOT, { distill: { model: { provider: 'r', model: 'x' } } }, {})
    expect(config.distill.model).toEqual({ provider: 'r', model: 'x' })
  })

  it('rejects a malformed clock time', () => {
    expect(() => resolveConfig(ROOT, { nightly: { at: '3:30' } })).toThrow(/HH:MM/)
    expect(() => resolveConfig(ROOT, { nightly: { at: '25:00' } })).toThrow(/HH:MM/)
  })

  it('rejects a non-positive budget, naming the field', () => {
    expect(() => resolveConfig(ROOT, { inject: { maxBytes: 0 } })).toThrow(/inject\.maxBytes/)
    expect(() => resolveConfig(ROOT, { distill: { maxFactsPerRun: -1 } })).toThrow(/distill\.maxFactsPerRun/)
  })

  it('rejects an ignore entry that is a path rather than a directory name', () => {
    expect(() => resolveConfig(ROOT, { scan: { ignore: ['a/b'] } })).toThrow(/bare directory names/)
  })

  it('rejects an incomplete model route', () => {
    expect(() => resolveConfig(ROOT, { nightly: { model: { provider: 'p', model: '' } } })).toThrow(/nightly\.model\.model/)
  })
})
