export type AriaBooleanish = boolean | 'true' | 'false'
export type AriaTriState = AriaBooleanish | 'mixed'

export function toAriaBoolean(value: AriaBooleanish | undefined): 'true' | 'false' | undefined {
  if (value === undefined) {
    return undefined
  }
  return value === true || value === 'true' ? 'true' : 'false'
}

export function toAriaTriState(value: AriaTriState | undefined): 'true' | 'false' | 'mixed' | undefined {
  if (value === 'mixed') {
    return 'mixed'
  }
  return toAriaBoolean(value)
}
