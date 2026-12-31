import type { IChartApi, ISeriesApi, Time } from 'lightweight-charts'
import type { ChartStudy } from '../../../types'
import { studyInfo, studyLabel } from './catalog'
import type { IndicatorRenderer } from './vendor/render.js'

export interface StudyBar {
  time: number; open: number; high: number; low: number; close: number; volume: number
  /** the two halves of an hourly 09:00 bar, see Bar in types.ts */
  parts?: StudyBar[]
}

export interface InputDef {
  id: string
  type: string
  title: string
  defval: unknown
  min?: number
  max?: number
  step?: number
  options?: (string | number)[]
  group?: string
  tooltip?: string
  active?: ActiveRule
}
/** When an input applies: the name of a yes/no input, or a rule on other inputs. */
export type ActiveRule = string | { input?: string; eq?: unknown; ne?: unknown; not?: ActiveRule; any?: ActiveRule[]; all?: ActiveRule[] }
export interface PlotDef { id: string; title: string; color: string; display?: string; visible?: boolean | string }
interface Point { time: number; value: number; color?: string }
export interface StudyModule {
  defaultInputs: Record<string, unknown>
  inputConfig: InputDef[]
  plotConfig: PlotDef[]
  calculate(bars: StudyBar[], inputs: Record<string, unknown>, chart: object): { plots?: Record<string, Point[]> }
}

// One file per study, loaded when a chart first uses it.
const FILES = import.meta.glob<StudyModule>('./vendor/ind/*.js')
const modules = new Map<string, Promise<StudyModule>>()
export function loadStudy(id: string): Promise<StudyModule> {
  let p = modules.get(id)
  if (!p) {
    const file = FILES[`./vendor/ind/${id}.js`]
    p = file
      ? file().catch(() => { modules.delete(id); throw new Error('did not load, reload the page') })
      : Promise.reject(new Error('is not in this version of the scanner'))
    modules.set(id, p)
  }
  return p
}

/** Drawn at levels far from the price. The candles set the scale, not these. */
const OFF_SCALE = new Set(['pivot-points-standard', 'auto-key-levels', 'auto-fib-extension', 'multi-time-period-charts', 'linreg-channel', 'envelope'])
const PRICE_PANE = 3          // stretch of the candles; a study's pane is 1 unless it was dragged

const plotShown = (p: PlotDef, inputs: Record<string, unknown>) =>
  p.display !== 'none' && (typeof p.visible === 'string' ? inputs[p.visible] !== false : p.visible !== false)

/** Plots a person can color: the ones that are drawn. */
export const colorPlots = (m: StudyModule, inputs: Record<string, unknown>) => m.plotConfig.filter(p => plotShown(p, inputs))

/** The last point at or before `time`. */
function at(points: Point[], time: number): Point | null {
  let lo = 0, hi = points.length - 1, hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (points[mid].time <= time) { hit = mid; lo = mid + 1 } else hi = mid - 1
  }
  return hit < 0 ? null : points[hit]
}

