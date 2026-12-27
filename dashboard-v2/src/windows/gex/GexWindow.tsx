import { useEffect, useMemo, useRef, useState } from 'react'
import type { Alert, GexConfig, GexDetail, GexLevels, GexRow } from '../../types'
import { api } from '../../lib/api'
import { usePoll } from '../../lib/usePoll'
import { fmtPct, fmtPrice } from '../../lib/format'
import { fmtTimeET } from '../../lib/time'
import { fmtGex, fmtGexShort, regimeName, roomToWall } from '../../lib/gex'
import { linkSymbol, useLinkedAlert, useLinkedSymbol } from '../../stores/linkStore'
import { useWatchlists } from '../../stores/watchlistsStore'
import { useSetups } from '../../stores/setupsStore'
import { Empty, Field, Select, SymbolInput } from '../../components/primitives'

const BAR_ROW = 19

/** The strikes worth showing: both walls, the two around the price, then the biggest. */
function pickStrikes(g: GexDetail, n: number): { k: number; gex: number }[] {
  const keep = new Set<number>()
  const add = (k: number | null | undefined) => { if (k != null && keep.size < n) keep.add(k) }
  const near = (v: number | null) => v == null ? null : g.strikes.reduce((a, s) => (Math.abs(s.k - v) < Math.abs(a - v) ? s.k : a), g.strikes[0].k)
  add(near(g.call_wall)); add(near(g.put_wall))
  if (g.price != null) for (const s of g.strikes.slice().sort((a, b) => Math.abs(a.k - g.price!) - Math.abs(b.k - g.price!)).slice(0, 2)) add(s.k)
  for (const s of g.strikes.slice().sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex))) add(s.k)
  return g.strikes.filter(s => keep.has(s.k)).sort((a, b) => b.k - a.k)
}

function Ladder({ g }: { g: GexDetail }) {
  const p = g.price
  const rows = ([['Call wall', g.call_wall, '--gex-pos'], ['Gamma flip', g.flip, '--gex-flip'], ['Put wall', g.put_wall, '--gex-neg'], ['Price now', p, '--text']] as const)
    .filter((r): r is typeof r & { 1: number } => r[1] != null).sort((a, b) => b[1] - a[1])
  return (
    <div className="gex-ladder">
      {rows.map(([name, v, color]) => (
        <div key={name} className={name === 'Price now' ? 'now' : ''}>
          <i style={{ background: `var(${color})` }} /><span style={{ flex: 1 }}>{name}</span>
          <span className="mono">{fmtPrice(v)}</span>
          <span className="mono d">{name === 'Price now' ? 'live' : p ? fmtPct((v / p - 1) * 100, 1) : ''}</span>
        </div>
      ))}
    </div>
  )
}

