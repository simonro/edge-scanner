import type { StudyBar } from '../studies/studyLayer'
import { marketSessions } from '../../../lib/marketDays'

const DAY = 86_400
const dayOf = (t: number) => Math.floor(t / DAY)
/** The last whole number in [lo, hi] for which `ok` holds, when it holds up to some point. lo if none. */
function lastWhere(lo: number, hi: number, ok: (i: number) => boolean): number {
  while (lo < hi) { const mid = Math.floor((lo + hi + 1) / 2); if (ok(mid)) lo = mid; else hi = mid - 1 }
  return lo
}

/** Where a time belongs when the chart has no bar there: before the first bar, or after the last.
 *
 *  The drawing package counts such a time in bar lengths, so nights and weekends count as
 *  bars. A trend line from last month would sit at another price on 5m than on the daily,
 *  and one drawn into the empty space on the right would bend the next morning. Here a
 *  day is one market session with the chart's own bars, and holidays have none. */
export class BarAxis {
  private times: number[]
  /** the clock times of a session's bars, from the fullest day on the chart */
  private slots: number[] = []
  /** how many of them a session has that closes at 13:00 */
  private half: number

  constructor(bars: StudyBar[]) {
    this.times = bars.map(b => b.time)
    let day = NaN, cur: number[] = []
    for (const b of bars) {
      if (dayOf(b.time) !== day) { day = dayOf(b.time); cur = [] }
      cur.push(b.time % DAY)
      if (cur.length > this.slots.length) this.slots = cur
    }
    // After hours end at 17:00 on such a day.
    const close = (this.slots[this.slots.length - 1] ?? 0) >= 57_600 ? 61_200 : 46_800
    this.half = Math.max(1, this.slots.filter(s => s < close).length)
  }

  /** Bars of all sessions before session `s`. */
  private before(s: number): number { return s * this.slots.length - marketSessions().halvesBefore[s] * (this.slots.length - this.half) }
  private place(t: number): number {
    const { days } = marketSessions(), { slots } = this, day = dayOf(t), clock = t % DAY
    const s = lastWhere(0, days.length - 1, i => days[i] <= day)
    const size = s + 1 < days.length ? this.before(s + 1) - this.before(s) : slots.length
    // On a day without a session: the last bar before it.
    return this.before(s) + (days[s] === day ? Math.min(size - 1, lastWhere(0, slots.length - 1, i => slots[i] <= clock)) : size - 1)
  }

  /** Bar number of a time: negative before the first bar, past the end after the last. */
  index(t: number): number | null {
    const { times } = this, n = times.length
    if (!n) return null
    if (t < times[0]) return Math.min(0, this.place(t) - this.place(times[0]))
    if (t > times[n - 1]) return n - 1 + Math.max(0, this.place(t) - this.place(times[n - 1]))
    const i = lastWhere(0, n - 1, k => times[k] <= t)
    // A daily candle's time is midnight: that is its day's first bar, not the last one of the day before.
    return i < n - 1 && dayOf(times[i]) < dayOf(t) && dayOf(times[i + 1]) === dayOf(t) ? i + 1 : i
  }
  /** The time of a bar number outside the bars. Null inside them. */
  time(index: number): number | null {
    const { times } = this, n = times.length, i = Math.round(index)
    if (!n || (i >= 0 && i < n)) return null
    const { days } = marketSessions(), p = this.place(times[i < 0 ? 0 : n - 1]) + (i < 0 ? i : i - (n - 1))
    if (p < 0) return null
    const s = lastWhere(0, days.length - 1, k => this.before(k) <= p), slot = this.slots[p - this.before(s)]
    return slot == null ? null : days[s] * DAY + slot
  }
}
