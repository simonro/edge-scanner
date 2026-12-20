// Custom: Multi-Timeframe Pruitt Pivot Matrix & Phase Shift Engine (no 2H).
// Port of Dale's thinkScript. Works on every chart timeframe: it fetches its own
// 5-minute, daily and weekly bars and builds 15m / 30m / 1H / 4H from the 5m bars
// (regular hours, buckets from 09:30 ET, like thinkorswim with extended hours off).
import { useMemo } from 'react'
import type { Bar } from '../../types'
import { api } from '../../lib/api'
import { etDate, etMinutes, isExtended } from '../../lib/time'
import { usePoll } from '../../lib/usePoll'

// Multipliers per timeframe (same defaults as the thinkScript inputs)
const MULT: Record<string, [number, number, number, number]> = {
  '5M': [2, 3, 4, 5], '15M': [2, 3, 4, 5], '30M': [2, 3, 4, 5], '1H': [2, 3, 4, 5],
  '4H': [2, 3, 4, 5], 'Daily': [2, 3, 4, 5], 'Weekly': [2, 3, 4, 5],
}
// Velocity weights (2H removed)
const WEIGHT: Record<string, number> = { '5M': 1.0, '15M': 2.0, '30M': 2.5, '1H': 2.0, '4H': 1.0 }
const PHASE_SHIFT = 4.5
const LAUNCH_ALIGN = 6
const LAUNCH_VEL = 3
// Mix mode: these timeframes use their last CLOSED bar (no mid-bar flicker);
// 1H, 4H, Daily and Weekly stay live.
const CLOSED_TFS: Record<string, number> = { '5M': 5, '15M': 15, '30M': 30 }

const C_UP = 'rgba(57,255,0,0.5)', C_DOWN = '#00FFFF', C_NEUTRAL = '#999999'
const C_VEL_IDLE = '#FFFFFF', C_VEL_HIGH = '#FFFF00'
const C_STABLE = '#999999', C_SHIFT = '#F3C500', C_LAUNCH = '#3366FF'

type State = -1 | 0 | 1

/** Pruitt stack state of the last bar of `x`. */
function evalStack(x: Bar[], m: [number, number, number, number]): State {
  const i = x.length - 1
  if (i < 0 || x.length < Math.max(...m)) return 0
  const c = x[i].c
  const diffs = [c - (c + x[i].h + x[i].l) / 3]
  for (const n of m) {
    let hh = -Infinity, ll = Infinity
    for (let j = i - n + 1; j <= i; j++) { if (x[j].h > hh) hh = x[j].h; if (x[j].l < ll) ll = x[j].l }
    diffs.push(c - (hh + ll + c) / 3)
  }
  if (diffs.every(d => d > 0)) return 1
  if (diffs.every(d => !(d > 0))) return -1
  return 0
}

/** Group regular-hours 5m bars into `minutes` buckets starting 09:30 ET each day. */
function aggregate(rth5: Bar[], minutes: number): Bar[] {
  const out: Bar[] = []
  let key = ''
  for (const b of rth5) {
    const k = `${etDate(b.t)}|${Math.floor((etMinutes(b.t) - 570) / minutes)}`
    const last = out[out.length - 1]
    if (k !== key || !last) { out.push({ ...b }); key = k }
    else { last.h = Math.max(last.h, b.h); last.l = Math.min(last.l, b.l); last.c = b.c; last.v += b.v }
  }
  return out
}

/** Intraday series built from regular-hours 5m bars. */
function intradaySeries(rth5: Bar[]): Record<string, Bar[]> {
  return { '5M': rth5, '15M': aggregate(rth5, 15), '30M': aggregate(rth5, 30), '1H': aggregate(rth5, 60), '4H': aggregate(rth5, 240) }
}

/** True when bar `b` (a `minutes` bucket from 09:30 ET) has finished. */
function isClosed(b: Bar, minutes: number): boolean {
  const now = new Date()
  if (etDate(b.t) < etDate(now)) return true
  const start = 570 + Math.floor((etMinutes(b.t) - 570) / minutes) * minutes
  const end = Math.min(start + minutes, 960)
  const g = now.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false }).split(':')
  const nowMin = (parseInt(g[0]) % 24) * 60 + parseInt(g[1])
  return nowMin >= end
}

