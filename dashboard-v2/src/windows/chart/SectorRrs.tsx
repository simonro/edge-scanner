// Custom: Real Relative Strength boxes vs SPY for the ticker, its sector ETF and its industry ETF.
// Daily chart  -> 1M and 5D RRS, same math as Dale's scans.py (_rs_rrs):
//                 move / Wilder ATR(n)  -  SPY move / SPY Wilder ATR(n), n = 21 / 5.
// Intraday     -> Roll RRS only: RealDayTrading's rolling RRS (u/WorkPiece, concept u/HSeldon2020),
//                 12 regular-hours 5m bars = last hour, ATR from the previous bars.
// Sector + industry ETF per symbol come from data\rrs_map.json, built by
// scripts\build_rrs_map.py (no live Yahoo or Schwab lookups). Rebuild the dashboard
// after re-running that script.
import { useMemo } from 'react'
import type { Bar } from '../../types'
import { api } from '../../lib/api'
import { etDate, isExtended } from '../../lib/time'
import { usePoll } from '../../lib/usePoll'
import rrsMap from '../../../../data/rrs_map.json'

const BENCH = 'SPY'
const SLOW = 21          // "1-Mth RRS"
const FAST = 5           // "RS Thrust"
const ROLL = 12          // 12 x 5m = last hour

const C_UP = '#39FF00', C_DOWN = '#FF8C00', C_NA = '#999999'

const MAP = (rrsMap as { symbols: Record<string, { sector: string | null; industry: string | null }> }).symbols

const num = (x: number) => Number.isFinite(x)

/** True range of bar i (classic: needs the previous close; first bar = high - low). */
function trueRange(b: Bar[], i: number): number {
  if (i === 0) return b[0].h - b[0].l
  const pc = b[i - 1].c
  return Math.max(b[i].h - b[i].l, Math.abs(b[i].h - pc), Math.abs(b[i].l - pc))
}

/** Wilder ATR series (alpha = 1/n, seeded with the first TR, like pandas ewm(adjust=False)). */
function wilderAtr(b: Bar[], n: number): number[] {
  const out: number[] = []
  let a = NaN
  for (let i = 0; i < b.length; i++) {
    const tr = trueRange(b, i)
    a = i === 0 ? tr : a + (tr - a) / n
    out.push(i >= n - 1 ? a : NaN)
  }
  return out
}

/** Keep only bars whose key exists in every series, in the same order. */
function align(series: Bar[][], key: (b: Bar) => string): Bar[][] {
  const sets = series.map(s => new Set(s.map(key)))
  const common = (k: string) => sets.every(st => st.has(k))
  return series.map(s => s.filter(b => common(key(b))))
}

/** scans.py RRS at the last bar: move/ATR(n) of the ETF minus the same for SPY. */
function dailyRrs(etf: Bar[], spy: Bar[], n: number): number {
  const [e, s] = align([etf, spy], b => etDate(b.t))
  const i = e.length - 1
  if (i < n) return NaN
  const ea = wilderAtr(e, n)[i], sa = wilderAtr(s, n)[i]
  return (e[i].c - e[i - n].c) / ea - (s[i].c - s[i - n].c) / sa
}

/** RDT rolling RRS at the last 5m bar (ATR from the bars before it, like the thinkScript). */
function rollRrs(etf: Bar[], spy: Bar[], n: number): number {
  const [e, s] = align([etf, spy], b => String(new Date(b.t).getTime()))
  const i = e.length - 1
  if (i < n + 1) return NaN
  const ea = wilderAtr(e, n)[i - 1], sa = wilderAtr(s, n)[i - 1]
  const power = (s[i].c - s[i - n].c) / sa
  return ((e[i].c - e[i - n].c) - power * ea) / ea
}

type Pair = { d1: Bar[]; rth5: Bar[] }

async function load(sym: string): Promise<Pair> {
  const [d1, m5] = await Promise.all([api.bars(sym, '1day'), api.bars(sym, '5min')])
  return { d1, rth5: m5.filter(b => !isExtended(b.t)) }
}

export function SectorRrs({ symbol, daily, top }: {
  symbol: string | null | undefined
  daily: boolean          // daily chart -> 1M / 5D; intraday chart -> Roll
  top: number
}) {
  const row = symbol ? MAP[symbol.toUpperCase()] : undefined
  const rawSector = row?.sector ?? null
  const rawIndustry = row?.industry ?? null
  const isStock = !!row
  // Never compare a symbol with itself (e.g. XLK's own chart).
  const sectorEtf = rawSector && rawSector !== symbol ? rawSector : null
  const industryEtf = rawIndustry && rawIndustry !== symbol ? rawIndustry : null
  const on = !!symbol && symbol !== BENCH
  const key = `${symbol}|${sectorEtf}|${industryEtf}`

  const { data } = usePoll(async () => {
    if (!on || !symbol) return null
    const [spy, tic, sec, ind] = await Promise.all([
      load(BENCH), load(symbol),
      sectorEtf ? load(sectorEtf) : Promise.resolve(null),
      industryEtf ? load(industryEtf) : Promise.resolve(null),
    ])
    return { key, spy, tic, sec, ind }
  }, 10_000, on, [symbol, sectorEtf, industryEtf])

  const vals = useMemo(() => {
    if (!data || data.key !== key) return null
    const calc = (p: Pair | null) => {
      if (!p) return null
      return daily
        ? { a: dailyRrs(p.d1, data.spy.d1, SLOW), b: dailyRrs(p.d1, data.spy.d1, FAST) }
        : { a: rollRrs(p.rth5, data.spy.rth5, ROLL), b: NaN }
    }
    return { tic: calc(data.tic), sec: calc(data.sec), ind: calc(data.ind) }
  }, [data, key, daily])

  if (!on || !symbol || !vals) return null
  const chip = (k: string, text: string, v: number | null) => {
    const bg = v === null || !num(v) ? C_NA : v >= 0 ? C_UP : C_DOWN
    const shown = v === null ? '' : num(v) ? ` ${v > 0 ? '+' : ''}${v.toFixed(2)}` : ' –'
    return <span key={k} style={{ background: bg, color: '#000', fontWeight: 600, padding: '1px 4px', whiteSpace: 'nowrap' }}>{text}{shown}</span>
  }
  const boxes = (id: string, name: string, v: { a: number; b: number } | null) => daily
    ? [chip(id + 'a', `${name} 1M`, v?.a ?? NaN), chip(id + 'b', `${name} 5D`, v?.b ?? NaN)]
    : [chip(id + 'r', `${name} Roll`, v?.a ?? NaN)]
  return (
    <div className="wf-nodrag" style={{ position: 'absolute', top, left: 6, zIndex: 3, display: 'flex', flexWrap: 'wrap', gap: 2, fontSize: 10, lineHeight: '14px', pointerEvents: 'none' }}>
      {boxes('t', symbol, vals.tic)}
      {sectorEtf && boxes('s', sectorEtf, vals.sec)}
      {industryEtf ? boxes('i', industryEtf, vals.ind) : isStock && !rawIndustry && chip('in', 'No ind. ETF', null)}
    </div>
  )
}
