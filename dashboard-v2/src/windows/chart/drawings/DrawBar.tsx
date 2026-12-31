import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { SettingsPopup } from '../../../components/SettingsPopup'
import { useDrawings } from '../../../stores/drawingsStore'
import type { DrawingLayer, DrawingView } from './drawingLayer'
import { BAR_TOOLS, MORE_TOOLS, toolName } from './tools'

const NONE: DrawingView = { tool: null, selected: [], shown: true, keep: false, editing: null }
const useView = (layer: DrawingLayer | null) =>
  useSyncExternalStore(fn => layer?.subscribe(fn) ?? (() => undefined), () => layer?.getView() ?? NONE)

const Icon = ({ children }: { children: ReactNode }) =>
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>

function Tool({ label, on, danger, disabled, onClick, children }: {
  label: string; on?: boolean; danger?: boolean; disabled?: boolean; onClick(e: React.MouseEvent): void; children: ReactNode
}) {
  return <button className={`draw-btn${on ? ' on' : ''}${danger ? ' danger' : ''}`} title={label} aria-label={label} aria-pressed={on} disabled={disabled} onClick={onClick}><Icon>{children}</Icon></button>
}

/** The drawing tools, in a row under the chart's toolbar. */
export function DrawBar({ layer, symbol, magnet, onMagnet }: {
  layer: DrawingLayer | null; symbol: string | null; magnet: boolean; onMagnet(v: boolean): void
}) {
  const v = useView(layer)
  const book = useDrawings(s => (symbol ? s.books[symbol] : undefined))
  const [more, setMore] = useState<DOMRect | null>(null)
  const [sure, setSure] = useState(false)
  useEffect(() => {
    if (!sure) return
    const t = setTimeout(() => setSure(false), 3000)
    return () => clearTimeout(t)
  }, [sure])
  const off = !layer || !symbol
  const n = book?.list.length ?? 0
  const other = v.tool && !BAR_TOOLS.some(t => t.kind === v.tool) ? v.tool : null
  const arm = (k: Parameters<DrawingLayer['arm']>[0]) => layer?.arm(v.tool === k ? null : k)
  return (
    <div className="draw-bar wf-nodrag" role="toolbar" aria-label="Drawing tools">
      {BAR_TOOLS.map(t => <Tool key={t.kind} label={t.label} on={v.tool === t.kind} disabled={off} onClick={() => arm(t.kind)}>{t.icon}</Tool>)}
      <button className={`draw-btn word${other ? ' on' : ''}`} disabled={off} title="All other drawing tools" onClick={e => setMore(more ? null : e.currentTarget.getBoundingClientRect())}>
        {other ? toolName(other) : 'More'}
      </button>
      <span className="draw-sep" />
      <Tool label="Magnet: snap to a candle's open, high, low or close" on={magnet} onClick={() => onMagnet(!magnet)}><path d="M3 2v6a5 5 0 0 0 10 0V2H9.8v6a1.8 1.8 0 0 1-3.6 0V2zM3 5h3.2M9.8 5H13" /></Tool>
      <Tool label="Keep the tool on after each drawing" on={v.keep} onClick={() => layer?.setKeep(!v.keep)}><path d="M10.5 2.5 13.5 5.5 6 13H3v-3zM12 13h3" /></Tool>
      <Tool label={v.shown ? 'Hide all drawings' : 'Show all drawings'} on={!v.shown} onClick={() => layer?.setShown(!v.shown)}><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />{v.shown ? <circle cx="8" cy="8" r="1.8" /> : <path d="M3 14 13 2" />}</Tool>
      <span className="draw-sep" />
      <Tool label="Undo (Ctrl+Z)" disabled={!book?.undo.length} onClick={() => layer?.undo()}><path d="M5.5 3 2.5 6l3 3M2.5 6H10a3.5 3.5 0 0 1 0 7H6" /></Tool>
      <Tool label="Redo (Ctrl+Y)" disabled={!book?.redo.length} onClick={() => layer?.redo()}><path d="M10.5 3l3 3-3 3M13.5 6H6a3.5 3.5 0 0 0 0 7h4" /></Tool>
      <Tool label={sure ? `Click again to delete all ${n} drawings on ${symbol}` : `Delete all drawings on ${symbol ?? 'this symbol'}`} danger={sure} disabled={!n}
        onClick={() => { if (sure) layer?.removeAll(); setSure(!sure) }}><path d="M2.5 4.5h11M6 4.5V2.5h4v2M4 4.5l.7 9h6.6l.7-9M6.7 7v4M9.3 7v4" /></Tool>
      {sure && <span className="draw-sure">Click again to delete all {n}</span>}
      {more && (
        <SettingsPopup title="Drawing tools" note="" anchor={more} onClose={() => setMore(null)}>
          {MORE_TOOLS.map(g => (
            <div key={g.group} className="field">
              <label>{g.group}</label>
              <div className="row wrap" style={{ gap: 4 }}>
                {g.tools.map(([k, name]) => <button key={k} className={`chip${v.tool === k ? ' on' : ''}`} onClick={() => { layer?.arm(k); setMore(null) }}>{name}</button>)}
              </div>
            </div>
          ))}
        </SettingsPopup>
      )}
    </div>
  )
}