/** Daily bars with today's developing bar built from 5m bars if the feed lacks it. */
function withToday(daily: Bar[], rth5: Bar[]): Bar[] {
  if (!rth5.length) return daily
  const today = etDate(rth5[rth5.length - 1].t)
  if (daily.length && etDate(daily[daily.length - 1].t) >= today) return daily
  const t = rth5.filter(b => etDate(b.t) === today)
  const bar = t.reduce((a, b) => ({ ...a, h: Math.max(a.h, b.h), l: Math.min(a.l, b.l), c: b.c, v: a.v + b.v }), { ...t[0] })
  return [...daily, bar]
}

const TFS = ['5M', '15M', '30M', '1H', '4H', 'Daily', 'Weekly']

export function PruittMatrix({ symbol }: { symbol: string | null | undefined }) {
  const { data } = usePoll(async () => {
    if (!symbol) return null
    const [m5, d1, w1] = await Promise.all([api.bars(symbol, '5min'), api.bars(symbol, '1day'), api.bars(symbol, '1week')])
    return { symbol, m5, d1, w1 }
  }, 10_000, !!symbol, [symbol])

  const m = useMemo(() => {
    if (!data || data.symbol !== symbol) return null
    const rth5 = data.m5.filter(b => !isExtended(b.t))
    if (rth5.length < 2) return null
    // Like thinkorswim: each timeframe's current bar is compared with that
    // timeframe's own previous bar (so a shift holds for the whole bar).
    const series = intradaySeries(rth5)
    const now: Record<string, State> = {}, prev: Record<string, State> = {}
    for (const k of Object.keys(series)) {
      let x = series[k]
      const mins = CLOSED_TFS[k]
      if (mins && x.length && !isClosed(x[x.length - 1], mins)) x = x.slice(0, -1)
      series[k] = x
      now[k] = evalStack(x, MULT[k])
      prev[k] = evalStack(series[k].slice(0, -1), MULT[k])
    }
    const states: Record<string, State> = {
      ...now,
      Daily: evalStack(withToday(data.d1, rth5), MULT.Daily),
      Weekly: evalStack(data.w1, MULT.Weekly),
    }
    let dirVel = 0
    for (const k of Object.keys(WEIGHT)) if (now[k] !== prev[k]) dirVel += now[k] * WEIGHT[k]
    const velocity = Math.abs(dirVel)
    const net = TFS.reduce((a, k) => a + states[k], 0)
    const isShift = velocity >= PHASE_SHIFT
    const isLaunch = Math.abs(net) >= LAUNCH_ALIGN && velocity >= LAUNCH_VEL
    return { states, velocity, isShift, isLaunch }
  }, [data, symbol])

  if (!m) return null
  const chip = (text: string, bg: string) => (
    <span key={text} style={{ background: bg, color: bg === C_LAUNCH ? '#FFF' : '#000', fontWeight: 600, padding: '1px 4px', whiteSpace: 'nowrap' }}>{text}</span>
  )
  const stateBg = (s: State) => (s === 1 ? C_UP : s === -1 ? C_DOWN : C_NEUTRAL)
  return (
    <div className="wf-nodrag" style={{ position: 'absolute', top: 4, left: 6, zIndex: 3, display: 'flex', flexWrap: 'wrap', gap: 2, fontSize: 10, lineHeight: '14px', pointerEvents: 'none' }}>
      {TFS.map(k => chip(k, stateBg(m.states[k])))}
      {chip(`Matrix Velocity: ${+m.velocity.toFixed(2)}`, m.isShift ? C_VEL_HIGH : C_VEL_IDLE)}
      {chip(m.isLaunch ? 'SYSTEM LAUNCH DETECTED' : m.isShift ? 'PHASE SHIFT IN PROGRESS' : 'MATRIX STABLE',
        m.isLaunch ? C_LAUNCH : m.isShift ? C_SHIFT : C_STABLE)}
    </div>
  )
}
