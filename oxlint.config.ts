import { oxlint } from '@mzwing/oxc-config'

export default oxlint({
  solid: true,
  typescript: true,
  ignores: ['**/dist/**', 'coverage/**', 'data/**'],
  settings: {
    solid: {
      version: 2,
    },
  },
})
