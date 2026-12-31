/** US stock market sessions from the exchange rules: the same rules as
 *  scanner/session_calendar.py, for the chart's empty space where no bar tells. */

const DAY = 86_400_000
const at = (y: number, m: number, d: number) => Math.round(Date.UTC(y, m - 1, d) / DAY)
/** 0 = Sunday */
const weekday = (day: number) => (day + 4) % 7
const nth = (y: number, m: number, wd: number, n: number) => { const first = at(y, m, 1); return first + ((wd - weekday(first) + 7) % 7) + 7 * (n - 1) }
/** A Saturday holiday is kept on Friday, a Sunday one on Monday. */
const observed = (day: number) => (weekday(day) === 6 ? day - 1 : weekday(day) === 0 ? day + 1 : day)

function easter(y: number): number {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4
  const g = Math.floor((8 * b + 13) / 25), h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4), k = c % 4, m = (32 + 2 * e + 2 * i - h - k) % 7
  const n = Math.floor((a + 11 * h + 22 * m) / 451), md = h + m - 7 * n + 114
  return at(y, Math.floor(md / 31), (md % 31) + 1)
}

function holidays(y: number): Set<number> {
  const mayEnd = at(y, 5, 31), newYear = at(y, 1, 1)
  const out = new Set([
    nth(y, 1, 1, 3), nth(y, 2, 1, 3), easter(y) - 2, mayEnd - ((weekday(mayEnd) + 6) % 7), observed(at(y, 7, 4)),
    nth(y, 9, 1, 1), nth(y, 11, 4, 4), observed(at(y, 12, 25)),
    at(2018, 12, 5), at(2025, 1, 9),                          // national days of mourning
  ])
  if (weekday(newYear) !== 6) out.add(observed(newYear))      // a Saturday New Year is not made up
  if (y >= 2022) out.add(observed(at(y, 6, 19)))
  return out
}

export interface Sessions {
  /** days since 1970-01-01 with a session, in order */
  days: number[]
  /** how many of the sessions before this one close at 13:00 */
  halvesBefore: number[]
}
let all: Sessions | null = null

/** Every session from 2000 to ten years from now. */
export function marketSessions(): Sessions {
  if (all) return all
  const days: number[] = [], halvesBefore: number[] = []
  let halves = 0
  for (let y = 2000; y <= new Date().getUTCFullYear() + 10; y++) {
    const closed = holidays(y), july3 = at(y, 7, 3), dec24 = at(y, 12, 24), friday = nth(y, 11, 4, 4) + 1
    for (let d = at(y, 1, 1); d < at(y + 1, 1, 1); d++) {
      const wd = weekday(d)
      if (wd === 0 || wd === 6 || closed.has(d)) continue
      days.push(d)
      halvesBefore.push(halves)
      if ((d === july3 && wd <= 4) || d === dec24 || d === friday) halves++
    }
  }
  return (all = { days, halvesBefore })
}
