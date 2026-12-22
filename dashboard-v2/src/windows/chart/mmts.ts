// Custom: MMTS market trend (Martz Market Trend System) as background shading.
// Always computed from the Nasdaq Composite's daily closes, whatever chart it is drawn on.
//   Buy    = 10 SMA and 21 EMA both rising  and the close is 1%+ above the 21 EMA
//   Cash   = 10 SMA and 21 EMA both falling and the close is 1%+ below the 21 EMA
//   Reduce = left Buy or Cash (both lines turned and the close crossed the 21 EMA) but not yet 1% past it
// Otherwise the last state holds, so it does not flip back and forth.
import type {
  ISeriesPrimitive, ISeriesPrimitivePaneView, SeriesAttachedParameter, SeriesPrimitivePaneViewZOrder, Time,
} from 'lightweight-charts'
import type { Bar, ChartTimeframe } from '../../types'
import { api } from '../../lib/api'
import { etDate } from '../../lib/time'

export type MmtsState = 'buy' | 'reduce' | 'cash'
export interface Mmts { days: { d: string; s: MmtsState }[]; asOf: string; since: string; now: MmtsState; source: string }

/** Teal / blue / orange: checked to stay distinct with a red-green color deficiency (teal and grey do not). */
export const MMTS_LOOK: Record<MmtsState, { label: string; color: string; fill: string }> = {
  buy: { label: 'Buy', color: '#20B2AA', fill: 'rgba(32,178,170,0.30)' },
  reduce: { label: 'Reduce', color: '#8F85FF', fill: 'rgba(106,92,255,0.32)' },
  cash: { label: 'Cash', color: '#FF8C00', fill: 'rgba(255,140,0,0.27)' },
}
/** Market charts that get the MMTS button. */
export const MMTS_SYMBOLS = ['SPY', 'QQQ']

export function calcMmts(rows: { d: string; c: number }[]): { d: string; s: MmtsState }[] {
  const out: { d: string; s: MmtsState }[] = []
  const k = 2 / 22
  let ema = 0, state: MmtsState | null = null
  rows.forEach(({ d, c }, i) => {
    const prev = ema
    ema = i === 0 ? c : c * k + prev * (1 - k)
    if (i < 21) return
    const ago = rows[i - 10].c                    // the 10 SMA rises when today's close beats the one it drops
    const up = c > ago && ema > prev, down = c < ago && ema < prev
    if (up && c >= ema * 1.01) state = 'buy'
    else if (down && c <= ema * 0.99) state = 'cash'
    else if (state === 'buy' && down && c < ema) state = 'reduce'
    else if (state === 'cash' && up && c > ema) state = 'reduce'
    if (state) out.push({ d, s: state })
  })
  return out
}

// Schwab's name for the Composite first; ONEQ (the ETF that tracks it) if the feed has no index data.
const SOURCES = ['$COMPX', '$COMP', 'ONEQ']
let cache: { t: number; p: Promise<Mmts> } | null = null
let goodSource: string | null = null

async function load(): Promise<Mmts> {
  for (const source of goodSource ? [goodSource] : SOURCES) {
    let bars: Bar[] = []
    try { bars = await api.bars(source, '1day') } catch { /* try the next one */ }
    const rows = bars.map(b => ({ d: b.t.slice(0, 10), c: b.c })).filter(r => r.c > 0).sort((a, b) => (a.d < b.d ? -1 : 1))
    const days = calcMmts(rows)
    if (!days.length) continue
    goodSource = source
    const last = days[days.length - 1]
    let i = days.length - 1
    while (i > 0 && days[i - 1].s === last.s) i--
    return { days, asOf: last.d, since: days[i].d, now: last.s, source }
  }
  throw new Error('no Nasdaq daily data')
}
/** Shared by every chart, refreshed every 2 minutes. */
export function getMmts(): Promise<Mmts> {
  if (!cache || Date.now() - cache.t > 115_000) cache = { t: Date.now(), p: load() }
  return cache.p
}

/** State for each bar. A bar newer than the last daily close keeps the latest state. */
export function statesForBars(bars: Bar[], tf: ChartTimeframe, m: Mmts | null): (MmtsState | null)[] {
  if (!m) return []
  let j = -1
  return bars.map(b => {
    let day = tf === '1D' || tf === '1W' ? b.t.slice(0, 10) : etDate(b.t)
    if (tf === '1W') { const x = new Date(`${day}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 4); day = x.toISOString().slice(0, 10) }
    while (j + 1 < m.days.length && m.days[j + 1].d <= day) j++
    return j < 0 ? null : m.days[j].s
  })
}

/** Full-height bands behind the candles. */
export class MmtsBands implements ISeriesPrimitive<Time> {
  private p: SeriesAttachedParameter<Time> | null = null
  private runs: { from: number; to: number; s: MmtsState }[] = []
  private readonly views: ISeriesPrimitivePaneView[] = [{
    zOrder: (): SeriesPrimitivePaneViewZOrder => 'bottom',
    renderer: () => ({
      draw: target => target.useBitmapCoordinateSpace(({ context, horizontalPixelRatio: hr, bitmapSize }) => {
        const ts = this.p?.chart.timeScale()
        if (!ts) return
        const x = (i: number) => {
          const a = ts.logicalToCoordinate(i as never), b = ts.logicalToCoordinate((i + 1) as never)
          return a === null || b === null ? null : Math.round(((a + a - b + a) / 2) * hr)
        }
        for (const r of this.runs) {
          const x1 = x(r.from), x2 = x(r.to + 1)
          if (x1 === null || x2 === null || x2 < 0 || x1 > bitmapSize.width) continue
          context.fillStyle = MMTS_LOOK[r.s].fill
          context.fillRect(x1, 0, x2 - x1, bitmapSize.height)
        }
      }),
    }),
  }]
  attached(p: SeriesAttachedParameter<Time>) { this.p = p }
  detached() { this.p = null }
  updateAllViews() { /* positions are read when drawing */ }
  paneViews() { return this.views }
  set(states: (MmtsState | null)[]) {
    this.runs = []
    states.forEach((s, i) => {
      if (!s) return
      const last = this.runs[this.runs.length - 1]
      if (last && last.s === s && last.to === i - 1) last.to = i
      else this.runs.push({ from: i, to: i, s })
    })
    this.p?.requestUpdate()
  }
}
