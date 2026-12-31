import { Fragment, useEffect, useState, useSyncExternalStore } from 'react'
import type { ChartStudy } from '../../../types'
import { Toggle } from '../../../components/primitives'
import { studyColor, studyInfo, studyLabel } from './catalog'
import { colorPlots, loadStudy, type ActiveRule, type InputDef, type StudyLayer, type StudyLine, type StudyModule } from './studyLayer'

const SOURCES = ['open', 'high', 'low', 'close', 'hl2', 'hlc3', 'ohlc4', 'hlcc4', 'volume']
const FRAMES: [string, string][] = [['5', '5 minutes'], ['15', '15 minutes'], ['30', '30 minutes'], ['60', '1 hour'], ['240', '4 hours'], ['1D', 'Day'], ['1W', 'Week'], ['1M', 'Month']]

function applies(rule: ActiveRule | undefined, v: Record<string, unknown>): boolean {
  if (rule === undefined) return true
  if (typeof rule === 'string') return !!v[rule]
  if (rule.not !== undefined) return !applies(rule.not, v)
  if (rule.any) return rule.any.some(r => applies(r, v))
  if (rule.all) return rule.all.every(r => applies(r, v))
  if (!rule.input) return true
  if ('eq' in rule) return v[rule.input] === rule.eq
  if ('ne' in rule) return v[rule.input] !== rule.ne
  return !!v[rule.input]
}

/** A number is kept as typed until it is valid, so "2" on the way to "21" is not refused. */
function NumberInput({ def, value, onChange }: { def: InputDef; value: number; onChange(v: number): void }) {
  const [text, setText] = useState(String(value))
  const [was, setWas] = useState(value)
  if (value !== was) { setWas(value); if (Number(text) !== value) setText(String(value)) }
  const parse = (t: string) => {
    const n = Number(t)
    return t.trim() === '' || !Number.isFinite(n) || (def.type === 'int' && !Number.isInteger(n))
      || (def.min != null && n < def.min) || (def.max != null && n > def.max) ? null : n
  }
  const bad = parse(text) === null
  return <input className="input sm mono" type="number" value={text} min={def.min} max={def.max} step={def.step ?? (def.type === 'int' ? 1 : 'any')}
    aria-invalid={bad} title={bad ? `A ${def.type === 'int' ? 'whole ' : ''}number${def.min != null ? ` from ${def.min}` : ''}${def.max != null ? ` to ${def.max}` : ''}` : undefined}
    onChange={e => { setText(e.target.value); const n = parse(e.target.value); if (n !== null) onChange(n) }} onBlur={() => { if (bad) setText(String(value)) }} />
}

