import { beforeEach, describe, expect, it } from 'vitest'
import { applyAccentFamily, applyThemePreference, readStoredAccent, readStoredTheme } from './theme.ts'

describe('theme and accent persistence', () => {
  beforeEach(() => {
    localStorage.clear()
    delete document.documentElement.dataset['theme']
    delete document.documentElement.dataset['accent']
    document.head.innerHTML = '<meta name="color-scheme" content="light dark">'
  })

  it('persists light and dark theme preferences and clears storage on system', () => {
    expect(readStoredTheme()).toBe('system')

    applyThemePreference('dark')
    expect(readStoredTheme()).toBe('dark')
    expect(document.documentElement.dataset['theme']).toBe('dark')
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe('dark')

    applyThemePreference('system')
    expect(readStoredTheme()).toBe('system')
    expect(document.documentElement.dataset['theme']).toBeUndefined()
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe('light dark')
  })

  it('persists non-default Cosmofi accents and clears data-accent on default halo', () => {
    expect(readStoredAccent()).toBe('halo')

    applyAccentFamily('life')
    expect(readStoredAccent()).toBe('life')
    expect(document.documentElement.dataset['accent']).toBe('life')

    applyAccentFamily('halo')
    expect(readStoredAccent()).toBe('halo')
    expect(document.documentElement.dataset['accent']).toBeUndefined()
  })
})
