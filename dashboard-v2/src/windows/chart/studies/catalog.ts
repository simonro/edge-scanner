import type { ChartOptions, ChartOverlays, ChartStudy } from '../../../types'
import pack from './vendor/catalog.json'

/** The chart's own indicators, drawn by ChartWindow. Everything else comes from the pack. */
export interface Preset {
  key: keyof ChartOverlays
  /** only on frames drawn per session (1m to 1H) */
  session?: boolean
  bars?: number
}
export interface StudyInfo {
  id: string
  name: string
  /** the label of its button */
  short: string
  category: string
  /** drawn on the candles, not in a pane of its own */
  overlay: boolean
  /** any CSS color */
  color: string
  about: string
  params: { id: string; def: unknown }[]
  /** its only plot, when it is one line on the candles */
  line?: string
  preset?: Preset
}

const preset = (key: keyof ChartOverlays, name: string, short: string, token: string, about: string, more: Partial<Preset> = {}): StudyInfo =>
  ({ id: `preset:${key}`, name, short, category: 'Presets', overlay: true, color: `var(${token})`, about, params: [], preset: { key, ...more } })

export const PRESETS: StudyInfo[] = [
  preset('vwap', 'Session VWAP', 'VWAP', '--ind-vwap', 'Regular hours only, restarts every day. The VWAP the setups use, except after 13:00 on a half day, which setups still count.', { session: true }),
  preset('ema9', 'EMA 9', 'EMA9', '--ind-ema9', 'Exponential average of the last 9 closes on this timeframe.'),
  preset('ema21', 'EMA 21', 'EMA21', '--ind-ema21', 'Exponential average of the last 21 closes on this timeframe.'),
  preset('volume', 'Volume', 'Vol', '--text-dim', 'Volume bars at the bottom of the candles.'),
  preset('sma50', 'SMA 50', 'SMA50', '--ind-sma50', 'Simple average of the last 50 closes on this timeframe.', { bars: 50 }),
  preset('sma100', 'SMA 100', 'SMA100', '--ind-sma100', 'Simple average of the last 100 closes on this timeframe.', { bars: 100 }),
  preset('sma200', 'SMA 200', 'SMA200', '--ind-sma200', 'Simple average of the last 200 closes on this timeframe.', { bars: 200 }),
  preset('pdHL', 'Prior day high, low, close', 'PD', '--ind-pd', 'PDH, PDL and PDC as lines.', { session: true }),
  preset('pmHL', 'Premarket high, low', 'PM', '--ind-pm', 'PMH and PML as lines.', { session: true }),
]
export const CATALOG: StudyInfo[] = [...PRESETS, ...pack]
export const CATEGORIES: string[] = ['Presets', ...Array.from(new Set(pack.map(s => s.category))).sort()]
const BY_ID = new Map(CATALOG.map(s => [s.id, s]))

/** A study a newer version saved is unknown here: it keeps its place and says so. */
export const studyInfo = (id: string): StudyInfo =>
  BY_ID.get(id) ?? { id, name: id, short: id, category: '', overlay: true, color: 'var(--text-faint)', about: '', params: [] }

/** "EMA 21", "MACD 12 26 9": the short name with the numbers it is known by. */
export function studyLabel(s: ChartStudy): string {
  const info = studyInfo(s.id)
  return [info.short, ...info.params.map(p => String(s.inputs?.[p.id] ?? p.def))].join(' ')
}
export const studyColor = (s: ChartStudy): string => Object.values(s.colors ?? {})[0] ?? studyInfo(s.id).color

const LINE_COLORS = ['#2962ff', '#ff9800', '#26a69a', '#ab47bc', '#ef5350', '#00bcd4', '#d4b106', '#8d6e63']
/** A study as it is added. Most averages come in the same blue: the second one on a
 *  chart takes a color that is still free. */
export function newStudy(info: StudyInfo, uid: string, on: ChartStudy[]): ChartStudy {
  const used = new Set(on.map(s => studyColor(s).toLowerCase()))
  const free = info.line && used.has(info.color.toLowerCase()) ? LINE_COLORS.find(c => !used.has(c)) : undefined
  return { uid: info.preset ? info.id : uid, id: info.id, on: true, ...(free ? { colors: { [info.line!]: free } } : {}) }
}

/** The chart's indicators. A chart saved before the menu existed keeps what it was showing. */
export const chartStudies = (c: Pick<ChartOptions, 'studies' | 'overlays'>): ChartStudy[] =>
  c.studies ?? PRESETS.filter(p => c.overlays?.[p.preset!.key]).map(p => ({ uid: p.id, id: p.id, on: true }))
