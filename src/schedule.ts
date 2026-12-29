/**
 * When the nightly pass is due, expressed in a named time zone.
 *
 * "Every night at 03:30" means 03:30 *where the person lives*, not 03:30 in
 * whatever zone the host process happens to inherit. A container that runs UTC
 * and a user in UTC+8 would otherwise meet at 11:30 in the morning, which no one
 * would describe as nightly.
 *
 * The arithmetic is plain `Intl` date parts: format the instant in the zone, and
 * solve for the instant whose wall clock reads the configured time. Two passes
 * over the offset keep it correct across a daylight-saving boundary, where the
 * offset at the guess and at the answer can differ.
 *
 * @module dsh-gaia-memory/schedule
 */

/** Wall-clock fields of one instant, as seen in a time zone. */
export interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

/** The process's own zone, used when nothing is configured. */
export function processTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC'
}

/**
 * Read one instant's wall clock in a time zone.
 * @param instant - the moment to read.
 * @param timeZone - IANA zone name.
 * @returns the fields that zone's calendar and clock show.
 */
export function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(instant)
  const read = (type: string): number => Number(parts.find(entry => entry.type === type)?.value ?? '0')
  // `hour12: false` can render midnight as 24 in some locales; normalize it.
  const hour = read('hour') % 24
  return { year: read('year'), month: read('month'), day: read('day'), hour, minute: read('minute'), second: read('second') }
}

/**
 * The zone's UTC offset at one instant, in milliseconds.
 * @param instant - the moment to measure.
 * @param timeZone - IANA zone name.
 * @returns milliseconds the zone is ahead of UTC at that instant.
 */
export function offsetAt(instant: number, timeZone: string): number {
  const parts = zonedParts(new Date(instant), timeZone)
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return asUtc - Math.floor(instant / 1000) * 1000
}

/**
 * The instant at which a zone's wall clock reads a given local date and time.
 * @param timeZone - IANA zone name.
 * @param year - local year.
 * @param month - local month, 1-based.
 * @param day - local day of month.
 * @param hour - local hour.
 * @param minute - local minute.
 * @returns the corresponding instant.
 */
export function instantOf(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute)
  // First pass assumes the offset in force at the wall clock read as UTC; the
  // second corrects with the offset actually in force at that candidate. They
  // differ only near a daylight-saving transition.
  const first = wall - offsetAt(wall, timeZone)
  const second = wall - offsetAt(first, timeZone)
  return new Date(second)
}

/**
 * Today's occurrence of a wall-clock time in a zone.
 * @param now - the current instant.
 * @param timeZone - IANA zone name.
 * @param at - `HH:MM`, already validated.
 * @returns the instant of that time today in that zone.
 */
export function todayTarget(now: Date, timeZone: string, at: string): Date {
  const [hour, minute] = at.split(':').map(Number)
  const parts = zonedParts(now, timeZone)
  return instantOf(timeZone, parts.year, parts.month, parts.day, hour ?? 0, minute ?? 0)
}

/**
 * The zone-local calendar day of an instant.
 * @param now - the instant.
 * @param timeZone - IANA zone name.
 * @returns `YYYY-MM-DD` as that zone counts days.
 */
export function dayKey(now: Date, timeZone: string): string {
  const parts = zonedParts(now, timeZone)
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`
}

/**
 * Whether the nightly slot has come up and has not been served yet.
 * @param now - the current instant.
 * @param timeZone - IANA zone name.
 * @param at - `HH:MM` in that zone.
 * @param lastRunDay - zone-local day of the last completed run.
 * @returns true when the pass should run.
 */
export function isDue(now: Date, timeZone: string, at: string, lastRunDay: string | undefined): boolean {
  if (lastRunDay === dayKey(now, timeZone)) return false
  return now.getTime() >= todayTarget(now, timeZone, at).getTime()
}
