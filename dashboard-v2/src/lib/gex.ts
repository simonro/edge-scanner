import type { Alert, GexLevels } from '../types'
import { fmtVol } from './format'

/** +$685M / -$1.2B */
export const fmtGex = (v: number | null | undefined): string =>
  v == null ? '—' : `${v < 0 ? '-' : '+'}$${fmtVol(Math.abs(v))}`

/** Tile and bar size: +685M */
export const fmtGexShort = (v: number): string => {
  const a = Math.abs(v), s = v < 0 ? '-' : '+'
  return a >= 1e9 ? `${s}${(a / 1e9).toFixed(1)}B` : a >= 1e6 ? `${s}${(a / 1e6).toFixed(0)}M` : `${s}${(a / 1e3).toFixed(0)}K`
}

export const regimeName = (g: GexLevels): string =>
  g.regime === 'pos' ? (g.flip == null ? 'Positive GEX' : 'Above the flip') : (g.flip == null ? 'Negative GEX' : 'Below the flip')

export interface Room { wall: 'call wall' | 'put wall'; price: number; pct: number; past: boolean }

/** How far the trade can go before the next wall: longs run into the call wall,
 *  shorts into the put wall, and an alert without a side is read from the regime. */
export function roomToWall(g: GexLevels, price: number, dir: Alert['direction']): Room | null {
  const up = dir === 'long' || (dir === 'neutral' && g.regime === 'pos')
  const w = up ? g.call_wall : g.put_wall
  if (w == null || !(price > 0)) return null
  const pct = (w / price - 1) * 100
  return { wall: up ? 'call wall' : 'put wall', price: w, pct: Math.abs(pct), past: up ? pct <= 0 : pct >= 0 }
}
