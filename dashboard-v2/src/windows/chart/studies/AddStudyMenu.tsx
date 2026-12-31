import type { ChartStudy } from '../../../types'
import { id as newId } from '../../../lib/ids'
import { CascadeMenu, type MenuEntry } from '../../../components/CascadeMenu'
import { CATALOG, CATEGORIES, newStudy, studyInfo, type StudyInfo } from './catalog'

function findStudies(q: string): StudyInfo[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  const hits = CATALOG.filter(s => { const t = `${s.name} ${s.short} ${s.category}`.toLowerCase(); return words.every(w => t.includes(w)) })
  // "ema" means EMA before DEMA.
  const first = (s: StudyInfo) => [s.short, s.name].some(t => t.toLowerCase().startsWith(words[0] ?? ''))
  return [...hits.filter(first), ...hits.filter(s => !first(s))]
}
const sentence = (s: string) => s.charAt(0) + s.slice(1).toLowerCase()

/** The Indicators menu: a sub-menu per kind. The presets are on or off; of the others a
 *  chart can have several (three averages, say), so each click adds one. */
export function AddStudyMenu({ studies, anchor, onChange, onEdit, onClose }: {
  studies: ChartStudy[]
  anchor: DOMRect
  onChange(next: ChartStudy[]): void
  /** open the list of what is on the chart */
  onEdit(): void
  onClose(): void
}) {
  const entry = (s: StudyInfo): MenuEntry => {
    const have = studies.filter(x => x.id === s.id)
    if (s.preset) return { id: s.id, name: s.name, about: s.about, checked: have.some(x => x.on) }
    const short = s.short === s.name ? '' : s.short
    return { id: s.id, name: s.name, about: s.about, hint: have.length > 1 ? `on chart ×${have.length}` : have.length ? 'on chart' : short }
  }
  const pick = (id: string) => {
    const info = studyInfo(id), have = info.preset && studies.find(s => s.id === id)
    if (!have) onChange([...studies, newStudy(info, newId('st'), studies)])
    else onChange(have.on ? studies.filter(s => s !== have) : studies.map(s => (s === have ? { ...s, on: true } : s)))
  }
  return (
    <CascadeMenu label="Add an indicator" anchor={anchor} placeholder={`Search ${CATALOG.length} indicators`}
      groups={CATEGORIES.map(c => ({ name: sentence(c), items: CATALOG.filter(s => s.category === c).map(entry) }))}
      find={q => findStudies(q).map(entry)}
      foot={{ label: studies.length ? `On this chart (${studies.length})…` : 'Nothing on this chart yet', disabled: !studies.length, onClick: onEdit }}
      onPick={pick} onClose={onClose} />
  )
}
