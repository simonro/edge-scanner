import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { GexConfig, GexData, GexRow } from '../../types'
import { api } from '../../lib/api'
import { fmtMoney, fmtPrice, fmtDate, fmtPct, fmtVol } from '../../lib/format'
import { linkSymbol, useLinkedSymbol } from '../../stores/linkStore'
import { useScreens } from '../../stores/screensStore'
import { Empty, SymbolInput } from '../../components/primitives'
import './gex.css'

const money = (n: number) => `${n < 0 ? '−' : ''}$${fmtVol(Math.abs(n))}`

export function GexWindow({ win }: { win: GexConfig }) {
  const symbol = useLinkedSymbol(win, win.symbol)
  const updateWindow = useScreens(s => s.updateWindow)
  return <div className="gex-window">
    <div className="gex-toolbar row">
      <SymbolInput value={symbol} small onCommit={s => linkSymbol(win, s)} />
      <button className={`btn sm${win.mode !== 'heatmap' ? ' on' : ''}`} onClick={() => updateWindow(win.id, { mode: 'walls' })}>Walls</button>
      <button className={`btn sm${win.mode === 'heatmap' ? ' on' : ''}`} onClick={() => updateWindow(win.id, { mode: 'heatmap' })}>Heatmap</button>
      <span className="gex-toolbar-spacer" />
      <label className="gex-range mono" title="Strike range around captured spot">±{win.autoRange !== false ? 'Auto' : `${win.range ?? 15}%`}
        <input aria-label="Strike range percent" type="range" min={2} max={50} value={win.range ?? 15}
          onChange={e => updateWindow(win.id, { range: Number(e.target.value), autoRange: false })} />
      </label>
      <button className={`btn sm${win.autoRange !== false ? ' on' : ''}`} onClick={() => updateWindow(win.id, { autoRange: true })}>Auto</button>
    </div>
    {symbol ? <GexMap key={symbol} symbol={symbol} mode={win.mode ?? 'walls'} autoRange={win.autoRange !== false} range={win.range ?? 15} /> :
      <Empty title="No symbol">Pick a link color or type a stock or ETF.</Empty>}
  </div>
}

function nearestRow(rows: GexRow[], spot: number) {
  return rows.reduce<GexRow | null>((best, row) => !best || Math.abs(row.strike - spot) < Math.abs(best.strike - spot) ? row : best, null)
}

