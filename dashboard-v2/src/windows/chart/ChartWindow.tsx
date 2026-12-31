import { useEffect, useMemo, useRef, useState } from 'react'
import {
  createChart, createSeriesMarkers, CandlestickSeries, HistogramSeries, LineSeries, ColorType, CrosshairMode, LineStyle,
  type IChartApi, type ISeriesApi, type ISeriesMarkersPluginApi, type IPriceLine, type SeriesMarker, type Time, type UTCTimestamp,
} from 'lightweight-charts'
import type { Bar, ChartConfig, ChartOptions, ChartStudy, ChartTimeframe } from '../../types'
import { api } from '../../lib/api'
import { toSecET, isExtended, etDate } from '../../lib/time'
import { calcEMA, calcSessionVWAP, calcSMA, pmHighLow, priorDayHL, type Pt } from '../../lib/chartMath'
import { readChartPalette, THEME_EVENT } from '../../lib/theme'
import { useLinkedSymbol, useLinkedAlert, linkSymbol } from '../../stores/linkStore'
import { useSetups } from '../../stores/setupsStore'
import { useScreens } from '../../stores/screensStore'
import { CompanyLogo, Empty, Field, SymbolInput, Toggle } from '../../components/primitives'
import { useFundamentals } from '../../lib/useFundamentals'
import { usePoll } from '../../lib/usePoll'
import { SettingsPopup } from '../../components/SettingsPopup'
import { chartStudies, studyColor, studyInfo, studyLabel } from './studies/catalog'
import { chartContext } from './studies/context'
import { AddStudyMenu } from './studies/AddStudyMenu'
import { StudiesPanel } from './studies/StudiesPanel'
import { StudyLayer } from './studies/studyLayer'
import { StudyLegend } from './studies/StudyLegend'
import { DrawBar, DrawOverlay } from './drawings/DrawBar'
import { DrawingLayer } from './drawings/drawingLayer'
import { SessionShade } from './sessionShade'

const TF_API: Record<ChartTimeframe, string> = {
  '1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min', '1H': '1hour', '4H': '4hour', '1D': '1day', '1W': '1week',
}
const TFS: ChartTimeframe[] = ['1m', '5m', '15m', '30m', '1H', '4H', '1D', '1W']
/** Frames drawn per session: VWAP, extended-hours toggle and PD / PM levels apply. */
const SESSION_TFS: ChartTimeframe[] = ['1m', '5m', '15m', '30m', '1H']
// Daily bars per symbol, for the prior day levels and the studies. Asked for again after 15
// minutes and on a new day: yesterday's bar was still forming when it was loaded yesterday.
const dailyCache = new Map<string, { t: number; day: string; bars: Promise<Bar[]> }>()
function getDaily(symbol: string): Promise<Bar[]> {
  const hit = dailyCache.get(symbol), day = etDate(new Date())
  if (hit && hit.day === day && Date.now() - hit.t < 900_000) return hit.bars
  const bars = api.bars(symbol, '1day')
  const mine = { t: Date.now(), day, bars }
  dailyCache.set(symbol, mine)
  bars.catch(() => { if (dailyCache.get(symbol) === mine) dailyCache.delete(symbol) })
  return bars
}

type Line = ISeriesApi<'Line'>
interface Refs {
  chart: IChartApi
  candles: ISeriesApi<'Candlestick'>
  markers: ISeriesMarkersPluginApi<Time>
  volume: ISeriesApi<'Histogram'>
  lines: Partial<Record<'vwap' | 'ema9' | 'ema21' | 'sma50' | 'sma100' | 'sma200', Line>>
  priceLines: IPriceLine[]
  shade: SessionShade
  layer: StudyLayer
  drawings: DrawingLayer
}

const ts = (t: string) => toSecET(t) as UTCTimestamp
const plainBar = (b: Bar) => ({ time: ts(b.t), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v })
const timeBar = (b: Bar) => (b.parts ? { ...plainBar(b), parts: b.parts.map(plainBar) } : plainBar(b))