function Bars({ g }: { g: GexDetail }) {
  const ref = useRef<HTMLDivElement>(null)
  const [n, setN] = useState(11)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(e => setN(Math.max(7, Math.min(21, Math.floor((e[0].contentRect.height - 18) / BAR_ROW)))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const rows = useMemo(() => (g.strikes.length ? pickStrikes(g, n) : []), [g, n])
  const max = Math.max(1, ...rows.map(r => Math.abs(r.gex)))
  const now = g.price == null ? null : rows.reduce<number | null>((a, r) => (a == null || Math.abs(r.k - g.price!) < Math.abs(a - g.price!) ? r.k : a), null)
  return (
    <div ref={ref} style={{ flex: `1 0 ${18 + 7 * BAR_ROW}px`, minHeight: 0, overflow: 'hidden' }}>
      <div className="gex-bars-head"><span>Puts</span><span>Net GEX by strike</span><span>Calls</span></div>
      {rows.map(r => {
        const w = (Math.abs(r.gex) / max) * 50
        return (
          <div key={r.k} className={`gex-bar mono${r.k === now ? ' now' : ''}`}>
            <span className="k">{Number.isInteger(r.k) ? r.k : r.k.toFixed(r.k * 2 % 1 ? 2 : 1)}</span>
            <span className="t"><i style={{ width: `${w}%`, left: `${r.gex >= 0 ? 50 : 50 - w}%`, background: `var(${r.gex >= 0 ? '--gex-pos' : '--gex-neg'})` }} /></span>
            <span className="v">{fmtGexShort(r.gex)}</span>
          </div>
        )
      })}
    </div>
  )
}

function SelectedAlert({ a, g }: { a: Alert; g: GexLevels }) {
  const name = a.setup_label || (a.setup ? useSetups.getState().label(a.setup) : '') || 'Alert'
  const room = g.ok ? roomToWall(g, a.price, a.direction) : null
  return (
    <div className="gex-alert">
      <b>{name}{a.direction === 'neutral' ? '' : ` ${a.direction}`} at {fmtPrice(a.price)}</b>
      <div>
        {room && (room.past ? `Already past the ${room.wall} at ${fmtPrice(room.price)}. ` : `${room.pct.toFixed(1)}% of room to the ${room.wall} at ${fmtPrice(room.price)}. `)}
        {g.regime === 'pos' ? 'Positive GEX, so follow-through may be slower.' : g.regime === 'neg' ? 'Negative GEX, so moves may run faster.' : ''}
      </div>
    </div>
  )
}

function WatchTiles({ win, symbol }: { win: GexConfig; symbol: string | null }) {
  const lists = useWatchlists(s => s.lists)
  const order = useWatchlists(s => s.order)
  const wl = lists[win.watchlistId ?? ''] ?? lists[order[0] ?? '']
  const syms = useMemo(() => wl?.symbols ?? [], [wl])
  const { data } = usePoll(() => api.gexMany(syms), 5000, syms.length > 0, [syms.join(',')])
  if (!wl) return null
  const row = (s: string): GexRow | undefined => data?.rows[s]
  const count = (r: 'pos' | 'neg') => syms.filter(s => row(s)?.regime === r).length
  return (
    <div className="gex-watch">
      <div className="gex-watch-head">
        <b className="ellipsis">{wl.name}</b><span className="flex-spacer" />
        <span className="gex-pos">{count('pos')} positive</span><span className="gex-neg">{count('neg')} negative</span>
      </div>
      <div className="gex-tiles">
        {syms.map(s => {
          const r = row(s)
          const val = !r || r.note === 'loading' ? '…' : r.net == null ? 'n/a' : fmtGexShort(r.net)
          return (
            <button key={s} className={`gex-tile ${r?.regime ?? ''}${s === symbol ? ' sel' : ''}`} onClick={() => linkSymbol(win, s)}
              title={r?.ok ? `${s} ${fmtPrice(r.price)} · net ${fmtGex(r.net)} per 1% · flip ${fmtPrice(r.flip)}${r.source !== s ? ` · from ${r.source} options` : ''}` : r ? `${s}: ${r.note}` : s}>
              <b>{s}</b><span className={`mono ${r?.regime === 'pos' ? 'gex-pos' : r?.regime === 'neg' ? 'gex-neg' : 'faint'}`}>{val}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function GexWindow({ win }: { win: GexConfig }) {
  const symbol = useLinkedSymbol(win, win.symbol)
  const alert = useLinkedAlert(win, symbol)
  const { data, error } = usePoll(() => api.gex(symbol ?? ''), 3000, !!symbol, [symbol])
  const g = data && data.symbol === symbol ? data : null
  return (
    <div className="gex">
      <div className="gex-main">
        {!symbol ? <Empty title="No stock picked">Click a stock in any window with the same link color.</Empty>
          : error && !g ? <Empty title="GEX did not load">{error}</Empty>
            : !g || g.note === 'loading' ? <Empty title={`Loading ${symbol} options…`} />
              : !g.available ? <Empty title="No options data">GEX needs the Schwab data feed.</Empty>
                : !g.ok ? <Empty title={g.note === 'too few options' ? `Too few options trade in ${symbol}` : `${symbol} options did not load`}>{g.note === 'too few options' ? 'There is not enough open interest for useful levels.' : 'The scanner tries again every 5 minutes.'}</Empty>
                  : (<>
                    <div>
                      <div className="row" style={{ alignItems: 'baseline' }}>
                        <span className={`gex-head ${g.regime === 'pos' ? 'gex-pos' : 'gex-neg'}`}>{regimeName(g)}</span>
                        <span className="flex-spacer" />
                        <span className="faint" style={{ fontSize: 11 }}>{g.as_of ? `${fmtTimeET(new Date(g.as_of * 1000).toISOString())} ET` : ''}</span>
                      </div>
                      <div className="gex-sub">{g.regime === 'pos' ? 'Dealer hedging tends to slow moves. Expect more chop.' : 'Dealer hedging tends to push moves further. Expect more speed.'}</div>
                      <div className="gex-sub">Net GEX <b className={`mono ${g.regime === 'pos' ? 'gex-pos' : 'gex-neg'}`}>{fmtGex(g.net)}</b> per 1% move{g.source !== symbol ? `, from ${g.source} options` : ''}</div>
                    </div>
                    <Ladder g={g} />
                    <Bars g={g} />
                    {alert && <SelectedAlert a={alert} g={g} />}
                  </>)}
      </div>
      <WatchTiles win={win} symbol={symbol} />
    </div>
  )
}

export function GexSettings({ win, onChange }: { win: GexConfig; onChange(p: Partial<GexConfig>): void }) {
  const lists = useWatchlists(s => s.lists)
  const order = useWatchlists(s => s.order)
  return (
    <div className="grid2">
      <Field label="Symbol (when unlinked)"><SymbolInput value={win.symbol} onCommit={s => onChange({ symbol: s })} /></Field>
      <Field label="Watchlist at the bottom"><Select value={win.watchlistId ?? order[0] ?? ''} onChange={id => onChange({ watchlistId: id })} options={order.map(id => ({ value: id, label: lists[id]?.name ?? id }))} /></Field>
    </div>
  )
}
