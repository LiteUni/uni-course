import type { AppDatabase } from '@uni-course/core'
import { MagpieGateway, openAppDatabase, resolveDataDir } from '@uni-course/core'
import { IngestionQueue } from './jobs.ts'

export interface ServerRuntime {
  database: AppDatabase
  gateway: MagpieGateway
  jobQueue: IngestionQueue
  close: () => void
}

export function createServerRuntime(options?: { dataDir?: string; dbPathOverride?: string }): ServerRuntime {
  const dataDir = resolveDataDir(options?.dataDir)
  const database = openAppDatabase(dataDir, options?.dbPathOverride)
  const gateway = new MagpieGateway(() => database.getGatewaySettings())
  const jobQueue = new IngestionQueue(database, gateway)

  return {
    database,
    gateway,
    jobQueue,
    close: () => database.close(),
  }
}
