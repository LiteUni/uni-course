import type { ServerRuntime } from './context.ts'
import type { ConfinedFile } from './http/files.ts'
import type { Context, MiddlewareHandler } from 'hono'
import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { hasText } from '@uni-course/core'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { getMimeType } from 'hono/utils/mime'
import { computeFileEtag, matchesIfNoneMatch, resolveConfinedFile, serveFileWithHeaders } from './http/files.ts'
import { createLocalOriginGuard } from './http/security.ts'
import { createAssetRoutes } from './routes/assets.ts'
import { createChatRoutes } from './routes/chat.ts'
import { createCourseRoutes } from './routes/courses.ts'
import { createNoteRoutes } from './routes/notes.ts'
import { createPlanRoutes } from './routes/plans.ts'
import { createPracticeRoutes } from './routes/practice.ts'
import { createSettingsRoutes } from './routes/settings.ts'
import { createSourceRoutes } from './routes/sources.ts'
import { createTreeRoutes } from './routes/tree.ts'

const defaultApiBodyLimitBytes = 2 * 1024 * 1024
const uploadPathPattern = /^\/api\/courses\/[^/]+\/sources\/upload$/
const attemptPathPattern = /^\/api\/courses\/[^/]+\/problems\/[^/]+\/attempt$/
const indexContentSecurityPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; font-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

interface CachedIndexHtml {
  path: string
  mtimeNs: bigint
  ino: bigint
  sizeBigInt: bigint
  html: string
}

interface ResolvedDistDir {
  rawDir: string
  realDir: string
}

function getWebDistCandidates(explicitDir?: string): string[] {
  if (hasText(explicitDir)) {
    return [explicitDir]
  }
  return [
    path.resolve(import.meta.dirname, '../../web/dist'),
    path.resolve(process.cwd(), 'packages/web/dist'),
    path.resolve(process.cwd(), '../web/dist'),
  ]
}

function decodeStaticPath(rawPath: string): string | undefined {
  if (rawPath.includes('%00')) {
    return undefined
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    return undefined
  }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.startsWith('//')) {
    return undefined
  }
  const segments = decoded.split('/')
  if (segments.some(seg => seg === '.' || seg === '..')) {
    return undefined
  }
  return decoded
}

