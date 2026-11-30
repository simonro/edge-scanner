import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { applyStyle, applyTheme, isStyle, isTheme, readStyle, readTheme, THEMES, type StyleName, type ThemeName } from '../lib/theme'
import { cancelSpeech } from '../lib/audio'

interface SettingsState {
  theme: ThemeName
  style: StyleName
  menuHidden: boolean
  globalMute: boolean
  setTheme(t: ThemeName): void
  setStyle(s: StyleName): void
  cycleTheme(): void
  setMenuHidden(v: boolean): void
  setGlobalMute(v: boolean): void
}

export const useSettings = create<SettingsState>()(
  persist(
    (set, get) => ({
      theme: readTheme(),
      style: readStyle(),
      menuHidden: false,
      globalMute: false,
      setTheme(t) { applyTheme(t); set({ theme: t }) },
      setStyle(s) { applyStyle(s); set({ style: s }) },
      cycleTheme() {
        const order: ThemeName[] = THEMES.map(t => t.key)
        const next = order[(order.indexOf(get().theme) + 1) % order.length]
        get().setTheme(next)
      },
      setMenuHidden(v) { set({ menuHidden: v }) },   // the Workspace observes its own size
      setGlobalMute(v) { if (v) cancelSpeech(); set({ globalMute: v }) },
    }),
    {
      name: 'scanner-v2-settings',
      partialize: s => ({ theme: s.theme, style: s.style, menuHidden: s.menuHidden, globalMute: s.globalMute }),
      onRehydrateStorage: () => state => {
        if (!state) return
        // unknown persisted values (the V1 'warm') collapse onto the navy theme
        const t: ThemeName = isTheme(state.theme) ? state.theme : 'navy'
        state.theme = t
        applyTheme(t)
        const st: StyleName = isStyle(state.style) ? state.style : 'classic'
        state.style = st
        applyStyle(st)
      },
    },
  ),
)