function InputRow({ def, value, onChange }: { def: InputDef; value: unknown; onChange(v: unknown): void }) {
  const title = def.title || def.id
  if (def.type === 'bool') return <div title={def.tooltip}><Toggle checked={!!value} onChange={onChange} label={title} /></div>
  const options: [string, string][] | null = def.type === 'source' ? SOURCES.map(s => [s, s]) : def.type === 'timeframe' ? FRAMES
    : def.options ? def.options.map(o => [String(o), String(o)]) : null
  return (
    <label className="study-in" title={def.tooltip}>
      <span>{title}</span>
      {def.type === 'color'
        ? <input type="color" value={/^#[0-9a-f]{6}/i.test(String(value)) ? String(value).slice(0, 7) : '#888888'} onChange={e => onChange(e.target.value + String(value).slice(7))} />
        : options
          ? <select className="input sm" value={String(value)} onChange={e => onChange(def.options?.find(o => String(o) === e.target.value) ?? e.target.value)}>
              {!options.some(([v]) => v === String(value)) && <option value={String(value)}>{String(value) || 'Default'}</option>}
              {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          : def.type === 'int' || def.type === 'float'
            ? <NumberInput def={def} value={Number(value)} onChange={onChange} />
            : <input className="input sm" value={String(value ?? '')} onChange={e => onChange(e.target.value)} />}
    </label>
  )
}

const NO_LINES: StudyLine[] = []
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

function StudySettings({ study, layer, onChange }: { study: ChartStudy; layer: StudyLayer | null; onChange(s: ChartStudy): void }) {
  const drawn = useSyncExternalStore(fn => layer?.subscribe(fn) ?? (() => undefined), () => layer?.getLines() ?? NO_LINES).find(l => l.uid === study.uid)?.plots
  const [mod, setMod] = useState<StudyModule | string | null>(null)
  useEffect(() => {
    let alive = true
    loadStudy(study.id).then(m => { if (alive) setMod(m) }, (e: Error) => { if (alive) setMod(e.message) })
    return () => { alive = false }
  }, [study.id])
  if (!mod) return <div className="faint">Loading…</div>
  if (typeof mod === 'string') return <div className="down">This indicator {mod}.</div>
  const values: Record<string, unknown> = { ...mod.defaultInputs, ...study.inputs }
  const setInput = (id: string, v: unknown) => {
    const inputs = { ...study.inputs, [id]: v }
    if (v === mod.defaultInputs[id]) delete inputs[id]
    onChange({ ...study, inputs })
  }
  // Colors of what is on the chart now: RSI's bands, say, only while they are switched on.
  const plots = colorPlots(mod, values).filter(p => /^#[0-9a-f]{6}/i.test(p.color) && (!drawn?.length || drawn.includes(p.id)))
  const inputs = mod.inputConfig.filter(d => applies(d.active, values))
  const grouped = new Set(inputs.map(d => d.group)).size > 1
  const changed = Object.keys(study.inputs ?? {}).length + Object.keys(study.colors ?? {}).length > 0
  return (
    <div className="study-set">
      {inputs.map((d, i) => (
        <Fragment key={d.id}>
          {grouped && d.group && d.group !== inputs[i - 1]?.group && <b>{sentence(d.group)}</b>}
          <InputRow def={d} value={values[d.id]} onChange={v => setInput(d.id, v)} />
        </Fragment>
      ))}
      {plots.map(p => (
        <label key={p.id} className="study-in">
          <span>{p.title} color</span>
          <input type="color" value={(study.colors?.[p.id] ?? p.color).slice(0, 7)} onChange={e => onChange({ ...study, colors: { ...study.colors, [p.id]: e.target.value } })} />
        </label>
      ))}
      {changed && <button className="btn sm" onClick={() => onChange({ ...study, inputs: undefined, colors: undefined })}>Reset to defaults</button>}
    </div>
  )
}

/** What the chart has, and the settings of each. New ones come from AddStudyMenu. */
export function StudiesPanel({ studies, layer, onChange, open, onOpen, defaults }: {
  studies: ChartStudy[]
  layer: StudyLayer | null
  onChange(next: ChartStudy[]): void
  /** uid of the study whose settings are open */
  open: string | null
  onOpen(uid: string | null): void
  /** "use these on new charts" */
  defaults?: { saved: boolean; save(): void }
}) {
  const edit = (s: ChartStudy) => onChange(studies.map(x => (x.uid === s.uid ? s : x)))
  return (
    <>
      <div className="field">
        <label>On this chart</label>
        {!studies.length && <div className="faint">Nothing. Add one with the chart's Indicators button.</div>}
        {studies.map(s => (
          <div key={s.uid} className="study-row">
            <div className="row">
              <input type="checkbox" checked={s.on} aria-label={`Show ${studyLabel(s)}`} onChange={e => edit({ ...s, on: e.target.checked })} style={{ accentColor: studyColor(s) }} />
              <span className="ellipsis" title={studyInfo(s.id).name}>{studyLabel(s)}</span>
              <span className="flex-spacer" />
              {!studyInfo(s.id).preset && <button className={`btn sm${open === s.uid ? ' on' : ''}`} aria-expanded={open === s.uid} onClick={() => onOpen(open === s.uid ? null : s.uid)}>Settings</button>}
              <button className="btn sm danger" aria-label={`Remove ${studyLabel(s)}`} title="Remove from this chart" onClick={() => onChange(studies.filter(x => x.uid !== s.uid))}>✕</button>
            </div>
            {open === s.uid && (studyInfo(s.id).preset
              ? <div className="study-set faint">{studyInfo(s.id).about} It has no settings. For one you can change, pick a standard study in the Indicators menu.</div>
              : <StudySettings study={s} layer={layer} onChange={edit} />)}
          </div>
        ))}
        {defaults && <button className="btn sm" style={{ alignSelf: 'flex-start' }} disabled={defaults.saved} onClick={defaults.save}>{defaults.saved ? 'New charts on this screen start with these' : 'Start new charts on this screen with these'}</button>}
      </div>
    </>
  )
}