export function createApp(runtime: ServerRuntime, options?: { webDistDir?: string; allowedHosts?: readonly string[] }) {
  const defaultBodyLimit = bodyLimit({
    maxSize: defaultApiBodyLimitBytes,
    onError: c => c.json({ error: '请求体过大' }, 413),
  })
  const apiBodyLimitMiddleware: MiddlewareHandler = async (c, next) =>
    uploadPathPattern.test(c.req.path) || attemptPathPattern.test(c.req.path) ? next() : defaultBodyLimit(c, next)

  const api = new Hono()
    .get('/health', c => c.json({ ok: true }))
    .route('/courses', createCourseRoutes(runtime))
    .route('/', createSourceRoutes(runtime))
    .route('/', createTreeRoutes(runtime))
    .route('/', createAssetRoutes(runtime))
    .route('/', createChatRoutes(runtime))
    .route('/', createNoteRoutes(runtime))
    .route('/', createPlanRoutes(runtime))
    .route('/', createPracticeRoutes(runtime))
    .route('/settings', createSettingsRoutes(runtime))

  const app = new Hono()

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return err.getResponse()
    }
    console.error(err)
    return c.req.path === '/api' || c.req.path.startsWith('/api/')
      ? c.json({ error: '服务器内部错误' }, 500)
      : c.text('Internal Server Error', 500)
  })

  app.use('*', createLocalOriginGuard(options?.allowedHosts ? { allowedHosts: options.allowedHosts } : undefined))
  app.use('/api/*', apiBodyLimitMiddleware)

  app.route('/api', api)

  const candidates = getWebDistCandidates(options?.webDistDir)
  let cachedDistDir: ResolvedDistDir | undefined
  let distDirPromise: Promise<ResolvedDistDir | undefined> | undefined
  let cachedHtml: CachedIndexHtml | undefined
  let inFlightHtmlKey = ''
  let inFlightHtmlRead: Promise<string | undefined> | undefined

  async function resolveDistDir(): Promise<ResolvedDistDir | undefined> {
    if (cachedDistDir) {
      return cachedDistDir
    }
    if (distDirPromise !== undefined) {
      return distDirPromise
    }
    const pending = (async (): Promise<ResolvedDistDir | undefined> => {
      for (const dir of candidates) {
        try {
          const realDir = await realpath(dir)
          const indexFile = await resolveConfinedFile(dir, 'index.html', realDir)
          if (indexFile) {
            cachedDistDir = { rawDir: dir, realDir }
            return cachedDistDir
          }
        } catch {
          // Ignore missing candidate directory
        }
      }
      return undefined
    })()
    distDirPromise = pending
    try {
      return await pending
    } finally {
      if (distDirPromise === pending) {
        distDirPromise = undefined
      }
    }
  }

  async function readHtmlBodyCached(file: ConfinedFile, etag: string): Promise<string | undefined> {
    if (
      cachedHtml &&
      cachedHtml.path === file.absPath &&
      cachedHtml.mtimeNs === file.mtimeNs &&
      cachedHtml.ino === file.ino &&
      cachedHtml.sizeBigInt === file.sizeBigInt
    ) {
      return cachedHtml.html
    }
    const readKey = `${file.absPath}:${etag}`
    if (inFlightHtmlRead !== undefined && inFlightHtmlKey === readKey) {
      return inFlightHtmlRead
    }
    const pending = readFile(file.absPath, 'utf8')
      .then(html => {
        cachedHtml = {
          path: file.absPath,
          mtimeNs: file.mtimeNs,
          ino: file.ino,
          sizeBigInt: file.sizeBigInt,
          html,
        }
        return html
      })
      .catch(() => {
        cachedHtml = undefined
        return undefined
      })
    inFlightHtmlKey = readKey
    inFlightHtmlRead = pending
    try {
      return await pending
    } finally {
      if (inFlightHtmlRead === pending) {
        inFlightHtmlRead = undefined
        inFlightHtmlKey = ''
      }
    }
  }

  async function respondWithIndexHtml(c: Context, dist: ResolvedDistDir): Promise<Response> {
    const file: ConfinedFile | undefined = await resolveConfinedFile(dist.rawDir, 'index.html', dist.realDir)
    if (!file) {
      if (!hasText(options?.webDistDir)) {
        cachedDistDir = undefined
      }
      cachedHtml = undefined
      return c.notFound()
    }
    const etag = computeFileEtag(file.ino, file.sizeBigInt, file.mtimeNs)
    const headers: Record<string, string> = {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': indexContentSecurityPolicy,
    }
    if (matchesIfNoneMatch(c.req.header('if-none-match'), etag)) {
      return new Response(null, { status: 304, headers })
    }
    headers['Content-Length'] = String(file.size)
    if (c.req.method === 'HEAD') {
      return new Response(null, { status: 200, headers })
    }
    const html = await readHtmlBodyCached(file, etag)
    return html !== undefined ? new Response(html, { status: 200, headers }) : c.notFound()
  }

  app.get('*', async c => {
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) {
      return c.notFound()
    }
    const decodedPath = decodeStaticPath(c.req.path)
    if (decodedPath === undefined) {
      return c.notFound()
    }
    const dist = await resolveDistDir()
    if (!dist) {
      return c.notFound()
    }

    const relPath = decodedPath.replace(/^\/+/, '')
    if (relPath !== '' && relPath !== 'index.html' && !relPath.endsWith('/')) {
      const staticFile = await resolveConfinedFile(dist.rawDir, relPath, dist.realDir)
      if (staticFile) {
        return serveFileWithHeaders(c, staticFile, {
          contentType: getMimeType(staticFile.absPath) ?? 'application/octet-stream',
          cacheControl: decodedPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        })
      }
    }

    if (decodedPath.startsWith('/assets/')) {
      return c.notFound()
    }

    return respondWithIndexHtml(c, dist)
  })

  return app
}

export type AppType = ReturnType<typeof createApp>
