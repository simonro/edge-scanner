// All timestamps from the scanner are ET ISO strings (or UTC ISO). Everything
// the user sees is ET. lightweight-charts only knows UTC, so chart times are
// shifted so its "UTC" reads as ET wall-clock (toSecET).

const ET = 'America/New_York'

const partsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: ET, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})

function etParts(d: Date): Record<string, number> {
  const out: Record<string, number> = {}
  for (const p of partsFmt.formatToParts(d)) if (p.type !== 'literal') out[p.type] = parseInt(p.value)
  if (out.hour === 24) out.hour = 0
  return out
}

/** Unix seconds shifted so lightweight-charts' UTC axis shows ET clock time. */
export function toSecET(t: string): number {
  const g = etParts(new Date(t))
  return Math.floor(Date.UTC(g.year, g.month - 1, g.day, g.hour, g.minute, g.second) / 1000)
}

/** Minutes since midnight ET. */
export function etMinutes(t: string): number {
  const g = etParts(new Date(t))
  return g.hour * 60 + g.minute
}

/** 13:00 ET close: July 3, the day after Thanksgiving, December 24 (weekdays).
 *  Same rule as scanner/session_calendar.py; full holidays have no bars at all. */
function closeMinutes(g: Record<string, number>): number {
  const dow = new Date(Date.UTC(g.year, g.month - 1, g.day)).getUTCDay()
  const early = (g.month === 7 && g.day === 3 && dow >= 1 && dow <= 4)
    || (g.month === 11 && g.day >= 23 && g.day <= 29 && dow === 5)
    || (g.month === 12 && g.day === 24 && dow >= 1 && dow <= 4)
  return early ? 780 : 960
}

/** 09:30 ET, in seconds of the day. */
export const OPEN_SEC = 34_200

/** That day's close (16:00, or 13:00 on a half day), as a chart time (see toSecET). */
export function closeSec(sec: number): number {
  const d = new Date(sec * 1000)
  return sec - (sec % 86_400) + closeMinutes({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }) * 60
}

/** The part of the day outside regular hours a chart time (see toSecET) is in: before
 *  09:30 or at/after that day's close. Null during regular hours. */
export function offHours(sec: number): 'pre' | 'post' | null {
  if (sec % 86_400 < OPEN_SEC) return 'pre'
  return sec >= closeSec(sec) ? 'post' : null
}

/** Before 09:30 or at/after that day's close, ET. */
export const isExtended = (t: string): boolean => offHours(toSecET(t)) !== null

/** Premarket window: 04:00 <= t < 09:30 ET. */
export function isPremarket(t: string): boolean {
  const m = etMinutes(t)
  return m >= 240 && m < 570
}

/** YYYY-MM-DD in ET. */
export function etDate(t: string | Date): string {
  const g = etParts(typeof t === 'string' ? new Date(t) : t)
  return `${g.year}-${String(g.month).padStart(2, '0')}-${String(g.day).padStart(2, '0')}`
}

export function fmtTimeET(t: string, seconds = false): string {
  try {
    return new Date(t).toLocaleTimeString('en-US', {
      timeZone: ET, hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hour12: false,
    })
  } catch { return t }
}

export function nowET(): string {
  return new Date().toLocaleTimeString('en-US', { timeZone: ET, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

/** "3m", "2h", "1d" relative age. */
export function fmtAge(iso: string, now = Date.now()): string {
  const t = new Date(iso).getTime()
  if (!isFinite(t)) return ''
  const s = Math.max(0, (now - t) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

/** mm:ss or h:mm:ss countdown. */
export function fmtCountdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`
}
