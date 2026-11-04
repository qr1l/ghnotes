import { useState } from 'react'
import { applyTheme, loadThemeMode, saveThemeMode, type ThemeMode } from '../theme'

// Переключатель оформления: «как в системе», светлая, тёмная.
// Тема применяется сразу и запоминается в localStorage.

const OPTIONS: { mode: ThemeMode; label: string; glyph: string }[] = [
  { mode: 'system', label: 'Авто', glyph: '◐' },
  { mode: 'light', label: 'Светлая', glyph: '☀' },
  { mode: 'dark', label: 'Тёмная', glyph: '☾' }
]

export function ThemeSwitcher() {
  const [mode, setMode] = useState<ThemeMode>(() => loadThemeMode())

  const choose = (next: ThemeMode) => {
    setMode(next)
    saveThemeMode(next)
    applyTheme(next)
  }

  return (
    <div className="segmented" role="group" aria-label="Оформление">
      {OPTIONS.map((option) => (
        <button
          key={option.mode}
          type="button"
          className="segmented-button"
          aria-pressed={mode === option.mode}
          title={`Оформление: ${option.label.toLowerCase()}`}
          onClick={() => choose(option.mode)}
        >
          <span className="segmented-glyph" aria-hidden="true">{option.glyph}</span>
          <span className="segmented-label">{option.label}</span>
        </button>
      ))}
    </div>
  )
}
