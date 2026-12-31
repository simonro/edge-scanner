import { create } from 'zustand'
import type { Drawing } from 'lightweight-charts-drawing'
import { api, ApiError, type DrawingChange } from '../lib/api'

/** Chart drawings, kept per symbol: every chart of a symbol shows the same ones.
 *  Charts hand in changes, not lists, and so does this store to the server, so a
 *  second chart or browser tab never overwrites what it has not seen. */

const SAVE_MS = 400
const RETRY_MS = 10_000
const UNDO_STEPS = 100
/** The browser sends at most 64 KB when a page closes. */
const LAST_CALL_BYTES = 60_000

export interface Book {
  list: readonly Drawing[]
  undo: DrawingChange[]
  redo: DrawingChange[]
}
const EMPTY: Book = { list: [], undo: [], redo: [] }

interface DrawingsState {
  books: Record<string, Book>
  /** why the last save or load failed; null once one works */
  error: string | null
  load(symbol: string): Promise<void>
  change(symbol: string, c: DrawingChange): void
  undo(symbol: string): void
  redo(symbol: string): void
}

const isEmpty = (c: DrawingChange) => !c.upsert.length && !c.remove.length
const same = (a: Drawing | undefined, b: Drawing) => a === b || JSON.stringify(a) === JSON.stringify(b)

/** What turns `before` into `after`. */
export function diffDrawings(before: readonly Drawing[], after: readonly Drawing[]): DrawingChange {
  const old = new Map(before.map(d => [d.id, d]))
  const now = new Set(after.map(d => d.id))
  return { upsert: after.filter(d => !same(old.get(d.id), d)), remove: before.filter(d => !now.has(d.id)).map(d => d.id) }
}
function applyTo(list: readonly Drawing[], c: DrawingChange): Drawing[] {
  const put = new Map(c.upsert.map(d => [d.id, d]))
  const gone = new Set(c.remove)
  const out = list.filter(d => !gone.has(d.id)).map(d => { const n = put.get(d.id); put.delete(d.id); return n ?? d })
  return [...out, ...put.values()]
}
/** The change that takes `c` back, on the list as it is now. */
function inverse(list: readonly Drawing[], c: DrawingChange): DrawingChange {
  const old = new Map(list.map(d => [d.id, d]))
  return {
    upsert: [...c.upsert.map(d => d.id), ...c.remove].flatMap(id => old.get(id) ?? []),
    remove: c.upsert.filter(d => !old.has(d.id)).map(d => d.id),
  }
}
/** `a`, then `b`, as one change. */
function join(a: DrawingChange, b: DrawingChange): DrawingChange {
  const upsert = new Map(a.upsert.map(d => [d.id, d]))
  const remove = new Set(a.remove)
  for (const id of b.remove) { upsert.delete(id); remove.add(id) }
  for (const d of b.upsert) { remove.delete(d.id); upsert.set(d.id, d) }
  return { upsert: [...upsert.values()], remove: [...remove] }
}

export const useDrawings = create<DrawingsState>()((set, get) => {
  const unsaved = new Map<string, DrawingChange>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const saving = new Map<string, DrawingChange>()
  const edits = new Map<string, number>()

  const edited = (symbol: string) => edits.set(symbol, (edits.get(symbol) ?? 0) + 1)
  const book = (symbol: string) => get().books[symbol] ?? EMPTY
  const patch = (symbol: string, p: Partial<Book>) => set(s => ({ books: { ...s.books, [symbol]: { ...(s.books[symbol] ?? EMPTY), ...p } } }))
  const fail = (e: unknown, what: string) => set({ error: `${what}: ${e instanceof Error ? e.message : String(e)}` })

  /** Take the server's list, with what it has not heard of yet on top. */
  const adopt = (symbol: string, server: Drawing[]) => {
    let list: Drawing[] = server
    for (const c of [saving.get(symbol), unsaved.get(symbol)]) if (c) list = applyTo(list, c)
    if (JSON.stringify(list) !== JSON.stringify(book(symbol).list)) patch(symbol, { list })
  }

  const schedule = (symbol: string, ms: number) => {
    const t = timers.get(symbol)
    if (t) clearTimeout(t)
    timers.set(symbol, setTimeout(() => void save(symbol), ms))
  }
  async function save(symbol: string) {
    timers.delete(symbol)
    const c = unsaved.get(symbol)
    if (!c || saving.has(symbol)) return            // the running save calls again when it ends
    unsaved.delete(symbol)
    saving.set(symbol, c)
    try {
      const server = await api.drawings.change(symbol, c)
      saving.delete(symbol)
      edited(symbol)                                // a list asked for before this save is older than it
      if (!unsaved.size && !saving.size) set({ error: null })      // another symbol's may still be refused
      adopt(symbol, server)
      if (unsaved.has(symbol)) schedule(symbol, 0)
    } catch (e) {
      saving.delete(symbol)
      const later = unsaved.get(symbol)
      unsaved.set(symbol, later ? join(c, later) : c)
      fail(e, 'Drawings are not saved')
      // Refused, not lost: the same request would be refused again. It goes with the next edit.
      if (!(e instanceof ApiError && e.status === 400) || later) schedule(symbol, RETRY_MS)
    }
  }
  const put = (symbol: string, c: DrawingChange, stacks: Partial<Book>) => {
    patch(symbol, { list: applyTo(book(symbol).list, c), ...stacks })
    const before = unsaved.get(symbol)
    unsaved.set(symbol, before ? join(before, c) : c)
    edited(symbol)
    schedule(symbol, SAVE_MS)
  }

  if (typeof window !== 'undefined') window.addEventListener('pagehide', () => {
    for (const symbol of new Set([...saving.keys(), ...unsaved.keys()])) {
      // A save on its way may be cut off with the page, so it goes again.
      const a = saving.get(symbol), b = unsaved.get(symbol)
      const c = a && b ? join(a, b) : a ?? b
      if (!c) continue
      const parts = JSON.stringify(c).length < LAST_CALL_BYTES ? [c] : [{ upsert: [], remove: c.remove }, ...c.upsert.map(d => ({ upsert: [d], remove: [] }))]
      for (const p of parts) void api.drawings.change(symbol, p, true).catch(() => undefined)
    }
  })

  return {
    books: {},
    error: null,

    async load(symbol) {
      const edit = edits.get(symbol)
      try {
        const server = await api.drawings.list(symbol)
        if (!unsaved.size && !saving.size) set({ error: null })
        // Drawn on since it was asked: this answer is older than the chart, and the save brings a newer one.
        if (edits.get(symbol) === edit) adopt(symbol, server)
      } catch (e) { fail(e, 'Drawings did not load') }
    },

    change(symbol, c) {
      if (isEmpty(c)) return
      const b = book(symbol)
      put(symbol, c, { undo: [...b.undo, inverse(b.list, c)].slice(-UNDO_STEPS), redo: [] })
    },
    undo(symbol) {
      const b = book(symbol)
      const c = b.undo[b.undo.length - 1]
      if (c) put(symbol, c, { undo: b.undo.slice(0, -1), redo: [...b.redo, inverse(b.list, c)] })
    },
    redo(symbol) {
      const b = book(symbol)
      const c = b.redo[b.redo.length - 1]
      if (c) put(symbol, c, { redo: b.redo.slice(0, -1), undo: [...b.undo, inverse(b.list, c)] })
    },
  }
})
