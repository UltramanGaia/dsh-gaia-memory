import { describe, expect, it } from 'vitest'
import { dayKey, instantOf, isDue, offsetAt, todayTarget, zonedParts } from '../src/schedule.ts'

const SHANGHAI = 'Asia/Shanghai'
const UTC = 'UTC'

describe('zonedParts', () => {
  it('reads the wall clock of a zone, not of the host', () => {
    // 02:39 UTC is 10:39 in Shanghai — the mismatch that made a UTC host treat
    // "03:30" as a late-morning job.
    expect(zonedParts(new Date('2026-12-29T02:39:00.000Z'), SHANGHAI)).toEqual({
      year: 2026, month: 12, day: 29, hour: 10, minute: 39, second: 0,
    })
  })

  it('normalizes midnight to hour 0', () => {
    expect(zonedParts(new Date('2026-12-28T16:00:00.000Z'), SHANGHAI).hour).toBe(0)
  })
})

describe('offsetAt', () => {
  it('reports the zone offset in milliseconds', () => {
    expect(offsetAt(Date.parse('2026-12-29T02:39:00.000Z'), SHANGHAI)).toBe(8 * 3_600_000)
    expect(offsetAt(Date.parse('2026-12-29T02:39:00.000Z'), UTC)).toBe(0)
  })
})

describe('instantOf', () => {
  it('maps a zone wall clock onto the right instant', () => {
    expect(instantOf(SHANGHAI, 2026, 12, 29, 3, 30).toISOString()).toBe('2026-12-28T19:30:00.000Z')
    expect(instantOf(UTC, 2026, 12, 29, 3, 30).toISOString()).toBe('2026-12-29T03:30:00.000Z')
  })
})

describe('dayKey', () => {
  it('counts days in the configured zone', () => {
    const lateUtc = new Date('2026-12-28T20:00:00.000Z')
    expect(dayKey(lateUtc, UTC)).toBe('2026-12-28')
    // Same instant is already the next day in Shanghai.
    expect(dayKey(lateUtc, SHANGHAI)).toBe('2026-12-29')
  })
})

describe('isDue', () => {
  const at = '03:30'

  it('waits for the slot on the host clock matching the zone', () => {
    // 02:39 UTC = 10:39 Shanghai: today's 03:30 Shanghai has passed.
    expect(isDue(new Date('2026-12-29T02:39:00.000Z'), SHANGHAI, at, undefined)).toBe(true)
    // ...but today's 03:30 UTC has not.
    expect(isDue(new Date('2026-12-29T02:39:00.000Z'), UTC, at, undefined)).toBe(false)
  })

  it('is not due before the slot in that zone', () => {
    // 17:00 UTC = 01:00 Shanghai on the 29th, before 03:30.
    expect(isDue(new Date('2026-12-28T17:00:00.000Z'), SHANGHAI, at, '2026-12-28')).toBe(false)
  })

  it('does not run twice on the same zone-local day', () => {
    expect(isDue(new Date('2026-12-29T02:39:00.000Z'), SHANGHAI, at, '2026-12-29')).toBe(false)
  })

  it('treats the zone day, not the host day, as the once-per-day key', () => {
    // The host calls this 2026-12-28, Shanghai calls it 2026-12-29. Once the 29th
    // has been served in Shanghai, the host clock rolling into the 29th must not
    // open a second run.
    const justAfterUtcMidnight = new Date('2026-12-29T00:30:00.000Z')
    expect(dayKey(justAfterUtcMidnight, UTC)).toBe('2026-12-29')
    expect(isDue(justAfterUtcMidnight, SHANGHAI, at, '2026-12-29')).toBe(false)
  })
})

describe('todayTarget', () => {
  it('resolves to the same day in the configured zone', () => {
    const now = new Date('2026-12-29T02:39:00.000Z')
    expect(todayTarget(now, SHANGHAI, '03:30').toISOString()).toBe('2026-12-28T19:30:00.000Z')
    expect(todayTarget(now, UTC, '03:30').toISOString()).toBe('2026-12-29T03:30:00.000Z')
  })
})
