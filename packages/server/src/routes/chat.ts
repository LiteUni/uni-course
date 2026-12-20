import type { ServerRuntime } from '../context.ts'
import { zValidator } from '@hono/zod-validator'
import { askCourseAgent, chatMessages, chatThreads, hasText } from '@uni-course/core'
import { and, asc, desc, eq, lt, or } from 'drizzle-orm'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { isSafeId } from '../http/security.ts'
import { createSseEventWriter } from '../http/sse.ts'
import { courseExists, parseJsonArray } from './shared.ts'

const maxMessagePageLimit = 500

const askSchema = z.object({
  threadId: z.string().min(1).max(128).optional(),
  question: z.string().trim().min(1).max(32_000),
  scopeSourceIds: z.array(z.string().min(1).max(128)).max(200).optional(),
  model: z.string().trim().min(1).max(200).optional(),
})

export function createChatRoutes(runtime: ServerRuntime) {
  return new Hono()
    .get('/courses/:courseId/threads', c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId)) {
        return c.json({ error: '无效课程标识' }, 400)
      }
      const threads = runtime.database.db
        .select()
        .from(chatThreads)
        .where(eq(chatThreads.courseId, courseId))
        .orderBy(desc(chatThreads.updatedAt))
        .all()
      return c.json({ threads })
    })
    .get('/threads/:threadId/messages', c => {
      const threadId = c.req.param('threadId')
      if (!isSafeId(threadId)) {
        return c.json({ error: '无效对话标识' }, 400)
      }

      const rawLimit = c.req.query('limit')
      let limit: number | undefined
      if (rawLimit !== undefined) {
        if (!/^[1-9]\d*$/.test(rawLimit)) {
          return c.json({ error: '无效消息分页大小' }, 400)
        }
        const parsedLimit = Number(rawLimit)
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit > maxMessagePageLimit) {
          return c.json({ error: '无效消息分页大小' }, 400)
        }
        limit = parsedLimit
      }

      const beforeCreatedAt = c.req.query('beforeCreatedAt')
      const beforeId = c.req.query('beforeId')
      if ((beforeCreatedAt !== undefined) !== (beforeId !== undefined)) {
        return c.json({ error: '分页游标参数不完整' }, 400)
      }
      if (beforeCreatedAt !== undefined && (beforeCreatedAt.length === 0 || beforeCreatedAt.length > 128)) {
        return c.json({ error: '无效分页游标时间' }, 400)
      }
      if (beforeId !== undefined && !isSafeId(beforeId)) {
        return c.json({ error: '无效分页游标标识' }, 400)
      }

      const whereClause =
        beforeCreatedAt !== undefined && beforeId !== undefined
          ? and(
              eq(chatMessages.threadId, threadId),
              or(
                lt(chatMessages.createdAt, beforeCreatedAt),
                and(eq(chatMessages.createdAt, beforeCreatedAt), lt(chatMessages.id, beforeId)),
              ),
            )
          : eq(chatMessages.threadId, threadId)

      let hasMore = false
      const rows =
        limit !== undefined
          ? (() => {
              const fetched = runtime.database.db
                .select()
                .from(chatMessages)
                .where(whereClause)
                .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
                .limit(limit + 1)
                .all()
              hasMore = fetched.length > limit
              const page = hasMore ? fetched.slice(0, limit) : fetched
              page.reverse()
              return page
            })()
          : runtime.database.db
              .select()
              .from(chatMessages)
              .where(whereClause)
              .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id))
              .all()

      const messages = rows.map(m => ({
        id: m.id,
        threadId: m.threadId,
        role: m.role,
        contentMarkdown: m.contentMarkdown,
        citations: parseJsonArray<unknown>(m.citationsJson),
        trace: parseJsonArray<unknown>(m.traceJson),
        createdAt: m.createdAt,
      }))
      return c.json({ messages, hasMore })
    })
    .post('/courses/:courseId/chat', zValidator('json', askSchema), c => {
      const courseId = c.req.param('courseId')
      if (!isSafeId(courseId) || !courseExists(runtime.database, courseId)) {
        return c.json({ error: '课程不存在' }, 404)
      }
      const body = c.req.valid('json')
      if (hasText(body.threadId)) {
        if (!isSafeId(body.threadId)) {
          return c.json({ error: '无效对话线程标识' }, 400)
        }
        const thread = runtime.database.db
          .select({ id: chatThreads.id, courseId: chatThreads.courseId })
          .from(chatThreads)
          .where(eq(chatThreads.id, body.threadId))
          .get()
        if (!thread || thread.courseId !== courseId) {
          return c.json({ error: '对话线程不存在' }, 404)
        }
      }

      return streamSSE(c, async stream => {
        const abortController = new AbortController()
        const rawSignal = c.req.raw.signal
        const writer = createSseEventWriter(stream, {
          onError: () => abortController.abort(),
        })

        const abortGeneration = () => {
          abortController.abort()
          writer.abort()
        }

        if (rawSignal.aborted) {
          abortGeneration()
        } else {
          rawSignal.addEventListener('abort', abortGeneration, { once: true })
        }
        stream.onAbort(abortGeneration)

        try {
          if (abortController.signal.aborted) {
            return
          }
          const result = await askCourseAgent({
            database: runtime.database,
            gateway: runtime.gateway,
            courseId,
            ...(hasText(body.threadId) ? { threadId: body.threadId } : {}),
            question: body.question,
            ...(body.scopeSourceIds ? { scopeSourceIds: body.scopeSourceIds } : {}),
            ...(hasText(body.model) ? { model: body.model } : {}),
            signal: abortController.signal,
            onTrace: step => {
              if (!abortController.signal.aborted) {
                writer.enqueue('trace', JSON.stringify(step))
              }
            },
            onDelta: chunk => {
              if (!abortController.signal.aborted) {
                writer.enqueue('delta', JSON.stringify({ chunk }))
              }
            },
          })

          await writer.flush()
          if (!abortController.signal.aborted && !stream.aborted && !stream.closed) {
            await stream.writeSSE({
              event: 'done',
              data: JSON.stringify(result),
            })
          }
        } catch (error) {
          await writer.flush()
          if (!abortController.signal.aborted && !stream.aborted && !stream.closed) {
            console.error('Chat SSE error:', error)
            await stream.writeSSE({
              event: 'error',
              data: JSON.stringify({ message: '问答失败，请稍后重试' }),
            })
          }
        } finally {
          writer.abort()
          rawSignal.removeEventListener('abort', abortGeneration)
        }
      })
    })
}
