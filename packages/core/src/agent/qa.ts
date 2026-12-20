import type { AppDatabase } from '../db/database.ts'
import type { ChatContentPart, ChatMessageInput, GatewayTokenUsage, MagpieGateway } from '../gateway/client.ts'
import type { ValidatedCitation } from './citations.ts'
import type { AgentTraceStep } from './tools.ts'
import type { PersistedMediaDescriptor, PersistedWireEntry } from './transcript.ts'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { hasText } from '../config/settings.ts'
import { chatMessages, chatThreads, courses, sources } from '../db/schema.ts'
import { extractAndValidateCitations } from './citations.ts'
import { executeQaTool, getQaToolDefinitions } from './tools.ts'
import { buildQaSystemPrompt, loadRehydratedHistory, stripReasoningContent } from './transcript.ts'

const maxToolRounds = 4
const maxToolCallsPerRound = 8
const maxSessionMediaParts = 24
const maxQuestionChars = 32_000
const mediaIntroText = '以上工具请求的原始视觉页面或原始课堂音频切片如下，请直接结合它们核实符号、图形和原话后继续：'
const synthesisDirectiveText =
  '工具调用轮次已达上限，请停止调用工具，直接基于以上已检索的课程资料与原图/音频证据给出完整严谨的回答。'

export interface QaUsageSummary {
  promptTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  completionTokens: number
  totalTokens: number
  cacheHitRate: number
  llmCalls: number
}

export interface QaAskInput {
  database: AppDatabase
  gateway: MagpieGateway
  courseId: string
  threadId?: string
  question: string
  scopeSourceIds?: string[]
  model?: string
  onTrace?: (step: AgentTraceStep) => void
  onDelta?: (chunk: string) => void
  signal?: AbortSignal
}

export interface QaAskResult {
  threadId: string
  messageId: string
  markdown: string
  citations: ValidatedCitation[]
  trace: AgentTraceStep[]
  modelUsed: string
  usage: QaUsageSummary
}