function fmt(v: number): string {
  const a = Math.abs(v)
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (a >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (a >= 1e5) return `${(v / 1e3).toFixed(1)}K`
  return v.toFixed(a > 0 && a < 0.1 ? 4 : 2)
}

interface Live {
  module: StudyModule
  renderer: IndicatorRenderer
  overlay: boolean
  pane: number
  settings: string
  drawn: boolean
  error: string | null
  values: { id: string; points: Point[]; color: string }[]
}
export interface StudyInput {
  /** the pack's studies that are switched on, in toolbar order */
  studies: ChartStudy[]
  bars: StudyBar[]
  /** the pack's chart context: timeframe, session, symbol, daily bars */
  chart: Record<string, unknown>
}
/** One line of the legend on the chart. */
export interface StudyLine {
  uid: string
  label: string
  top: number
  error: string | null
  values: { text: string; color: string }[]
  /** the plots that have something to draw with these settings */
  plots: string[]
}

/** Draws the pack's studies on one chart: overlays on the candles, the others each in
 *  a pane below. A bar update redraws in place; only adding, removing or switching a
 *  study rebuilds the panes. */
export class StudyLayer {
  private chart: IChartApi
  private candles: ISeriesApi<'Candlestick'>
  private onHeights: (h: Record<string, number>) => void
  private onPanes: () => void
  private Renderer: typeof IndicatorRenderer | null = null
  private loaded = new Map<string, StudyModule | Error>()
  private live = new Map<string, Live>()
  private built = ''
  private want: StudyInput | null = null
  private cursor: number | null = null
  private heights: number[] = []
  private frame = 0
  private gone = false
  private subs = new Set<() => void>()
  private lines: StudyLine[] = []
  private ro = new ResizeObserver(() => this.queueLines())
  private watched: (HTMLElement | null)[] = []
  private noRenderer = false

  constructor(chart: IChartApi, candles: ISeriesApi<'Candlestick'>, onHeights: (h: Record<string, number>) => void, onPanes: () => void) {
    this.chart = chart
    this.candles = candles
    this.onHeights = onHeights
    this.onPanes = onPanes
    chart.subscribeCrosshairMove(this.onCursor)
    window.addEventListener('pointerup', this.onRelease)
  }

  subscribe = (fn: () => void) => { this.subs.add(fn); return () => { this.subs.delete(fn) } }
  getLines = () => this.lines

  sync(input: StudyInput) {
    this.want = input
    this.draw()
    const missing = input.studies.filter(s => !this.loaded.has(s.id))
    if (!missing.length && this.Renderer) return
    if (!input.studies.length) return
    const jobs = missing.map(s => loadStudy(s.id).then(m => { this.loaded.set(s.id, m) }, (e: Error) => { this.loaded.set(s.id, e) }))
    void Promise.all([import('./vendor/render.js').then(m => { this.Renderer = m.IndicatorRenderer }, () => { this.noRenderer = true }), ...jobs])
      .then(() => { if (!this.gone && this.want === input) this.draw() })
  }

  dispose() {
    this.gone = true
    cancelAnimationFrame(this.frame)
    this.ro.disconnect()
    this.chart.unsubscribeCrosshairMove(this.onCursor)
    window.removeEventListener('pointerup', this.onRelease)
    for (const l of this.live.values()) this.clear(l)
    this.live.clear()
    this.subs.clear()
  }

  private clear(l: Live) {
    try { l.renderer.clear() } catch (e) { console.warn('study clear failed', e) }
    l.drawn = false
    l.values = []
  }

  private rebuild(studies: ChartStudy[]) {
    const { chart } = this
    for (const l of this.live.values()) this.clear(l)
    this.live.clear()
    for (let i = chart.panes().length - 1; i > 0; i--) chart.removePane(i)
    chart.panes()[0].setStretchFactor(PRICE_PANE)
    for (const s of studies) {
      const module = this.loaded.get(s.id) as StudyModule
      const { overlay } = studyInfo(s.id)
      let pane = 0
      if (!overlay) {
        const p = chart.addPane(true)
        p.setStretchFactor(s.h ?? 1)
        pane = p.paneIndex()
      }
      this.live.set(s.uid, {
        module, overlay, pane, settings: '', drawn: false, error: null, values: [],
        renderer: new this.Renderer!(chart, { paneIndex: pane || 1, mainSeries: this.candles, preserveEmptyPane: true }),
      })
    }
    this.heights = chart.panes().map(p => p.getStretchFactor())
    this.onPanes()
  }

  private draw() {
    if (!this.want) return
    const { bars, chart } = this.want
    const ready = this.Renderer ? this.want.studies.filter(s => this.loaded.has(s.id) && !(this.loaded.get(s.id) instanceof Error)) : []
    const shape = ready.map(s => `${s.uid}=${s.id}`).join('|')
    if (shape !== this.built) { this.rebuild(ready); this.built = shape }
    for (const s of ready) {
      const l = this.live.get(s.uid)!
      // No bars means another symbol is loading: the old stock's lines must not stay.
      if (!bars.length) { this.clear(l); l.error = null; continue }
      const inputs = { ...l.module.defaultInputs, ...s.inputs }
      const settings = JSON.stringify([s.inputs, s.colors, chart.timeframe, chart.tickerid, chart.foregroundColor])
      try {
        const result = l.module.calculate(bars, inputs, chart)
        l.renderer.render({ ...l.module, id: s.id, overlay: l.overlay }, result, bars, {
          inputs,
          plots: Object.fromEntries(Object.entries(s.colors ?? {}).map(([id, color]) => [id, { color }])),
          lastValueVisible: !l.overlay,
          autoscale: !OFF_SCALE.has(s.id),
          reuseSeries: l.drawn && l.settings === settings,
        })
        l.values = colorPlots(l.module, inputs)
          .map(p => ({ id: p.id, points: result.plots?.[p.id] ?? [], color: s.colors?.[p.id] ?? p.color }))
          .filter(v => v.points.some(p => Number.isFinite(p.value)))
        if (!l.overlay && (!l.drawn || l.settings !== settings)) this.axis(l)
        l.drawn = true
        l.settings = settings
        l.error = null
      } catch (e) {
        this.clear(l)
        l.error = e instanceof Error && e.name === 'MissingSymbolDataError' ? 'needs data the scanner has not got' : e instanceof Error ? e.message : String(e)
      }
    }
    this.queueLines()
  }

  /** The axis of a study's own pane: room above and below, and numbers that fit the
   *  study (OBV in millions, ease of movement in ten-thousandths). */
  private axis(l: Live) {
    const last = l.values.map(v => Math.abs(v.points.findLast(p => Number.isFinite(p.value))?.value ?? 0))
    const top = Math.max(0, ...last)
    const priceFormat = top >= 1e5 ? { type: 'volume' as const }
      : top > 0 && top < 0.1 ? { type: 'price' as const, precision: 4, minMove: 0.0001 } : null
    const series = l.renderer.series()
    if (priceFormat) for (const s of series) s.applyOptions({ priceFormat })
    series[0]?.priceScale().applyOptions({ scaleMargins: { top: 0.14, bottom: 0.08 } })
  }

  private onCursor = (p: { time?: Time }) => {
    const time = typeof p.time === 'number' ? p.time : null
    if (time === this.cursor) return
    this.cursor = time
    if (this.live.size) this.queueLines()
  }

  /** After a pane border was dragged: remember the heights with the studies. */
  private onRelease = () => {
    if (!this.live.size) return
    const now = this.chart.panes().map(p => p.getStretchFactor())
    if (now.length !== this.heights.length || now.every((h, i) => Math.abs(h - this.heights[i]) < 0.01)) return
    this.heights = now
    const h: Record<string, number> = {}
    for (const [uid, l] of this.live) if (!l.overlay && now[l.pane]) h[uid] = +((now[l.pane] / now[0]) * PRICE_PANE).toFixed(3)
    this.onHeights(h)
  }

  private queueLines() {
    if (this.frame || this.gone) return
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.makeLines() })
  }

  private makeLines() {
    if (!this.want) return
    const host = this.chart.chartElement().getBoundingClientRect().top
    const panes = this.chart.panes().map(p => p.getHTMLElement())
    // Only when the panes themselves changed: observing calls back at once, every time.
    if (panes.length !== this.watched.length || panes.some((el, i) => el !== this.watched[i])) {
      this.watched = panes
      this.ro.disconnect()
      for (const el of panes) if (el) this.ro.observe(el)
    }
    const { bars, studies } = this.want
    const time = this.cursor ?? bars[bars.length - 1]?.time
    this.lines = !bars.length ? [] : studies.map(s => {
      const l = this.live.get(s.uid)
      const failed = this.loaded.get(s.id)
      const el = l?.pane ? panes[l.pane] : null
      return {
        uid: s.uid, label: studyLabel(s),
        top: el ? Math.round(el.getBoundingClientRect().top - host) : 0,
        error: failed instanceof Error ? failed.message : this.noRenderer ? 'did not load, reload the page' : l?.error ?? null,
        plots: (l?.values ?? []).map(v => v.id),
        values: (l?.values ?? []).slice(0, 6).flatMap(v => {
          const p = at(v.points, time)
          return p && Number.isFinite(p.value) ? [{ text: fmt(p.value), color: p.color ?? v.color }] : []
        }),
      }
    })
    for (const fn of this.subs) fn()
  }
}
