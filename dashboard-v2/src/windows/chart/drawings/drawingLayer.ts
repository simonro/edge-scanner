import type { IChartApi, ISeriesApi, ITimeScaleApi, Logical, Time } from 'lightweight-charts'
import type { ChartTimeframe } from '../../../types'
import type { Coords, Drawing, DrawingKind, DrawingManager, DrawingStyle } from 'lightweight-charts-drawing'
import { diffDrawings, useDrawings } from '../../../stores/drawingsStore'
import type { StudyBar } from '../studies/studyLayer'
import { BarAxis } from './barAxis'
import { DrawingBars } from './drawingBars'

export interface DrawingView {
  tool: DrawingKind | null
  selected: readonly Drawing[]
  shown: boolean
  keep: boolean
  /** the text box over the chart, while a note is written */
  editing: { id: string; x: number; y: number; text: string } | null
}

/** Every chart's layer. One selection and one armed tool for the whole page: Delete
 *  must only ever reach the chart that was clicked last. */
const layers = new Set<DrawingLayer>()
let active: symbol | null = null
let pressed = false
const release = () => { pressed = false }
window.addEventListener('pointerdown', () => { pressed = true }, true)
window.addEventListener('pointerup', release, true)
window.addEventListener('pointercancel', release, true)
window.addEventListener('blur', release)
// Before the store's own pagehide handler, which sends what is not saved yet.
window.addEventListener('pagehide', () => { for (const l of layers) l.commit() }, true)

type Pack = typeof import('lightweight-charts-drawing')
let pack: Promise<Pack> | null = null
function loadPack(): Promise<Pack> {
  pack ??= import('lightweight-charts-drawing').then(m => {
    // The position tool's shares and dollars come from a made-up $1,000 account. Show
    // only what the chart knows: the distance to target and stop, and the ratio.
    const stats = { qty: false, tpAmount: false, slAmount: false, openClosePL: false, tpTickOffset: false, slTickOffset: false }
    const own = new Map((['long-position', 'short-position'] as const).map(k => [k as string, { ...m.defaultStyleFor(k), positionStats: stats }]))
    m.setDefaultStyleOverride(kind => own.get(kind))
    return m
  }, (e: unknown) => { pack = null; throw e })
  return pack
}

const typing = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))

/** What this file uses of the manager's own fields. */
interface Inner {
  coords: Pick<Coords, 'timeToX' | 'xToTime' | 'timeToBarIndex' | 'barIndexToTime' | 'priceToY' | 'bars'>
  list: Drawing[]
  shown(d: Drawing): boolean
  scenes(w: number, h: number): unknown
  previewScene(...a: unknown[]): unknown
  axisViews(): unknown
  hitTopmost(...a: unknown[]): { drawing: Drawing; pts: unknown[] } | null
}

/** A line that runs on past its points, with both of them far off the same side of the
 *  chart: the same line through two points just off that side. Any other drawing as it is. */
function nearer(d: Drawing, c: Inner['coords'], scale: ITimeScaleApi<Time>, w: number): Drawing {
  const [a, b] = d.points
  const runsOn = d.kind === 'ray' || d.kind === 'extended-line' || ((d.kind === 'trend-line' || d.kind === 'arrow') && (d.style.extendLeft || d.style.extendRight))
  if (!runsOn || !a || !b) return d
  const ax = c.timeToX(a.time), bx = c.timeToX(b.time), i = c.timeToBarIndex(a.time), j = c.timeToBarIndex(b.time)
  if (ax == null || bx == null || i == null || j == null || i === j) return d
  const left = Math.max(ax, bx) < -w
  if (!left && Math.min(ax, bx) < 2 * w) return d
  const side = scale.coordinateToLogical(left ? 0 : w)
  if (side == null) return d
  // Far enough out that a press at the chart's edge never takes hold of one of them.
  const gap = Math.ceil(60 / scale.options().barSpacing) + 1
  const edge = left ? Math.floor(side) - gap : Math.ceil(side) + gap, far = edge + (left ? -20 : 20)
  const [p, q] = (i < j) === left ? [far, edge] : [edge, far]          // same direction as before
  const at = (k: number) => ({ time: c.barIndexToTime(k), price: a.price + (b.price - a.price) * (k - i) / (j - i) })
  const pa = at(p), pb = at(q)
  return pa.time == null || pb.time == null ? d : { ...d, points: [pa, pb] } as Drawing
}

