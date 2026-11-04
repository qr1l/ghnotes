// Тема оформления: «система», «светлая» или «тёмная».
// Выбор хранится в localStorage и применяется атрибутом data-theme на <html>,
// чтобы CSS мог переключать палитру без перерисовки React.

export type ThemeMode = 'system' | 'light' | 'dark'

const STORAGE_KEY = 'ghnotes:theme'

export const DEFAULT_THEME: ThemeMode = 'system'

export function loadThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw
  } catch (error) {
    console.error('[theme] не удалось прочитать тему', error)
  }
  return DEFAULT_THEME
}

function prefersDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
}

export function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'system') return prefersDark() ? 'dark' : 'light'
  return mode
}

/** Применить тему к документу (и обновить theme-color для строки состояния). */
export function applyTheme(mode: ThemeMode): void {
  if (typeof document === 'undefined') return
  const resolved = resolveTheme(mode)
  document.documentElement.dataset.theme = resolved
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0e1116' : '#f4f6f9')
}

export function saveThemeMode(mode: ThemeMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode)
  } catch (error) {
    console.error('[theme] не удалось сохранить тему', error)
  }
}

/** Применить сохранённую тему и следить за сменой системной, пока выбрано «как в системе». */
export function initTheme(): void {
  applyTheme(loadThemeMode())
  try {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    query.addEventListener('change', () => {
      if (loadThemeMode() === 'system') applyTheme('system')
    })
  } catch (error) {
    console.error('[theme] не удалось подписаться на системную тему', error)
  }
}
