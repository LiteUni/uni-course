import type { AppDatabase } from './db/database.ts'
import type { AddressInfo } from 'node:net'
import { Buffer } from 'node:buffer'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { openAppDatabase } from './db/database.ts'
import { courseNodes, courses, problems, sources } from './db/schema.ts'

export function createTestResources() {
  const tempDirs: string[] = []
  const databases: AppDatabase[] = []

  return {
    makeTempDir(prefix: string): string {
      const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
      tempDirs.push(dir)
      return dir
    },
    openTestDb(prefix: string): { dir: string; database: AppDatabase } {
      const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
      tempDirs.push(dir)
      const database = openAppDatabase(dir)
      databases.push(database)
      return { dir, database }
    },
    cleanup(): void {
      while (databases.length > 0) {
        databases.pop()!.close()
      }
      while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
      }
    },
  }
}

export async function withHttpJsonServer<T>(
  handler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void,
  run: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      handler(req, body, res)
    })
  })
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  try {
    const port = (srv.address() as AddressInfo).port
    return await run(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
}

export function seedCourse(
  database: AppDatabase,
  row: { id: string; name: string; term?: string; description?: string; createdAt?: string },
): void {
  database.db
    .insert(courses)
    .values({
      id: row.id,
      name: row.name,
      term: row.term ?? '2026秋',
      description: row.description ?? '',
      createdAt: row.createdAt ?? '2026-01-01T00:00:00Z',
    })
    .run()
}

export function seedSource(
  database: AppDatabase,
  row: Partial<typeof sources.$inferInsert> & Pick<typeof sources.$inferInsert, 'id' | 'courseId' | 'kind' | 'title'>,
): void {
  database.db
    .insert(sources)
    .values({
      originalFilename: `${row.id}.pdf`,
      contentHash: `hash-${row.id}`,
      assetRelPath: `assets/${row.courseId}/${row.id}.pdf`,
      mimeType: row.kind === 'audio' ? 'audio/mpeg' : 'application/pdf',
      pageCount: 0,
      durationSec: 0,
      puaWarning: false,
      status: 'ready',
      progressMessage: 'ok',
      errorMessage: '',
      createdAt: '2026-01-01T00:00:00Z',
      ...row,
    })
    .run()
}

export function seedCourseNode(
  database: AppDatabase,
  row: Partial<typeof courseNodes.$inferInsert> & Pick<typeof courseNodes.$inferInsert, 'id' | 'courseId' | 'title'>,
): void {
  database.db
    .insert(courseNodes)
    .values({
      sourceId: null,
      parentId: null,
      orderIndex: 1,
      level: 1,
      kind: 'chapter',
      summary: '',
      keyFormulasJson: '[]',
      prerequisitesJson: '[]',
      pageStart: null,
      pageEnd: null,
      timeStartSec: null,
      timeEndSec: null,
      ...row,
    })
    .run()
}

export function seedProblem(
  database: AppDatabase,
  row: Partial<typeof problems.$inferInsert> &
    Pick<typeof problems.$inferInsert, 'id' | 'courseId' | 'problemCode' | 'stemMarkdown'>,
): void {
  database.db
    .insert(problems)
    .values({
      sourceId: null,
      nodeIdsJson: '[]',
      origin: 'corpus',
      visualDescription: '',
      cropImageRelPath: null,
      pageNumber: null,
      bboxJson: null,
      answerMarkdown: '',
      solutionMarkdown: '',
      verificationCode: '',
      targetWeaknessId: null,
      createdAt: '2026-01-01T00:00:00Z',
      ...row,
    })
    .run()
}