/** Connects one chart to its symbol's drawings. The package draws them and handles the
 *  mouse; this decides what belongs to the symbol, saves it and keeps charts in step. */
export class DrawingLayer {
  private key = Symbol('chart')
  private chart: IChartApi
  private candles: ISeriesApi<'Candlestick'>
  /** the chart window's element: a click outside it drops the selection */
  private root: HTMLElement
  private manager: DrawingManager | null = null
  private symbol: string | null = null
  private bars: StudyBar[] = []
  private counted = new DrawingBars([])
  private intraday = true
  /** places times that have no bar; null on weekly bars, which are evenly spaced anyway */
  private axis: BarAxis | null = null
  private magnet = false
  /** the list the manager was last given, or last handed in */
  private base: readonly Drawing[] = []
  private loading = false
  private dirty = false
  /** a color is being picked until this time: many changes, one undo step */
  private picking = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private gone = false
  private view: DrawingView = { tool: null, selected: [], shown: true, keep: false, editing: null }
  private subs = new Set<() => void>()
  private off: (() => void)[] = []

  constructor(chart: IChartApi, candles: ISeriesApi<'Candlestick'>, root: HTMLElement) {
    this.chart = chart
    this.candles = candles
    this.root = root
    layers.add(this)
    window.addEventListener('pointerdown', this.onPress, true)
    window.addEventListener('keydown', this.onKey)
    window.addEventListener('focus', this.onFocus)
    this.off.push(useDrawings.subscribe(() => this.pull()))
    void loadPack().then(m => { if (!this.gone) this.start(m.DrawingManager) },
      () => useDrawings.setState({ error: 'The drawing tools did not load: reload the page' }))
  }

  subscribe = (fn: () => void) => { this.subs.add(fn); return () => { this.subs.delete(fn) } }
  getView = () => this.view

  private set(p: Partial<DrawingView>) {
    this.view = { ...this.view, ...p }
    for (const fn of this.subs) fn()
  }

  private start(Manager: typeof DrawingManager) {
    const m = new Manager(this.chart, this.candles, {
      // The volume tools (anchored VWAP, volume profile) need volume, which candles do not carry.
      bars: () => this.bars as unknown as { time: Time; open: number; high: number; low: number; close: number; volume: number }[],
      magnet: this.magnet ? 'weak' : 'off',
      timeInfo: () => ({ timeZone: 'UTC', intraday: this.intraday }),   // chart times are already ET
      dragToPlace: true,
      // Labels are measured in the page's font, so they have to be drawn in it to fit their box.
      fontFamily: getComputedStyle(document.body).fontFamily,
    })
    this.manager = m
    this.useAxis(m)
    m.on('change', () => { if (!this.loading) { this.dirty = true; this.later() } })
    m.on('tool', tool => {
      if (tool) for (const l of layers) if (l !== this) l.arm(null)
      this.set({ tool })
    })
    m.on('selection', ids => {
      if (ids.length) for (const l of layers) if (l !== this) l.manager?.select([])
      this.showSelection()
    })
    m.on('update', () => this.showSelection())
    m.on('visibility', shown => this.set({ shown }))
    m.on('textEdit', (d, p) => {
      const open = () => { if (!this.gone && m.get(d.id)) this.set({ editing: { id: d.id, x: p.x, y: p.y, text: d.text ?? '' } }) }
      // It comes on the press. Opened then, the rest of the click takes the focus and closes it again.
      if (pressed) window.addEventListener('pointerup', () => setTimeout(open), { once: true })
      else open()
    })
    this.pull()
  }