function GexMap({ symbol, mode, autoRange, range }: { symbol: string; mode: GexConfig['mode']; autoRange: boolean; range: number }) {
  const [data, setData] = useState<GexData | null>(null)
  const [error, setError] = useState('')
  // Only an open, visible dashboard window requests data. The server shares
  // snapshots across windows; a ticker change remounts this component.
  useEffect(() => {
    let dead = false, pending = false
    async function refresh() {
      if (dead || pending || document.visibilityState !== 'visible') return
      pending = true
      try {
        const result = await api.gex(symbol)
        if (!dead) {
          if (result.symbol !== symbol) throw new Error('Mismatched symbol')
          setData(result); setError('')
        }
      } catch {
        if (!dead) setError('Scanner connection unavailable. Retrying.')
      } finally { pending = false }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 10_000)
    const onVisible = () => void refresh()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      dead = true; clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [symbol])
  if (error) return <Empty title="GEX unavailable">{error}</Empty>
  if (!data) return <Empty title="Loading GEX">Requesting the Schwab options chain.</Empty>
  if (!data.available) return <Empty title="GEX unavailable">{data.reason}</Empty>
  const all = data.rows ?? []
  const spot = data.spot!
  const autoRows = [...all].sort((a,b) => Math.abs(a.strike-spot)-Math.abs(b.strike-spot)).slice(0, 30)
  const autoPct = Math.max(2, ...autoRows.map(r => Math.abs(r.strike-spot)/spot*100)) + .001
  const shownPct = autoRange ? autoPct : range
  const rows = all.filter(r => Math.abs(r.strike-spot)/spot*100 <= shownPct)
  const cw = all.find(r => r.strike === data.call_wall)
  const pw = all.find(r => r.strike === data.put_wall)
  return <>
    <div className="gex-info row">
      <strong className="gex-spot-text">Spot ${fmtPrice(spot)}</strong>
      <span className="faint">Chain {data.captured_at ? new Date(data.captured_at).toLocaleTimeString('en-US', { timeZone: 'America/New_York' }) : ''} ET</span>
      <span className="faint">{rows.length} strikes ({all.length} total)</span>
      <span className="faint">±{fmtPct(shownPct, 0, false).replace('%','')}%</span>
    </div>
    <div className="gex-plot">
      {rows.length ? mode === 'walls' ? <WallsPlot rows={rows} data={data} /> : <Heatmap rows={rows} data={data} /> :
        <Empty title="No strikes in range">Increase the strike range or select Auto.</Empty>}
    </div>
    <div className="gex-wall-legend">
      <span className="gex-put" title="Put wall">Max put wall ${fmtPrice(data.put_wall)} <small>{fmtVol(pw?.put_oi)} OI</small></span>
      <span className="gex-call" title="Call wall">Call wall ${fmtPrice(data.call_wall)} <small>{fmtVol(cw?.call_oi)} OI</small></span>
      <span className="gex-gold">King node ${fmtPrice(data.king_node)}</span>
    </div>
    <div className="gex-flip-legend">
      <span className="gex-flip">∿ Gamma Flip <b>{data.flip == null ? data.flip_status : `$${fmtPrice(data.flip)}`}</b></span>
      <span className="faint">Net {fmtMoney(data.net)} · 0–30 DTE</span>
    </div>
    <div className="gex-quality faint" title={`Rates: ${data.rate_pct ?? '0 assumed'}%; yield: ${data.yield_pct ?? '0 assumed'}%; ${data.assumed_cutoffs ?? 0} estimated expiry cutoffs. OI is reported positioning, not dealer inventory.`}>
      {data.contracts} contracts · {data.excluded} excluded{data.model_missing ? ` · ${data.model_missing} incomplete IV/cutoff` : ''} · {mode === 'walls' ? '$ per 1% spot move' : 'Net OI by expiry · arrows: volume dominance / high OI turnover'} · Schwab
    </div>
  </>
}

function WallsPlot({ rows, data }: { rows: GexRow[]; data: GexData }) {
  const exp = data.expiries ?? []
  const maxCall = Math.max(1, ...rows.map(r => r.call))
  const maxPut = Math.max(1, ...rows.map(r => -r.put))
  // Preserve a common unit scale, dividing the plot at zero in proportion to the largest side.
  const width = 720, left = 78, right = 20, plotW = width-left-right
  const zero = left + plotW * maxPut/(maxPut+maxCall)
  const unit = plotW/(maxPut+maxCall)
  const hi = rows[0].strike, lo = rows.at(-1)!.strike
  const pad = Math.max((hi-lo)*.035, data.spot! * .005)
  const high = hi + pad, low = lo - pad
  const height = Math.max(330, rows.length*17+26), bottom = height-18, top=14
  const y = (price: number) => top+(high-price)/(high-low)*(bottom-top)
  const barHeight = Math.min(12, Math.max(3, (bottom-top)/rows.length*.60))
  const spacing = Math.ceil(rows.length/20)
  const markers = [
    { p: data.spot, label: `Spot ${fmtPrice(data.spot)}`, color: '#72d3f5', dash: '4 3' },
    { p: data.flip, label: `Flip ${fmtPrice(data.flip)}`, color: '#b996ed', dash: '5 3' },
  ].filter(m => m.p != null && m.p >= low && m.p <= high)
  return <svg className="gex-walls-svg" role="img" aria-label="Gamma exposure by strike; negative puts left, positive calls right" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid meet">
    <rect x={left} y={top-5} width={plotW} height={bottom-top+10} fill="var(--panel)" stroke="var(--border-soft)" rx={3}/>
    <line x1={zero} x2={zero} y1={top-5} y2={bottom+5} stroke="#49c894" strokeDasharray="3 3" opacity=".7"/>
    {rows.map((row,i) => {
      const py=y(row.strike)
      let callX=zero, putX=zero
      const callWall = row.strike === data.call_wall, putWall = row.strike === data.put_wall
      const king = row.strike === data.king_node
      const label = callWall || putWall || king
      return <g key={row.strike} className="gex-strike-row">
        <title>{`$${fmtPrice(row.strike)} | Call ${money(row.call)} (${fmtVol(row.call_oi)} OI) | Put ${money(row.put)} (${fmtVol(row.put_oi)} OI) | Net ${money(row.net)}`}</title>
        {i%spacing===0 && <><text x={left-8} y={py+3} textAnchor="end" className="gex-axis">${fmtPrice(row.strike)}</text><line x1={left} x2={width-right} y1={py} y2={py} stroke="var(--border-soft)" opacity=".8"/></>}
        {exp.map((date,j) => {
          const sides = row.sides_by_expiry[date]
          if (!sides) return null
          const c = sides.call*unit, p = -sides.put*unit
          const putStart = putX-p, callStart=callX
          callX+=c; putX-=p
          const opacity=.9-.42*j/Math.max(1,exp.length-1)
          return <g key={date} opacity={opacity}><rect x={putStart} y={py-barHeight/2} width={p} height={barHeight} fill="#df6874"/><rect x={callStart} y={py-barHeight/2} width={c} height={barHeight} fill="#42c997"/></g>
        })}
        {label && <text x={putWall ? left+5 : width-right-5} y={py-6} textAnchor={putWall ? 'start' : 'end'} className={putWall ? 'gex-svg-put' : 'gex-svg-call'}>{putWall ? 'P ' : callWall ? 'C ' : '♛ '}${fmtPrice(row.strike)}{king && (callWall || putWall) ? ' ♛' : ''}</text>}
      </g>
    })}
    {markers.map(m => <g key={m.label}><line x1={left} x2={width-right} y1={y(m.p!)} y2={y(m.p!)} stroke={m.color} strokeDasharray={m.dash} />
      <text x={width-right-5} y={y(m.p!)+11} textAnchor="end" fill={m.color} className="gex-marker">{m.label}</text></g>)}
    <text x={left+7} y={height-4} className="gex-svg-put">PUT GEX</text><text x={width-right-6} y={height-4} textAnchor="end" className="gex-svg-call">CALL GEX</text>
  </svg>
}

function Heatmap({ rows, data }: { rows: GexRow[]; data: GexData }) {
  const ref = useRef<HTMLDivElement>(null)
  const exps = data.expiries ?? []
  const maxCall = Math.max(0, ...rows.map(r => r.call))
  const maxPut = Math.max(0, ...rows.map(r => -r.put))
  const totalMax = maxCall + maxPut
  // One zero axis for the entire displayed profile, using a shared dollar
  // scale. The larger side gets more width; bars grow away from zero.
  const callShare = totalMax > 0 ? 100 * maxCall / totalMax : 50
  const max = Math.max(1, maxCall, maxPut)
  const maxOI = Math.max(1, ...rows.flatMap(r => Object.values(r.oi_by_expiry).map(o=>o.call+o.put)))
  const nearest = nearestRow(rows, data.spot!)
  useEffect(() => {
    const container = ref.current
    const row = container?.querySelector<HTMLElement>('.gex-spot')
    if(container && row) container.scrollTop += row.getBoundingClientRect().top-container.getBoundingClientRect().top-(container.clientHeight-row.offsetHeight)/2
  }, []) // A new symbol/mode opens a new view; refreshes leave the user's scroll alone.
  return <div className="gex-table-wrap" ref={ref}>
    <table className="gex-table mono">
      <thead><tr><th>Strike</th><th>OTM</th><th>IV</th><th>GEX</th>{exps.map(exp => <th key={exp}>{fmtDate(exp)}</th>)}</tr></thead>
      <tbody>{rows.map(row => {
        const isCall = row.strike === data.call_wall, isPut = row.strike === data.put_wall, isKing = row.strike === data.king_node
        return <tr key={row.strike} className={[row === nearest ? 'gex-spot' : '', isCall ? 'gex-cwall' : '', isPut ? 'gex-pwall' : ''].join(' ')}>
          <th scope="row"><span className="gex-gold">{isKing ? '♛ ' : ''}</span><span className="gex-call">{isCall ? 'C ' : ''}</span><span className="gex-put">{isPut ? 'P ' : ''}</span>{fmtPrice(row.strike)}</th>
          <td className="faint">{fmtPct((row.strike-data.spot!)/data.spot!*100,1,false)}</td>
          <td className="gex-call">{row.iv_pct == null ? '–' : fmtPct(row.iv_pct,1,false)}</td>
          <td className="gex-profile" title={`Call ${money(row.call)} / Put ${money(row.put)}`}>
            <div className="gex-profile-cell">
              <div className="gex-profile-bar" aria-label="Call GEX left, put GEX right">
                <div className="gex-profile-half gex-profile-call" style={{width:`${callShare}%`}}>
                  <div className="gex-call-bar" style={{width:`${maxCall ? row.call/maxCall*100 : 0}%`}} />
                </div>
                <div className="gex-profile-half gex-profile-put" style={{width:`${100-callShare}%`}}>
                  <div className="gex-put-bar" style={{width:`${maxPut ? -row.put/maxPut*100 : 0}%`}} />
                </div>
              </div>
              <span className={Math.abs(row.net)>max*.45 ? 'gex-gold' : ''}>{money(row.net)}</span>
            </div></td>
          {exps.map(exp => {
            const oi = row.oi_by_expiry[exp]
            if (!oi) return <td key={exp} />
            const signed = oi.call-oi.put
            const alpha = .10+Math.pow((oi.call+oi.put)/maxOI,.45)*.52
            const vol = row.volume_by_expiry?.[exp]
            const dominance = vol?.call != null && vol.put != null && (vol.call > 2*vol.put || vol.put > 2*vol.call)
            return <td key={exp} className={`gex-heat ${signed>0?'pos':signed<0?'neg':'neutral'}`} style={{'--gex-intensity':alpha} as CSSProperties}
              title={`${exp} | Call OI ${fmtVol(oi.call)} | Put OI ${fmtVol(oi.put)} | Net GEX ${money(row.by_expiry[exp]??0)} | Call volume ${fmtVol(vol?.call)} | Put volume ${fmtVol(vol?.put)}`}>
              <div className="gex-oi-cell">
                <span className="gex-vol-flags">{vol?.arrows.map((arrow,i) => <span key={i} className={`gex-vol-arrow ${arrow}`}
                  title={`${arrow === 'up' ? 'Call' : 'Put'} volume bias: ${i === 0 && dominance ? 'more than twice opposing contract volume' : 'total volume exceeds 50% of open interest'}`}>{arrow === 'up' ? '▲' : '▼'}</span>)}</span>
                <span>{fmtVol(signed)}</span>
              </div>
            </td>
          })}
        </tr>
      })}</tbody>
      <tfoot><tr><th>Σ GEX</th><td/><td/><td>{money(data.net ?? 0)}</td>{exps.map(exp=><td key={exp}>{money((data.rows??[]).reduce((n,r)=>n+(r.by_expiry[exp]??0),0))}</td>)}</tr></tfoot>
    </table>
  </div>
}