export function ChartWindow({ win }: { win: ChartConfig }) {
  const symbol = useLinkedSymbol(win, win.symbol)
  const selAlert = useLinkedAlert(win, symbol)
  const rootRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const refs = useRef<Refs | null>(null)
  const fitKeyRef = useRef<string>('')
  const hadDataRef = useRef(false)
  const heightsRef = useRef<(h: Record<string, number>) => void>(() => undefined)
  const [layers, setLayers] = useState<{ studies: StudyLayer; drawings: DrawingLayer } | null>(null)
  const [theme, setTheme] = useState(0)
  const [adding, setAdding] = useState<DOMRect | null>(null)
  const [menu, setMenu] = useState<{ anchor: DOMRect; study: string | null } | null>(null)
  const [dailyFor, setDailyFor] = useState<{ sym: string; bars: Bar[] } | null>(null)
  const daily = useMemo<Bar[]>(() => (symbol && dailyFor?.sym === symbol ? dailyFor.bars : []), [dailyFor, symbol])
  const fund = useFundamentals(symbol)
  const tf: ChartTimeframe = TFS.includes(win.timeframe) ? win.timeframe : '5m'
  const session = SESSION_TFS.includes(tf)          // VWAP / EXT / PD / PM make sense
  const pollMs = session ? 30_000 : 120_000

  // Every response carries the symbol and frame it was fetched for. usePoll keeps
  // its last result when the symbol changes, so without the key a slow fetch left
  // the old stock's candles under the new stock's name. Only a matching response
  // is drawn; until it arrives the chart is empty and says it is loading.
  // Without extended hours the 1H bars count from the open: the clock's 09:00 bar is half
  // premarket, and leaving it out hid the first half hour of trading.
  const frame = tf === '1H' && !win.extended ? '1hour?align=session' : TF_API[tf]
  const dataKey = `${symbol}|${frame}`
  const goodRef = useRef<{ key: string; bars: Bar[] } | null>(null)
  const { data: resp } = usePoll(
    async (): Promise<{ key: string; bars: Bar[]; error: string | null }> => {
      const key = `${symbol}|${frame}`
      if (!symbol) return { key, bars: [], error: null }
      try {
        return { key, bars: await api.bars(symbol, frame), error: null }
      } catch (e) {
        // Keep what is on the chart: one failed update must not blank it and lose the zoom.
        const old = goodRef.current
        return { key, bars: old?.key === key ? old.bars : [], error: e instanceof Error ? e.message : String(e) }
      }
    },
    pollMs, !!symbol, [symbol, frame],
  )
  useEffect(() => { if (resp && !resp.error) goodRef.current = resp }, [resp])
  const current = resp?.key === dataKey ? resp : null
  const bars = current?.bars ?? null
  const error = current?.error ?? null

  // Asked with every update; getDaily answers from its cache until the bars are old. When a
  // request fails the last ones stay, and the next update asks again.
  useEffect(() => {
    if (!symbol) return
    let alive = true
    const sym = symbol
    getDaily(sym).then(b => { if (alive) setDailyFor(old => (old?.sym === sym && old.bars === b ? old : { sym, bars: b })) }, () => undefined)
    return () => { alive = false }
  }, [symbol, resp])

  // create the chart ONCE per mount; everything else is applyOptions/setData
  useEffect(() => {
    const host = hostRef.current, root = rootRef.current
    if (!host || !root) return
    const pal = readChartPalette()
    const chart = createChart(host, {
      layout: { background: { type: ColorType.Solid, color: pal.bg }, textColor: pal.text, fontSize: 10, fontFamily: 'Roboto Mono, ui-monospace, monospace', panes: { separatorColor: pal.border, separatorHoverColor: pal.grid } },
      grid: { vertLines: { color: pal.grid }, horzLines: { color: pal.grid } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: pal.border, scaleMargins: { top: 0.06, bottom: 0.22 } },
      timeScale: { borderColor: pal.border, timeVisible: true, secondsVisible: false, rightOffset: 3 },
      handleScroll: true, handleScale: true,
      // v5 lifts the hovered series by default, which draws candles over VWAP and the averages.
      hoveredSeriesOnTop: false,
    })
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: pal.up, downColor: pal.down, borderUpColor: pal.up, borderDownColor: pal.down, wickUpColor: pal.up, wickDownColor: pal.down,
    })
    const volume = chart.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false })
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } })
    const shade = new SessionShade(chart)
    const layer = new StudyLayer(chart, candles, h => heightsRef.current(h), shade.cover)
    const drawings = new DrawingLayer(chart, candles, root)
    refs.current = { chart, candles, markers: createSeriesMarkers(candles), volume, lines: {}, priceLines: [], shade, layer, drawings }
    setLayers({ studies: layer, drawings })

    const ro = new ResizeObserver(entries => {
      const r = entries[0]?.contentRect
      if (r && r.width > 0 && r.height > 0) chart.applyOptions({ width: Math.floor(r.width), height: Math.floor(r.height) })
    })
    ro.observe(host)

    const onTheme = () => {
      const p = readChartPalette()
      chart.applyOptions({ layout: { background: { type: ColorType.Solid, color: p.bg }, textColor: p.text, panes: { separatorColor: p.border, separatorHoverColor: p.grid } }, grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } }, rightPriceScale: { borderColor: p.border }, timeScale: { borderColor: p.border } })
      candles.applyOptions({ upColor: p.up, downColor: p.down, borderUpColor: p.up, borderDownColor: p.down, wickUpColor: p.up, wickDownColor: p.down })
      const L = refs.current?.lines
      L?.vwap?.applyOptions({ color: p.vwap }); L?.ema9?.applyOptions({ color: p.ema9 }); L?.ema21?.applyOptions({ color: p.ema21 })
      L?.sma50?.applyOptions({ color: p.sma50 }); L?.sma100?.applyOptions({ color: p.sma100 }); L?.sma200?.applyOptions({ color: p.sma200 })
      setTheme(n => n + 1)
    }
    window.addEventListener(THEME_EVENT, onTheme)
    return () => { window.removeEventListener(THEME_EVENT, onTheme); ro.disconnect(); setLayers(null); drawings.dispose(); layer.dispose(); chart.remove(); refs.current = null }
  }, [])

  // data + overlays
  const visibleBars = useMemo(() => {
    if (!bars) return []
    const sorted = bars.slice().sort((a, b) => toSecET(a.t) - toSecET(b.t))
    return session && !win.extended ? sorted.filter(b => !isExtended(b.t)) : sorted
  }, [bars, session, win.extended])
  // Chart times once per bar: the ET conversion is slow, and candles, volume and studies all need them.
  const timed = useMemo(() => visibleBars.map(timeBar), [visibleBars])
  const days = useMemo(() => daily.map(timeBar), [daily])

  const studies = useMemo(() => chartStudies({ studies: win.studies, overlays: win.overlays }), [win.studies, win.overlays])
  const overlays = useMemo(() => new Set(studies.flatMap(s => (s.on ? studyInfo(s.id).preset?.key ?? [] : []))), [studies])

  useEffect(() => {
    const r = refs.current
    if (!r) return
    const pal = readChartPalette()

    r.chart.timeScale().applyOptions({ timeVisible: tf !== '1D' && tf !== '1W' })
    r.candles.setData(timed)
    r.shade.set(timed, tf, { pre: pal.pre, post: pal.post })
    r.volume.setData(overlays.has('volume') ? timed.map(b => ({ time: b.time, value: b.volume, color: b.close >= b.open ? pal.upSoft : pal.downSoft })) : [])
    r.volume.applyOptions({ visible: overlays.has('volume') })

    const line = (key: keyof Refs['lines'], color: string, width: 1 | 2 = 1, style = LineStyle.Solid, title = ''): Line => {
      let s = r.lines[key]
      if (!s) {
        s = r.chart.addSeries(LineSeries, {
          color, lineWidth: width, lineStyle: style, title,
          lastValueVisible: !!title, priceLineVisible: false, crosshairMarkerVisible: false,
        })
        r.lines[key] = s
      }
      return s
    }
    const setLine = (key: keyof Refs['lines'], on: boolean, color: string, data: () => Pt[], width: 1 | 2 = 1, style = LineStyle.Solid, title = '') => {
      const s = line(key, color, width, style, title)
      s.applyOptions({ visible: on, color })
      s.setData(on ? data().map(p => ({ time: p.time as UTCTimestamp, value: p.value })) : [])
    }
    // VWAP is the level the engine gates on: solid, 2px, labelled on the axis, restarts each day.
    setLine('vwap', overlays.has('vwap') && session, pal.vwap, () => calcSessionVWAP(visibleBars, toSecET), 2, LineStyle.Solid, 'VWAP')
    setLine('ema9', overlays.has('ema9'), pal.ema9, () => calcEMA(visibleBars, 9, toSecET), 1, LineStyle.Solid, '9')
    setLine('ema21', overlays.has('ema21'), pal.ema21, () => calcEMA(visibleBars, 21, toSecET), 1, LineStyle.Solid, '21')
    // SMAs are period-based on the chart's own bars (SMA200 on 5m = 200 five-minute
    // bars, on 1D = 200 sessions), so intraday frames carry several days of history.
    setLine('sma50', overlays.has('sma50'), pal.sma50, () => calcSMA(visibleBars, 50, toSecET), 1, LineStyle.Solid, '50')
    setLine('sma100', overlays.has('sma100'), pal.sma100, () => calcSMA(visibleBars, 100, toSecET), 1, LineStyle.Solid, '100')
    setLine('sma200', overlays.has('sma200'), pal.sma200, () => calcSMA(visibleBars, 200, toSecET), 2, LineStyle.Solid, '200')

    for (const pl of r.priceLines) r.candles.removePriceLine(pl)
    r.priceLines = []
    const addLevel = (price: number | null | undefined, title: string, color: string, style = LineStyle.Dotted) => {
      if (price == null || !isFinite(price)) return
      r.priceLines.push(r.candles.createPriceLine({ price, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title }))
    }
    if (session) {
      const today = visibleBars.length ? etDate(visibleBars[visibleBars.length - 1].t) : etDate(new Date())
      if (overlays.has('pdHL')) {
        const pd = priorDayHL(daily, today)
        addLevel(pd?.high, 'PDH', pal.pd); addLevel(pd?.low, 'PDL', pal.pd); addLevel(pd?.close, 'PDC', pal.pd, LineStyle.SparseDotted)
      }
      if (overlays.has('pmHL') && bars) {
        const pm = pmHighLow(bars.filter(b => etDate(b.t) === today))
        addLevel(pm?.high, 'PMH', pal.pm); addLevel(pm?.low, 'PML', pal.pm)
      }
    }
    // The alert selected in a linked Scanner window: an arrow on the bar that
    // contains it (the 1-minute alert bar, or the 5m / daily bar holding it).
    const markers: SeriesMarker<Time>[] = []
    if (selAlert && visibleBars.length) {
      const at = toSecET(selAlert.timestamp)
      let bar: number | null = null
      for (const b of visibleBars) { const t = toSecET(b.t); if (t <= at) bar = t; else break }
      if (bar != null) {
        // Three cases: a neutral alert (volume spike, RVOL cross) has no side,
        // so it gets a dot, never a down arrow.
        const long = selAlert.direction === 'long'
        const short = selAlert.direction === 'short'
        const name = selAlert.setup_label || (selAlert.setup ? useSetups.getState().label(selAlert.setup) : '') || 'alert'
        markers.push({ time: bar as UTCTimestamp, position: long ? 'belowBar' : 'aboveBar', shape: long ? 'arrowUp' : short ? 'arrowDown' : 'circle', color: pal.accent, text: name })
      }
    }
    r.markers.setMarkers(markers)

    // Fit only when a fresh data set arrives (new symbol/timeframe, or the first
    // bars after an empty state). Refreshes and overlay toggles must keep the
    // user's zoom and scroll position. Session frames open on the latest
    // session (the earlier days are there for the moving averages; scroll left).
    const fitKey = `${symbol}|${tf}|${win.extended}`
    if (visibleBars.length && (fitKeyRef.current !== fitKey || !hadDataRef.current)) {
      const n = visibleBars.length
      const lastDay = etDate(visibleBars[n - 1].t)
      let firstOfDay = n - 1
      while (firstOfDay > 0 && etDate(visibleBars[firstOfDay - 1].t) === lastDay) firstOfDay--
      if (session && firstOfDay > 0) r.chart.timeScale().setVisibleLogicalRange({ from: firstOfDay - 2, to: n + 3 })
      else r.chart.timeScale().fitContent()
      // Dragging the price axis turns auto-scale off, and it stays off: the next
      // symbol's candles would be drawn off screen, at the old symbol's prices.
      r.chart.priceScale('right').applyOptions({ autoScale: true })
      fitKeyRef.current = fitKey
    }
    hadDataRef.current = visibleBars.length > 0
  }, [visibleBars, timed, bars, daily, overlays, session, symbol, tf, win.extended, selAlert, theme])

  const set = (patch: Partial<ChartOptions>) => useScreens.getState().updateWindow(win.id, patch)
  const setStudies = (next: ChartStudy[]) => set({ studies: next })
  useEffect(() => { heightsRef.current = h => setStudies(studies.map(s => (h[s.uid] ? { ...s, h: h[s.uid] } : s))) })

  useEffect(() => {
    const pal = readChartPalette()
    refs.current?.layer.sync({
      studies: studies.filter(s => s.on && !studyInfo(s.id).preset), bars: timed,
      chart: chartContext({ symbol: symbol ?? '', tf, extended: win.extended, bars: timed, daily: days, now: toSecET(new Date().toISOString()), fg: pal.text, bg: pal.bg }),
    })
  }, [studies, timed, symbol, tf, win.extended, days, theme])
  useEffect(() => { refs.current?.drawings.setBars(timed, tf) }, [timed, tf])
  useEffect(() => { refs.current?.drawings.setSymbol(symbol ?? null) }, [symbol])
  useEffect(() => { refs.current?.drawings.setMagnet(!!win.magnet) }, [win.magnet])

  const screenStudies = useScreens(s => (s.activeId ? s.screens[s.activeId]?.chartStudies : undefined))
  const saveChartDefaults = useScreens(s => s.saveChartDefaults)
  const toggleDraw = () => { if (win.drawBar) layers?.drawings.arm(null); set({ drawBar: !win.drawBar }) }
  const chipTitle = (s: ChartStudy) => {
    const { preset, name } = studyInfo(s.id)
    if (preset?.session && !session) return `${name}: only on 1m to 1H`
    const short = preset?.bars && visibleBars.length && visibleBars.length < preset.bars ? ` Needs ${preset.bars} ${tf} bars, have ${visibleBars.length}.` : ''
    return `${name}: ${s.on ? 'on' : 'off'}.${short} Its settings: the wheel, or right-click.`
  }

  return (
    <div ref={rootRef} style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="wf-toolbar wf-nodrag">
        {symbol && <CompanyLogo symbol={symbol} website={fund?.website} />}
        <SymbolInput value={symbol} small onCommit={s => linkSymbol(win, s)} />
        <div className="chart-tf">
          {TFS.map(t => <button key={t} className={tf === t ? 'on' : ''} onClick={() => set({ timeframe: t })}>{t}</button>)}
        </div>
        <button className={`chip${win.extended ? ' on' : ''}`} title="Extended hours" onClick={() => set({ extended: !win.extended })} disabled={!session}>EXT</button>
        <button className={`btn sm${adding ? ' on' : ''}`} aria-haspopup="dialog" aria-expanded={!!adding} onClick={e => setAdding(adding ? null : e.currentTarget.getBoundingClientRect())}>Indicators</button>
        <button className={`btn sm${win.drawBar ? ' on' : ''}`} aria-pressed={!!win.drawBar} onClick={toggleDraw}>Draw</button>
        <span className="flex-spacer" />
        {studies.map(s => {
          const { preset } = studyInfo(s.id), open = menu?.study === s.uid
          return (
            <span key={s.uid} className="ind-btn" style={{ ['--ind' as string]: studyColor(s) }}
              onContextMenu={e => { e.preventDefault(); setMenu({ anchor: e.currentTarget.getBoundingClientRect(), study: s.uid }) }}>
              <button className={`chip ind${s.on ? ' on' : ''}`} aria-pressed={s.on} disabled={!!preset?.session && !session} title={chipTitle(s)}
                onClick={() => setStudies(studies.map(x => (x.uid === s.uid ? { ...x, on: !x.on } : x)))}>
                {studyLabel(s)}
              </button>
              <button className="ind-gear" title={`${studyLabel(s)} settings`} aria-label={`Settings of ${studyLabel(s)}`} aria-haspopup="dialog" aria-expanded={open}
                onClick={e => setMenu(open ? null : { anchor: e.currentTarget.getBoundingClientRect(), study: s.uid })}>⚙</button>
            </span>
          )
        })}
      </div>
      {win.drawBar && <DrawBar layer={layers?.drawings ?? null} symbol={symbol ?? null} magnet={!!win.magnet} onMagnet={magnet => set({ magnet })} />}
      <div style={{ flex: 1, position: 'relative', minHeight: 0 }}>
        <div ref={hostRef} className="chart-host" />
        <StudyLegend layer={layers?.studies ?? null} onOpen={(study, anchor) => setMenu({ anchor, study })} />
        <DrawOverlay layer={layers?.drawings ?? null} />
        {!symbol && <div className="chart-msg"><Empty title="No symbol">Pick a link color or type a symbol.</Empty></div>}
        {symbol && !current && <div className="chart-loading pulse">Loading {symbol} {tf}…</div>}
        {symbol && error && (bars?.length
          ? <div className="chart-stale down">Not updating: {error}</div>
          : <div className="chart-loading down">{error}</div>)}
        {symbol && bars && bars.length === 0 && !error && <div className="chart-msg"><Empty title={`No ${tf} bars for ${symbol}`}>{session ? 'Before 04:00 ET there is nothing to draw yet.' : 'Symbol may not have history for this frame.'}</Empty></div>}
      </div>
      {adding && <AddStudyMenu studies={studies} anchor={adding} onChange={setStudies} onClose={() => setAdding(null)} onEdit={() => { setMenu({ anchor: adding, study: null }); setAdding(null) }} />}
      {menu && (
        <SettingsPopup title="Indicators" note={symbol ?? ''} anchor={menu.anchor} onClose={() => setMenu(null)}>
          <StudiesPanel studies={studies} layer={layers?.studies ?? null} onChange={setStudies} open={menu.study} onOpen={study => setMenu({ ...menu, study })}
            defaults={{ saved: JSON.stringify(screenStudies) === JSON.stringify(studies), save: () => saveChartDefaults(studies) }} />
        </SettingsPopup>
      )}
    </div>
  )
}

export function ChartSettings({ win, onChange }: { win: ChartConfig; onChange(p: Partial<ChartConfig>): void }) {
  return (
    <>
      <div className="grid2">
        <Field label="Symbol (when unlinked)"><SymbolInput value={win.symbol} onCommit={s => onChange({ symbol: s })} /></Field>
        <Field label="Timeframe">
          <div className="chart-tf">{TFS.map(tf => <button key={tf} className={win.timeframe === tf ? 'on' : ''} onClick={() => onChange({ timeframe: tf })}>{tf}</button>)}</div>
        </Field>
      </div>
      <Toggle checked={win.extended} onChange={extended => onChange({ extended })} label="Show extended hours (04:00-20:00 ET)" />
      <div className="faint">Indicators and drawing tools are on the chart: use its Indicators and Draw buttons.</div>
    </>
  )
}