export async function askCourseAgent(input: QaAskInput): Promise<QaAskResult> {
  input.signal?.throwIfAborted()

  const { database, gateway, courseId } = input
  const question = input.question.slice(0, maxQuestionChars)
  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()

  const course = database.db
    .select({ id: courses.id, name: courses.name, term: courses.term })
    .from(courses)
    .where(eq(courses.id, courseId))
    .get()
  if (!course) {
    throw new Error(`Course not found: ${courseId}`)
  }

  const isNewThread = !hasText(input.threadId)
  const threadId = isNewThread ? randomUUID() : input.threadId!

  if (!isNewThread) {
    const existingThread = database.db
      .select({ id: chatThreads.id, courseId: chatThreads.courseId })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
      .get()
    if (!existingThread || existingThread.courseId !== courseId) {
      throw new Error(`Chat thread not found in course: ${threadId}`)
    }
  }

  const history = isNewThread ? [] : await loadRehydratedHistory(database, threadId, input.signal)

  const requestedScopeIds = (input.scopeSourceIds ?? []).filter(hasText).slice(0, 50)
  const validScopeSourceIds =
    requestedScopeIds.length > 0
      ? database.db
          .select({ id: sources.id })
          .from(sources)
          .where(and(eq(sources.courseId, courseId), inArray(sources.id, requestedScopeIds)))
          .all()
          .map(s => s.id)
      : []

  const scopeNotice =
    validScopeSourceIds.length > 0
      ? `\n\n[检索范围限定] 仅围绕以下 sourceIds 检索作答：${validScopeSourceIds.join(', ')}`
      : ''

  const enableWebSearch = hasText(database.getGatewaySettings().exaApiKey.trim())
  const tools = getQaToolDefinitions({ enableWebSearch })
  const systemPrompt = buildQaSystemPrompt(database, course, enableWebSearch)
  const userPromptContent = `${question}${scopeNotice}`
  const cacheKey = `unicourse:qa:${courseId}:${threadId}`

  const messages: ChatMessageInput[] = [
    { role: 'system', content: systemPrompt },
    ...history,
    { role: 'user', content: userPromptContent },
  ]
  const assistantWireEntries: PersistedWireEntry[] = []

  const trace: AgentTraceStep[] = []
  const recordTrace = (step: AgentTraceStep) => {
    trace.push(step)
    input.onTrace?.(step)
  }

  let promptTokens = 0
  let cachedTokens = 0
  let cacheWriteTokens = 0
  let completionTokens = 0
  let totalTokens = 0
  let llmCalls = 0
  const recordUsage = (usage: GatewayTokenUsage | undefined) => {
    llmCalls += 1
    if (!usage) {
      return
    }
    promptTokens += usage.promptTokens
    cachedTokens += usage.cachedTokens
    cacheWriteTokens += usage.cacheWriteTokens
    completionTokens += usage.completionTokens
    totalTokens += usage.totalTokens
  }

  let rawAnswer = ''
  let modelUsed = ''
  const trimmedModel = hasText(input.model) ? input.model.trim() : ''
  const modelOverride = hasText(trimmedModel) ? { model: trimmedModel } : {}
  const signalOption = input.signal ? { signal: input.signal } : {}
  const imageDataUrlCache = new Map<string, string>()
  let totalQueuedMediaParts = 0

  for (let round = 0; round < maxToolRounds; round += 1) {
    input.signal?.throwIfAborted()

    const completionParams = {
      role: 'chat' as const,
      ...modelOverride,
      ...signalOption,
      cacheKey,
      messages,
      tools,
      timeoutMs: 120_000,
    }
    const completion = input.onDelta
      ? await gateway.streamChatCompletionWithTools({ ...completionParams, onContentDelta: input.onDelta })
      : await gateway.chatCompletion(completionParams)
    recordUsage(completion.usage)
    modelUsed = completion.modelUsed

    if (completion.toolCalls.length === 0) {
      rawAnswer = completion.content
      break
    }

    messages.push(completion.message)
    assistantWireEntries.push({ kind: 'message', message: stripReasoningContent(completion.message) })
    const queuedMediaParts: ChatContentPart[] = []
    const queuedMediaDescriptors: PersistedMediaDescriptor[] = []
    let remainingMediaParts = Math.max(0, maxSessionMediaParts - totalQueuedMediaParts)

    for (const [callIndex, tc] of completion.toolCalls.entries()) {
      input.signal?.throwIfAborted()

      if (callIndex >= maxToolCallsPerRound) {
        const limitMsg: ChatMessageInput = {
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify({ error: `Tool call limit (${maxToolCallsPerRound}) exceeded for a single round` }),
        }
        messages.push(limitMsg)
        assistantWireEntries.push({ kind: 'message', message: limitMsg })
        continue
      }

      const toolContext = {
        database,
        gateway,
        courseId,
        queuedMediaParts,
        queuedMediaDescriptors,
        remainingMediaParts,
        imageDataUrlCache,
        ...(validScopeSourceIds.length > 0 ? { scopeSourceIds: validScopeSourceIds } : {}),
        onTrace: recordTrace,
        ...signalOption,
      }
      const toolOutput = await executeQaTool(toolContext, tc.function.name, tc.function.arguments)
      remainingMediaParts = toolContext.remainingMediaParts
      const toolMsg: ChatMessageInput = {
        role: 'tool',
        tool_call_id: tc.id,
        content: toolOutput,
      }
      messages.push(toolMsg)
      assistantWireEntries.push({ kind: 'message', message: toolMsg })
    }

    const remainingMediaBudget = Math.max(0, maxSessionMediaParts - totalQueuedMediaParts)
    const boundedMediaParts = queuedMediaParts.slice(0, remainingMediaBudget)
    const boundedDescriptors = queuedMediaDescriptors.slice(0, Math.floor(boundedMediaParts.length / 2))
    if (boundedMediaParts.length > 0) {
      totalQueuedMediaParts += boundedMediaParts.length
      // Pass visual pages & raw audio via user turn so OpenAI->Gemini bridges preserve media parts
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: mediaIntroText }, ...boundedMediaParts],
      })
      assistantWireEntries.push({
        kind: 'media_user',
        introText: mediaIntroText,
        descriptors: boundedDescriptors,
      })
    }

    if (round === maxToolRounds - 1) {
      input.signal?.throwIfAborted()
      const synthesisMsg: ChatMessageInput = { role: 'user', content: synthesisDirectiveText }
      messages.push(synthesisMsg)
      assistantWireEntries.push({ kind: 'message', message: synthesisMsg })
      // Keep tools on the synthesis call so upstream prompt tokenization retains the cached prefix
      if (input.onDelta) {
        const streamed = await gateway.streamChatCompletion({
          role: 'chat',
          ...modelOverride,
          ...signalOption,
          cacheKey,
          messages,
          tools,
          onDelta: input.onDelta,
        })
        recordUsage(streamed.usage)
        rawAnswer = streamed.fullContent
        modelUsed = streamed.modelUsed
      } else {
        const finalTurn = await gateway.chatCompletion({
          role: 'chat',
          ...modelOverride,
          ...signalOption,
          cacheKey,
          messages,
          tools,
          timeoutMs: 120_000,
        })
        recordUsage(finalTurn.usage)
        rawAnswer = finalTurn.content
        modelUsed = finalTurn.modelUsed
      }
    }
  }

  input.signal?.throwIfAborted()
  assistantWireEntries.push({ kind: 'message', message: { role: 'assistant', content: rawAnswer } })

  const { cleanMarkdown, citations } = extractAndValidateCitations(database, courseId, rawAnswer)
  const assistantMsgId = randomUUID()
  const finishedAt = new Date(Math.max(Date.now(), startedAtMs + 1)).toISOString()
  const userWireEntries: PersistedWireEntry[] = [
    { kind: 'message', message: { role: 'user', content: userPromptContent } },
  ]

  database.sqlite.transaction(() => {
    if (isNewThread) {
      database.db
        .insert(chatThreads)
        .values({
          id: threadId,
          courseId,
          title: question.trim().slice(0, 48) || '课程问答',
          createdAt: startedAt,
          updatedAt: finishedAt,
        })
        .run()
    } else {
      database.db.update(chatThreads).set({ updatedAt: finishedAt }).where(eq(chatThreads.id, threadId)).run()
    }

    database.db
      .insert(chatMessages)
      .values([
        {
          id: randomUUID(),
          threadId,
          courseId,
          role: 'user',
          contentMarkdown: question,
          citationsJson: '[]',
          traceJson: '[]',
          wireMessagesJson: JSON.stringify(userWireEntries),
          createdAt: startedAt,
        },
        {
          id: assistantMsgId,
          threadId,
          courseId,
          role: 'assistant',
          contentMarkdown: cleanMarkdown,
          citationsJson: JSON.stringify(citations),
          traceJson: JSON.stringify(trace),
          wireMessagesJson: JSON.stringify(assistantWireEntries),
          createdAt: finishedAt,
        },
      ])
      .run()
  })()

  return {
    threadId,
    messageId: assistantMsgId,
    markdown: cleanMarkdown,
    citations,
    trace,
    modelUsed,
    usage: {
      promptTokens,
      cachedTokens,
      cacheWriteTokens,
      completionTokens,
      totalTokens,
      cacheHitRate: promptTokens > 0 ? cachedTokens / promptTokens : 0,
      llmCalls,
    },
  }
}
