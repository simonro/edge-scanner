import type { IChartApi, IPaneApi, IPrimitivePaneRenderer, Time, UTCTimestamp } from 'lightweight-charts'
import type { ChartTimeframe } from '../../types'
import { offHours, OPEN_SEC } from '../../lib/time'

type Kind = 'pre' | 'post'
type Target = Parameters<IPrimitivePaneRenderer['draw']>[0]
/** A place on the time axis: a bar's chart time and how far into the bar, 0 to 1. */
type Edge = [time: number, into: number]
interface Run { kind: Kind; from: Edge; to: Edge }

/** Length of a bar in seconds, on the frames that are drawn per session. */
const SECONDS: Partial<Record<ChartTimeframe, number>> = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1H': 3600 }

/** The stretches of premarket and after-hours bars. The 09:00 bar of an hourly chart holds
 *  half an hour of each, so its shade ends in the middle of it. */
function offHourRuns(bars: { time: number }[], tf: ChartTimeframe): Run[] {
  const len = SECONDS[tf]
  if (!len) return []
  const out: Run[] = []
  for (let i = 0; i < bars.length;) {
    const kind = offHours(bars[i].time)
    let end = i + 1
    while (end < bars.length && offHours(bars[end].time) === kind) end++
    if (kind) {
      const last = bars[end - 1].time
      const open = last - (last % 86_400) + OPEN_SEC
      const to: Edge = kind === 'pre' && last + len > open ? [last, (open - last) / len] : end < bars.length ? [bars[end].time, 0] : [last, 1]
      out.push({ kind, from: [bars[i].time, 0], to })
    }
    i = end
  }
  return out
}

/** Tints the background behind premarket and after-hours bars, in every pane. */
export class SessionShade {
  private chart: IChartApi
  private runs: Run[] = []
  private colors: Record<Kind, string> = { pre: '', post: '' }
  private panes = new Map<IPaneApi<Time>, () => void>()

  constructor(chart: IChartApi) {
    this.chart = chart
    this.cover()
  }

  set(bars: { time: number }[], tf: ChartTimeframe, colors: Record<Kind, string>) {
    this.runs = offHourRuns(bars, tf)
    this.colors = colors
    for (const redraw of this.panes.values()) redraw()
  }

  /** After panes were added or removed. */
  cover = () => {
    const now = this.chart.panes()
    for (const p of this.panes.keys()) if (!now.includes(p)) this.panes.delete(p)
    for (const p of now) {
      if (this.panes.has(p)) continue
      const views = [{ zOrder: () => 'bottom' as const, renderer: () => ({ draw: this.draw }) }]
      p.attachPrimitive({ paneViews: () => views, attached: ({ requestUpdate }) => { this.panes.set(p, requestUpdate) } })
    }
  }

  private draw = (target: Target) => target.useBitmapCoordinateSpace(({ context, bitmapSize, horizontalPixelRatio }) => {
    const scale = this.chart.timeScale(), width = scale.options().barSpacing
    const x = ([time, into]: Edge) => {
      const middle = scale.timeToCoordinate(time as UTCTimestamp)
      return middle === null ? null : Math.round((middle + (into - 0.5) * width) * horizontalPixelRatio)
    }
    for (const run of this.runs) {
      const a = x(run.from), b = x(run.to)
      if (a === null || b === null || b <= 0 || a >= bitmapSize.width) continue
      context.fillStyle = this.colors[run.kind]
      context.fillRect(a, 0, b - a, bitmapSize.height)
    }
  })
}
