import type { ServerRuntime } from '../context.ts'
import { zValidator } from '@hono/zod-validator'
import { gatewaySettingsSchema } from '@uni-course/core'
import { Hono } from 'hono'
import { validateGatewayBaseUrl } from '../http/security.ts'

const settingsInputSchema = gatewaySettingsSchema.superRefine((val, ctx) => {
  const err = validateGatewayBaseUrl(val.baseUrl)
  if (err !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['baseUrl'],
      message: err,
    })
  }
})

export function createSettingsRoutes(runtime: ServerRuntime) {
  return new Hono()
    .get('/', c => {
      c.header('Cache-Control', 'no-store')
      c.header('Pragma', 'no-cache')
      return c.json({ settings: runtime.database.getGatewaySettings() })
    })
    .put('/', zValidator('json', settingsInputSchema), c => {
      c.header('Cache-Control', 'no-store')
      c.header('Pragma', 'no-cache')
      const saved = runtime.database.saveGatewaySettings(c.req.valid('json'))
      return c.json({ settings: saved })
    })
    .get('/models', async c => {
      const settings = runtime.database.getGatewaySettings()
      const err = validateGatewayBaseUrl(settings.baseUrl)
      if (err !== undefined) {
        return c.json({ error: err }, 400)
      }
      const models = await runtime.gateway.listModels()
      return c.json({ models })
    })
}
