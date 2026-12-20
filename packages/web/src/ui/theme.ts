export type ThemePreference = 'system' | 'light' | 'dark'

export type AccentFamily = 'halo' | 'life' | 'regolith' | 'afterglow' | 'unripe'

export interface AccentOption {
  id: AccentFamily
  label: string
  swatchLight: string
  swatchDark: string
}

const themeStorageKey = 'color-scheme'
const accentStorageKey = 'unicourse-accent'
const noteFontStorageKey = 'unicourse-note-font'
export const noteFontChangedEvent = 'unicourse-note-font-changed'

export const accentOptions: ReadonlyArray<AccentOption> = [
  { id: 'halo', label: '暮霭', swatchLight: '#696685', swatchDark: '#a19ec2' },
  { id: 'life', label: '松石', swatchLight: '#4c7663', swatchDark: '#7dad96' },
  { id: 'regolith', label: '赭石', swatchLight: '#8d6135', swatchDark: '#bd9976' },
  { id: 'afterglow', label: '晚霞', swatchLight: '#9a5255', swatchDark: '#dc8789' },
  { id: 'unripe', label: '青苔', swatchLight: '#6a7038', swatchDark: '#a0a77b' },
]

function isAccentFamily(value: string | null | undefined): value is AccentFamily {
  return accentOptions.some(option => option.id === value)
}

function persistDatasetSetting(storageKey: string, datasetKey: 'theme' | 'accent', value: string | null): void {
  if (value === null) {
    delete document.documentElement.dataset[datasetKey]
    try {
      localStorage.removeItem(storageKey)
    } catch {
      // Ignore storage errors
    }
    return
  }
  document.documentElement.dataset[datasetKey] = value
  try {
    localStorage.setItem(storageKey, value)
  } catch {
    // Ignore storage errors
  }
}

export function readStoredTheme(): ThemePreference {
  try {
    const raw = localStorage.getItem(themeStorageKey)
    if (raw === 'light' || raw === 'dark') {
      return raw
    }
  } catch {
    // Storage may be unavailable in restricted contexts
  }
  return 'system'
}

export function applyThemePreference(next: ThemePreference): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
  meta?.setAttribute('content', next === 'system' ? 'light dark' : next)
  persistDatasetSetting(themeStorageKey, 'theme', next === 'system' ? null : next)
}

export function readStoredAccent(): AccentFamily {
  try {
    const raw = localStorage.getItem(accentStorageKey)
    if (isAccentFamily(raw)) {
      return raw
    }
  } catch {
    // Storage may be unavailable in restricted contexts
  }
  return 'halo'
}

export function applyAccentFamily(next: AccentFamily): void {
  persistDatasetSetting(accentStorageKey, 'accent', next === 'halo' ? null : next)
}

export function readStoredHandFont(): boolean {
  try {
    return localStorage.getItem(noteFontStorageKey) !== 'sans'
  } catch {
    return true
  }
}

export function writeStoredHandFont(hand: boolean): void {
  try {
    localStorage.setItem(noteFontStorageKey, hand ? 'hand' : 'sans')
  } catch {
    // Ignore storage errors
  }
  window.dispatchEvent(new CustomEvent(noteFontChangedEvent, { detail: { hand } }))
}