  /** The package (0.12.2, pinned) has places for such an axis but no option to hand one in,
   *  so this reaches into the manager. After an update of the package, check a daily ray on 5m. */
  private useAxis(m: DrawingManager) {
    const inner = m as unknown as Inner
    const c = inner.coords
    const { timeToX, xToTime, timeToBarIndex, barIndexToTime } = c
    const scale = this.chart.timeScale()
    c.timeToX = t => {
      const i = typeof t === 'number' ? this.axis?.index(t) ?? null : null
      return i == null ? timeToX(t) : scale.logicalToCoordinate(i as Logical)
    }
    c.timeToBarIndex = t => (typeof t === 'number' ? this.axis?.index(t) : null) ?? timeToBarIndex(t)
    c.xToTime = x => {
      const i = scale.coordinateToLogical(x)
      return ((i == null ? null : this.axis?.time(i)) as Time | null | undefined) ?? xToTime(x)
    }
    c.barIndexToTime = i => (this.axis?.time(i) as Time | null | undefined) ?? barIndexToTime(i)

    // It also stops a ray about two chart sizes after its second point, so one from last
    // month never reached today's 5m bars. While it draws and looks for a click, such a line
    // is given two other points on itself, just outside the chart. What is saved stays.
    const withNear = <T,>(run: () => T): T => {
      const list = inner.list, w = scale.width()
      inner.list = list.map(d => nearer(d, c, scale, w))
      try { return one(run) } finally { inner.list = list }
    }
    // Each drawing counts its own bars (see DrawingBars). The package asks for a drawing's bars
    // right after it asked whether to show it, one drawing at a time.
    const { bars } = c, { shown, scenes, previewScene, axisViews, hitTopmost } = inner
    let busy = false, at: Drawing | null = null
    const one = <T,>(run: () => T): T => {
      busy = true
      try { return run() } finally { busy = false; at = null }
    }
    c.bars = () => (at ? this.counted.for(at) as unknown as ReturnType<Coords['bars']> : bars())
    inner.shown = d => { if (busy) at = d; return shown.call(m, d) }
    inner.previewScene = (...a) => { at = null; return previewScene.apply(m, a) }
    inner.axisViews = () => one(() => axisViews.call(m))
    inner.scenes = (w, h) => withNear(() => scenes.call(m, w, h))
    inner.hitTopmost = (...a) => {
      const hit = withNear(() => hitTopmost.apply(m, a))
      const own = hit && m.get(hit.drawing.id)
      if (!hit || !own || own === hit.drawing) return hit
      // A drag starts from these, so they have to be the line's own points again.
      const pts = own.points.map(p => ({ x: c.timeToX(p.time), y: c.priceToY(p.price) }))
      return pts.some(p => p.x == null || p.y == null) ? null : { ...hit, drawing: own, pts }
    }
  }

  dispose() {
    this.endText(null)
    this.commit()
    this.gone = true
    layers.delete(this)
    if (active === this.key) active = null
    window.removeEventListener('pointerdown', this.onPress, true)
    window.removeEventListener('keydown', this.onKey)
    window.removeEventListener('focus', this.onFocus)
    for (const fn of this.off) fn()
    this.manager?.destroy()
    this.manager = null
    this.subs.clear()
  }

  // ── what the chart shows ───────────────────────────────────────────────────

  setSymbol(symbol: string | null) {
    if (symbol === this.symbol) return
    // Hand in the old symbol's last edits under its own name first.
    this.endText(null)
    this.commit()
    this.manager?.cancelPending()
    this.symbol = symbol
    this.pull()
    if (symbol) void useDrawings.getState().load(symbol)
  }
  setBars(bars: StudyBar[], tf: ChartTimeframe) {
    this.bars = bars
    this.counted = new DrawingBars(bars)
    this.intraday = tf !== '1D' && tf !== '1W'
    this.axis = tf === '1W' ? null : new BarAxis(bars)
    this.manager?.redraw()
  }
  setMagnet(on: boolean) { this.magnet = on; this.manager?.setMagnet(on ? 'weak' : 'off') }

  // ── toolbar ────────────────────────────────────────────────────────────────

