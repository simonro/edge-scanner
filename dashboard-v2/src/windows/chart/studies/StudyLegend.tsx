import { useSyncExternalStore } from 'react'
import type { StudyLayer, StudyLine } from './studyLayer'

const NONE: StudyLine[] = []

/** Name and values of each study, at the crosshair or at the last bar, in the pane
 *  where it is drawn. The name opens its settings. */
export function StudyLegend({ layer, onOpen }: { layer: StudyLayer | null; onOpen(uid: string, at: DOMRect): void }) {
  const lines = useSyncExternalStore(fn => layer?.subscribe(fn) ?? (() => undefined), () => layer?.getLines() ?? NONE)
  const tops = Array.from(new Set(lines.map(l => l.top)))
  return tops.map(top => (
    <div key={top} className="study-legend" style={{ top: top + 4 }}>
      {lines.filter(l => l.top === top).map(l => (
        <div key={l.uid}>
          <button className="wf-nodrag" title="Settings" onClick={e => onOpen(l.uid, e.currentTarget.getBoundingClientRect())}>{l.label}</button>
          {l.error ? <span className="down">{l.error}</span> : l.values.map((v, i) => <span key={i} style={{ color: v.color }}>{v.text}</span>)}
        </div>
      ))}
    </div>
  ))
}
