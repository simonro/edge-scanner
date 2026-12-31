import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { createPortal, flushSync } from 'react-dom'

export interface MenuEntry {
  id: string
  name: string
  /** faint, at the right end */
  hint?: string
  about?: string
  /** set: an on/off item with a check box. Left out: every click adds one more. */
  checked?: boolean
}
export interface MenuGroup { name: string; items: MenuEntry[] }

// The sizes are known (see .cm in index.css), so nothing has to be measured to place it.
const ROW = 26
const FRAME = 10             // padding and border, top and bottom
const SEARCH = 34
const FOOT = 35
const WIDTH = 210
const SUB = 310              // the widest a sub-menu gets
const EDGE = 8
const SWITCH_MS = 140        // the pointer may cross other rows on its way to the open sub-menu

function Rows({ items, onPick }: { items: MenuEntry[]; onPick(id: string): void }) {
  return items.map(it => (
    <button key={it.id} className="cm-row" role={it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={it.checked} title={it.about} onClick={() => onPick(it.id)}>
      {it.checked !== undefined && <span className="cm-box" aria-hidden>{it.checked ? '✓' : ''}</span>}
      <span className="ellipsis">{it.name}</span>
      {it.hint && <span className="cm-hint">{it.hint}</span>}
    </button>
  ))
}

/** A menu with a sub-menu per group and a search box over all of them. It stays open after
 *  a pick, so several can be picked in a row; Escape or a click elsewhere closes it. */
export function CascadeMenu({ label, anchor, groups, find, placeholder, foot, onPick, onClose }: {
  label: string
  /** the button that opened it, in viewport coordinates */
  anchor: DOMRect
  groups: MenuGroup[]
  find(q: string): MenuEntry[]
  placeholder: string
  foot: { label: string; disabled: boolean; onClick(): void }
  onPick(id: string): void
  onClose(): void
}) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState<{ name: string; top: number } | null>(null)
  const [opener] = useState(() => document.activeElement)
  const ref = useRef<HTMLDivElement>(null)
  const subRef = useRef<HTMLDivElement>(null)
  const timer = useRef(0)

  const height = FRAME + SEARCH + groups.length * ROW + FOOT
  const below = anchor.bottom + 4, above = anchor.top - 4 - height
  const y = below + height <= window.innerHeight - EDGE || above < EDGE ? Math.max(EDGE, Math.min(below, window.innerHeight - height - EDGE)) : above

  const found = q.trim() ? find(q) : null
  const width = found ? SUB : WIDTH
  const x = Math.max(EDGE, Math.min(anchor.left, window.innerWidth - width - EDGE))
  const sub = found ? undefined : groups.find(g => g.name === open?.name)
  const right = x + WIDTH + SUB + EDGE <= window.innerWidth || x < SUB + EDGE
  const subHeight = (sub?.items.length ?? 0) * ROW + FRAME
  const subTop = Math.max(EDGE, Math.min((open?.top ?? 0) - FRAME / 2, window.innerHeight - EDGE - subHeight))

  const show = (name: string, el: HTMLElement) => {
    clearTimeout(timer.current)
    // The sub-menu that goes away must not take the focus with it.
    if (subRef.current?.contains(document.activeElement)) el.focus()
    setOpen({ name, top: el.getBoundingClientRect().top })
  }
  const hover = (name: string, el: HTMLElement) => {
    clearTimeout(timer.current)
    if (!open) show(name, el)
    else if (open.name !== name) timer.current = window.setTimeout(() => show(name, el), SWITCH_MS)
  }
  const enter = (name: string, el: HTMLElement) => { flushSync(() => show(name, el)); subRef.current?.querySelector('button')?.focus() }
  /** Back from the sub-menu to the row it belongs to. */
  const back = () => { ref.current?.querySelector<HTMLElement>('.cm-row[aria-expanded="true"]')?.focus(); setOpen(null) }

  const refocus = () => { if (opener instanceof HTMLElement) opener.focus() }

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()          // the chart's own Escape puts a drawing tool away
    if (subRef.current?.contains(document.activeElement)) back()
    else { onClose(); refocus() }
  })
  const onDown = useEffectEvent((e: PointerEvent) => {
    if (ref.current?.contains(e.target as Node)) return
    // Its own button closes it by itself.
    if (e.clientX >= anchor.left && e.clientX <= anchor.right && e.clientY >= anchor.top && e.clientY <= anchor.bottom) return
    onClose()
  })
  const onResize = useEffectEvent(() => onClose())
  useEffect(() => {
    const key = (e: KeyboardEvent) => onKey(e), down = (e: PointerEvent) => onDown(e), resize = () => onResize()
    window.addEventListener('keydown', key, true)
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('resize', resize)
    return () => {
      clearTimeout(timer.current)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('resize', resize)
    }
  }, [])

  const move = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Enter held down would add one after another.
    if (e.repeat && (e.key === 'Enter' || e.key === ' ')) { if (!(e.target instanceof HTMLInputElement) || e.key === 'Enter') e.preventDefault(); return }
    const at = e.target as HTMLElement
    const inSub = !!subRef.current?.contains(at)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const rows = Array.from((e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('input, .cm-row:not(:disabled)')).filter(r => !!subRef.current?.contains(r) === inSub)
      const i = rows.indexOf(at) + (e.key === 'ArrowDown' ? 1 : -1)
      e.preventDefault()
      rows[(i + rows.length) % rows.length]?.focus()
    } else if (e.key === 'ArrowLeft' && inSub) { e.preventDefault(); back() }
    else if (at.dataset.group && ['ArrowRight', 'Enter', ' '].includes(e.key)) { e.preventDefault(); enter(at.dataset.group, at) }
    else if (e.key === 'Enter' && at instanceof HTMLInputElement && found?.length) { e.preventDefault(); onPick(found[0].id) }
  }

  return createPortal(
    <div ref={ref} className="wf-nodrag" role="dialog" aria-label={label} onKeyDown={move}>
      <div className="cm" style={{ left: x, top: y, width, maxHeight: window.innerHeight - y - EDGE }}>
        <input className="input" type="search" autoFocus placeholder={placeholder} aria-label={placeholder} value={q} onChange={e => { setQ(e.target.value); setOpen(null) }} />
        {found
          ? <div className="cm-found" role="menu">{found.length ? <Rows items={found} onPick={onPick} /> : <div className="faint">No match for "{q}".</div>}</div>
          : groups.map(g => (
            <button key={g.name} className="cm-row" data-group={g.name} aria-haspopup="menu" aria-expanded={sub === g} onClick={e => show(g.name, e.currentTarget)}
              onPointerEnter={e => { if (e.pointerType === 'mouse') hover(g.name, e.currentTarget) }} onPointerLeave={() => clearTimeout(timer.current)}>
              <span className="ellipsis">{g.name}</span><span className="cm-hint" aria-hidden>›</span>
            </button>
          ))}
        <div className="menu-sep" />
        <button className="cm-row" disabled={foot.disabled} onClick={() => { refocus(); foot.onClick() }}>{foot.label}</button>
      </div>
      {sub && (
        <div ref={subRef} key={sub.name} className="cm" role="menu" aria-label={sub.name}
          style={{ ...(right ? { left: Math.min(x + WIDTH - 1, window.innerWidth - SUB - EDGE) } : { right: window.innerWidth - x - 1 }), top: subTop, maxWidth: SUB, maxHeight: window.innerHeight - 2 * EDGE }}>
          <Rows items={sub.items} onPick={onPick} />
        </div>
      )}
    </div>,
    document.body,
  )
}
