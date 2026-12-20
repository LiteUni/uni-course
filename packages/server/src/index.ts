import process from 'node:process'
import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { createServerRuntime } from './context.ts'

const parsedPort = Number(process.env['UNICOURSE_PORT'] ?? '3847')
const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 3847
const hostname = process.env['UNICOURSE_HOST'] ?? '127.0.0.1'

const runtime = createServerRuntime()
const app = createApp(runtime, { allowedHosts: [hostname] })

const server = serve(
  {
    fetch: app.fetch,
    port,
    hostname,
  },
  info => {
    process.stdout.write(`UniCourse server listening on http://${hostname}:${info.port}\n`)
  },
)

let shuttingDown = false

function shutdown() {
  if (shuttingDown) {
    return
  }
  shuttingDown = true
  server.close(() => {
    runtime.close()
    process.exit(0)
  })
  if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
    server.closeAllConnections()
  }
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
