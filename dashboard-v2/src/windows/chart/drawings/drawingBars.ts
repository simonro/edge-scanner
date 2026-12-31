import type { Drawing } from 'lightweight-charts-drawing'
import { OPEN_SEC } from '../../../lib/time'
import type { StudyBar } from '../studies/studyLayer'

const DAY = 86_400
const HOUR = 3_600

/** The chart's bars for the drawings that count them (anchored VWAP, volume profile, ranges,
 *  positions). An hourly 09:00 candle is half premarket, and a drawing placed at 09:30 on 5m
 *  begins inside it: the package would leave the candle out, and the first half hour of trading
 *  with it. Such a drawing gets the half it begins or ends in, in the candle's place. One that
 *  is on the candle itself counts all of it. */
export class DrawingBars {
  private bars: StudyBar[]
  /** where each day's 09:00 candle is, on a chart whose candles come with their halves */
  private open = new Map<number, number>()
  /** The package remembers what it worked out per list, so the same bars must be the same list. */
  private made = new Map<string, StudyBar[]>()

  constructor(bars: StudyBar[]) {
    this.bars = bars
    bars.forEach((b, i) => { if (b.parts) this.open.set(Math.floor(b.time / DAY), i) })
  }

  for(d: Drawing): StudyBar[] {
    if (!this.open.size || !d.points.length) return this.bars
    const times = d.points.map(p => Number(p.time)), early = (t: number) => t % DAY < OPEN_SEC
    // A forecast looks at one candle only, the one its target is in.
    if (d.kind === 'position-forecast') { const i = this.inside(times[1]); return this.cut(i == null ? [] : [[i, early(times[1])]]) }
    const from = Math.min(...times), to = times.length > 1 ? Math.max(...times) : NaN
    const first = this.inside(from), last = this.inside(to), cuts: [number, boolean][] = []
    // A position begins with the candle its entry is in: one from before the open keeps both
    // halves. The others begin with the first candle after their start, here the second half.
    const position = d.kind === 'long-position' || d.kind === 'short-position'
    if (first != null && !(position && early(from))) cuts.push([first, false])
    if (last != null && early(to) && !(cuts.length && last === first)) cuts.push([last, true])
    return this.cut(cuts)
  }
  /** The 09:00 candle a time is in, after its start. */
  private inside(t: number): number | undefined {
    const i = this.open.get(Math.floor(t / DAY))
    return i != null && t > this.bars[i].time && t < this.bars[i].time + HOUR ? i : undefined
  }
  /** The bars with only the premarket half (true) or the regular one (false) of these candles. */
  private cut(cuts: [number, boolean][]): StudyBar[] {
    if (!cuts.length) return this.bars
    const key = cuts.join('|')
    let list = this.made.get(key)
    if (!list) {
      list = this.bars.slice()
      for (const [i, early] of cuts) list[i] = this.half(i, early)
      this.made.set(key, list)
    }
    return list
  }
  /** One half of a 09:00 candle. When nothing traded in it, or not yet: the last price before
   *  it and no volume, so a position planned for the open is not stopped out by the premarket. */
  private half(i: number, early: boolean): StudyBar {
    const { bars } = this, b = bars[i], price = early ? bars[i - 1]?.close ?? b.open : b.close
    return b.parts?.find(p => p.time % DAY < OPEN_SEC === early) ?? { time: b.time, open: price, high: price, low: price, close: price, volume: 0 }
  }
}