  arm(tool: DrawingKind | null) {
    if (!this.manager || (tool && !this.symbol) || this.manager.tool() === tool) return
    if (tool) active = this.key
    this.manager.setTool(tool)
  }
  setKeep(keep: boolean) { this.manager?.setStayInDrawingMode(keep); this.set({ keep }) }
  setShown(shown: boolean) { this.manager?.setDrawingsVisible(shown) }
  undo() { this.step('undo') }
  redo() { this.step('redo') }
  private step(which: 'undo' | 'redo') { this.commit(); if (this.symbol) useDrawings.getState()[which](this.symbol) }
  removeSelected() { for (const id of [...(this.manager?.selection() ?? [])]) this.manager?.remove(id); this.commit() }
  removeAll() { this.manager?.clear(); this.commit() }

  /** Change the selected drawings. A new color also replaces the old one where the
   *  tool repeats it (fill, label), and nothing else. */
  restyle(p: Partial<Pick<DrawingStyle, 'color' | 'width' | 'lineStyle'>>) {
    const m = this.manager
    if (!m) return
    for (const id of m.selection()) {
      const d = m.get(id)
      if (!d) continue
      const style = { ...d.style, ...p }
      if (p.color) for (const [k, v] of Object.entries(d.style)) if (v === d.style.color) (style as Record<string, unknown>)[k] = p.color
      m.update({ ...d, style })
    }
    this.picking = p.color ? Date.now() + 700 : 0
  }
  editText() {
    const d = this.view.selected[0]
    const p = d?.points[0]
    if (p) this.set({ editing: { id: d.id, text: d.text ?? '', x: this.chart.timeScale().timeToCoordinate(p.time) ?? 12, y: this.candles.priceToCoordinate(p.price) ?? 40 } })
  }
  /** Close the text box. null = cancelled. A note without text is dropped. */
  endText(text: string | null) {
    const e = this.view.editing
    if (!e) return
    this.set({ editing: null })
    const d = this.manager?.get(e.id)
    if (!d) return
    const next = (text ?? d.text ?? '').trim()
    if (!next) this.manager?.remove(d.id)
    else if (next !== d.text) this.manager?.update({ ...d, text: next })
  }

  // ── saving and sharing ─────────────────────────────────────────────────────

  private later() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (pressed || this.view.editing || Date.now() < this.picking) this.later()          // one drag, one note or one color is one undo step
      else this.commit()
    }, 120)
  }
  commit() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    if (!this.dirty || !this.manager || !this.symbol) return
    this.dirty = false
    const now = this.manager.drawings()
    const c = diffDrawings(this.base, now)
    this.base = now
    useDrawings.getState().change(this.symbol, c)
    this.pull()
  }
  /** Show the symbol's list, unless the user is in the middle of something. */
  private pull() {
    const m = this.manager
    if (!m) return
    const list = (this.symbol && useDrawings.getState().books[this.symbol]?.list) || []
    if (list === this.base || this.dirty) return
    const c = diffDrawings(this.base, list)
    this.base = list
    if (!c.upsert.length && !c.remove.length) return
    const selected = m.selection()
    this.loading = true
    try { m.importJSON(list) } finally { this.loading = false }
    if (selected.length) m.select(selected)
  }
  private showSelection() {
    const m = this.manager
    if (m) this.set({ selected: m.selection().flatMap(id => m.get(id) ?? []) })
  }

  // ── page events ────────────────────────────────────────────────────────────

  private onPress = (e: PointerEvent) => {
    const t = e.target as Node | null
    if (t && this.root.contains(t)) active = this.key
    else { if (active === this.key) active = null; if (this.view.selected.length) this.manager?.select([]) }
  }
  private onKey = (e: KeyboardEvent) => {
    if (active !== this.key || !(e.ctrlKey || e.metaKey) || e.altKey || typing(e.target)) return
    const k = e.key.toLowerCase()
    if (k === 'z' && !e.shiftKey) this.undo()
    else if (k === 'y' || (k === 'z' && e.shiftKey)) this.redo()
    else return
    e.preventDefault()
  }
  /** Another tab may have drawn meanwhile. */
  private onFocus = () => { if (this.symbol) void useDrawings.getState().load(this.symbol) }
}
