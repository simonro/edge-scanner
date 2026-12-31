import type { ChartTimeframe } from '../../../types'
import type { StudyBar } from './studyLayer'
import { closeSec } from '../../../lib/time'

const FRAME: Record<ChartTimeframe, string> = { '1m': '1', '5m': '5', '15m': '15', '30m': '30', '1H': '60', '4H': '240', '1D': '1D', '1W': '1W' }
const DAY = 86_400
const PRE = 14_400           // 04:00
const OPEN = 34_200          // 09:30
const CLOSE = 57_600         // 16:00

/** Daily bars as days, weeks or months ("1D", "1W", "3M"), for studies such as pivot
 *  points that read a longer frame than the chart's. Undefined: we have not got it. */
function longer(days: StudyBar[], frame: string): StudyBar[] | undefined {
  const m = /^(\d*)([DWM])$/.exec(frame)
  if (!m) return undefined
  const n = Number(m[1] || 1)
  if (m[2] === 'D') return n === 1 ? days : undefined
  const period = (t: number) => {
    if (m[2] === 'W') return Math.floor((Math.floor(t / DAY) + 3) / 7 / n)          // weeks start on Monday
    const d = new Date(t * 1000)
    return Math.floor((d.getUTCFullYear() * 12 + d.getUTCMonth()) / n)
  }
  const out: StudyBar[] = []
  let last = NaN
  for (const b of days) {
    const p = period(b.time)
    const cur = out[out.length - 1]
    if (p !== last) { out.push({ ...b }); last = p }
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume }
  }
  // The history starts somewhere inside the first one, so its high and low are not the period's.
  return out.slice(1)
}

/** The daily bars with today's made from the chart's own bars, which are newer: without
 *  today in the list, pivot points would still be yesterday's. */
function upToDate(daily: StudyBar[], bars: StudyBar[], tf: ChartTimeframe): StudyBar[] {
  if (tf === '1D') return bars
  const end = bars[bars.length - 1]
  if (tf === '1W' || !daily.length || !end) return daily
  const day = Math.floor(end.time / DAY)
  const have = daily[daily.length - 1], known = Math.floor(have.time / DAY)
  if (known > day) return daily
  // An hourly 09:00 bar in its halves: the regular session begins in the middle of it.
  const all = bars.filter(b => Math.floor(b.time / DAY) === day).flatMap(b => b.parts ?? [b])
  const regular = tf === '4H' ? all : all.filter(b => b.time % DAY >= OPEN && b.time % DAY < CLOSE)
  // Before the open a chart with extended hours has begun its new day already.
  if (known === day && !regular.length) return daily
  const session = regular.length ? regular : all
  const today: StudyBar = {
    time: session[0].time, open: session[0].open, close: session[session.length - 1].close,
    high: Math.max(...session.map(b => b.high)), low: Math.min(...session.map(b => b.low)), volume: session.reduce((v, b) => v + b.volume, 0),
  }
  if (known < day) return [...daily, today]
  if (tf === '4H') return daily          // its bars hold extended hours, which a daily bar does not
  return [...daily.slice(0, -1), { ...have, high: Math.max(have.high, today.high), low: Math.min(have.low, today.low), close: today.close, volume: Math.max(have.volume, today.volume) }]
}

/** What the studies know about the chart. Chart times are ET clock times written as
 *  UTC (see lib/time.ts), so to the studies the exchange is in UTC. */
export function chartContext(c: { symbol: string; tf: ChartTimeframe; extended: boolean; bars: StudyBar[]; daily: StudyBar[]; now: number; fg: string; bg: string }): Record<string, unknown> {
  const intraday = c.tf !== '1D' && c.tf !== '1W'
  // A day begins with the chart's first bar of it, or the new day's levels would come late.
  const start = !intraday || c.tf === '4H' ? 0 : c.extended ? PRE : OPEN
  const days = upToDate(c.daily, c.bars, c.tf).map(b => ({ ...b, time: b.time - (b.time % DAY) + start }))
  const last = c.bars[c.bars.length - 1]
  return {
    timeframe: FRAME[c.tf], timezone: 'UTC', symbolType: 'stock', currency: 'USD', mintick: 0.01, tickerid: c.symbol, ticker: c.symbol,
    // Daily and weekly candles are stamped midnight, which is before the open: with market
    // hours here the studies would count the 1st of a month as the month before. 4H candles
    // always hold the whole day, extended hours included.
    session: !intraday || c.tf === '4H' ? '0000-0000' : c.extended ? '0400-2000' : '0930-1600', regularSession: '0930-1600', sessionType: intraday && c.extended ? 'extended' : 'regular',
    now: c.now * 1000,
    // Without extended hours the last bar of a day ends at the close: at 15:30 on 1H, half an hour.
    sessionEnd: last && intraday && c.tf !== '4H' && !c.extended ? closeSec(last.time) : undefined,
    foregroundColor: c.fg, backgroundColor: c.bg,
    bars: (symbol: string, frame: string) => (symbol === c.symbol && days.length ? longer(days, frame) : undefined),
  }
}