const DASHES = [['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted']] as const

/** What floats over the chart: the selected drawing's controls, a hint for the armed
 *  tool, the text box, and a save problem. */
export function DrawOverlay({ layer }: { layer: DrawingLayer | null }) {
  const v = useView(layer)
  const error = useDrawings(s => s.error)
  const d = v.selected[0]
  const hex = d && /^#[0-9a-f]{6}$/i.test(d.style.color) ? d.style.color : '#2962ff'
  return (
    <>
      {error && <div className="draw-error" role="alert">{error}</div>}
      {v.tool && <div className="draw-hint">{toolName(v.tool)}: {v.tool === 'polyline' || v.tool === 'path' ? 'click each point, double-click to finish' : 'click or drag on the candles'}. Esc cancels.</div>}
      {d && !v.tool && !v.editing && (
        <div className="draw-style wf-nodrag">
          <b>{v.selected.length > 1 ? `${v.selected.length} drawings` : toolName(d.kind)}</b>
          {!d.style.levels && <input type="color" value={hex} title="Color" aria-label="Color" onChange={e => layer?.restyle({ color: e.target.value })} />}
          {d.text === undefined && (
            <select className="input sm" value={d.style.width} title="Thickness" aria-label="Thickness" onChange={e => layer?.restyle({ width: Number(e.target.value) })}>
              {Array.from(new Set([1, 2, 3, 4, d.style.width])).sort((a, b) => a - b).map(w => <option key={w} value={w}>{w} px</option>)}
            </select>
          )}
          {d.text === undefined && (
            <select className="input sm" value={d.style.lineStyle} title="Line" aria-label="Line" onChange={e => layer?.restyle({ lineStyle: e.target.value as (typeof DASHES)[number][0] })}>
              {DASHES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          )}
          {d.text !== undefined && <button className="btn sm" onClick={() => layer?.editText()}>Edit text</button>}
          <button className="btn sm danger" title="Delete (Del)" onClick={() => layer?.removeSelected()}>Delete</button>
        </div>
      )}
      {v.editing && (
        <textarea key={v.editing.id} className="draw-text input wf-nodrag" autoFocus defaultValue={v.editing.text} rows={2} placeholder="Type, then Enter"
          style={{ left: `clamp(4px, ${Math.round(v.editing.x)}px, calc(100% - 190px))`, top: `clamp(4px, ${Math.round(v.editing.y)}px, calc(100% - 60px))` }}
          onBlur={e => layer?.endText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); layer?.endText(e.currentTarget.value) }
            else if (e.key === 'Escape') { e.stopPropagation(); layer?.endText(null) }
          }} />
      )}
    </>
  )
}
