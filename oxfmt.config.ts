import { oxfmt } from '@mzwing/oxc-config'

export default oxfmt({
  ignores: ['**/dist/**', 'coverage/**', 'data/**', 'pnpm-lock.yaml'],
})
