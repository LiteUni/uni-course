import type { GatewayModelRole, GatewaySettings } from '../config/settings.ts'
import type { ZodType } from 'zod'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import {
  defaultChatFallbacks,
  defaultChatModel,
  defaultIngestFallbacks,
  defaultIngestModel,
  defaultReasoningFallbacks,
  defaultReasoningModel,
  hasText,
} from '../config/settings.ts'
import { GatewayHttpError, GatewayUrlError, requestGatewayJson, requestGatewaySse } from './http.ts'

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'input_audio'; input_audio: { data: string; format: 'wav' | 'mp3' } }

export interface GatewayToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export interface ChatMessageInput {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ChatContentPart[] | null
  reasoning_content?: string | null
  tool_calls?: GatewayToolCall[]
  tool_call_id?: string
}

export interface GatewayTokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedTokens: number
  cacheWriteTokens: number
}

export interface ChatToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface GatewayModelEntry {
  id: string
  displayName: string
  type: string
  inputModalities: string[]
}

export interface ChatCompletionParams {
  messages: ChatMessageInput[]
  role?: GatewayModelRole
  model?: string
  tools?: ChatToolDefinition[]
  toolChoice?: 'auto' | 'none'
  cacheKey?: string
  temperature?: number
  maxTokens?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ChatCompletionResult {
  modelUsed: string
  message: ChatMessageInput
  content: string
  toolCalls: GatewayToolCall[]
  usage?: GatewayTokenUsage
}

interface RawSseChunk {
  model?: string
  usage?: unknown
  choices?: Array<{
    delta?: {
      content?: string
      reasoning_content?: string
      reasoning?: string
      tool_calls?: Array<{
        index?: number
        id?: string
        function?: {
          name?: string
          arguments?: string
        }
      }>
    }
  }>
}

const maxToolCallSlots = 256

const chatCompletionResponseSchema = z.object({
  model: z.string().optional(),
  choices: z.array(
    z.object({
      message: z.object({
        role: z.literal('assistant').optional(),
        content: z.string().nullable().optional(),
        tool_calls: z
          .array(
            z.object({
              id: z.string(),
              type: z.literal('function'),
              function: z.object({
                name: z.string(),
                arguments: z.string(),
              }),
            }),
          )
          .optional(),
      }),
      finish_reason: z.string().nullable().optional(),
    }),
  ),
})

const embeddingResponseSchema = z.object({
  data: z.array(
    z.object({
      index: z.number(),
      embedding: z.array(z.number()),
    }),
  ),
})

const modelsListResponseSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      display_name: z.string().optional(),
      type: z.string().optional(),
      modalities: z
        .object({
          input: z.array(z.string()).optional(),
        })
        .optional(),
    }),
  ),
})

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

function isRetryableGatewayError(error: unknown): boolean {
  return (
    (error instanceof GatewayHttpError && isRetryableStatus(error.status)) ||
    (!(error instanceof GatewayHttpError) && !(error instanceof GatewayUrlError) && !(error instanceof z.ZodError))
  )
}

function extractJsonText(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('```')) {
    const firstNewline = trimmed.indexOf('\n')
    const lastFence = trimmed.lastIndexOf('```')
    if (firstNewline !== -1 && lastFence > firstNewline) {
      return trimmed.slice(firstNewline + 1, lastFence).trim()
    }
  }
  const firstObj = trimmed.indexOf('{')
  const firstArr = trimmed.indexOf('[')
  if (firstObj === -1 && firstArr === -1) {
    return trimmed
  }
  const start = firstObj === -1 ? firstArr : firstArr === -1 ? firstObj : Math.min(firstObj, firstArr)
  const openChar = trimmed[start]
  const closeChar = openChar === '[' ? ']' : '}'
  const end = trimmed.lastIndexOf(closeChar)
  if (end > start) {
    return trimmed.slice(start, end + 1)
  }
  return trimmed
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '')
}

const maxSseContentChars = 32 * 1024 * 1024
const unsupportedFieldPattern = /prompt_cache_key|stream_options|extra_forbidden|unrecognized|unknown field/i
const unsupportedUserFieldPattern = /\buser\b|extra_forbidden/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readNonNegativeFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function parseGatewayTokenUsage(rawChunkOrResponse: unknown): GatewayTokenUsage | undefined {
  if (!isRecord(rawChunkOrResponse)) {
    return undefined
  }
  const usage = rawChunkOrResponse['usage']
  if (!isRecord(usage)) {
    return undefined
  }
  const promptTokens = readNonNegativeFiniteNumber(usage['prompt_tokens'])
  if (promptTokens === undefined) {
    return undefined
  }
  const completionTokens = readNonNegativeFiniteNumber(usage['completion_tokens']) ?? 0
  const totalTokens = readNonNegativeFiniteNumber(usage['total_tokens']) ?? promptTokens + completionTokens
  const promptDetails = isRecord(usage['prompt_tokens_details']) ? usage['prompt_tokens_details'] : undefined
  const opencode = isRecord(usage['opencode']) ? usage['opencode'] : undefined
  const opencodeTokens = opencode && isRecord(opencode['tokens']) ? opencode['tokens'] : undefined

  const cachedTokens =
    readNonNegativeFiniteNumber(promptDetails?.['cached_tokens']) ??
    readNonNegativeFiniteNumber(usage['prompt_cache_hit_tokens']) ??
    readNonNegativeFiniteNumber(usage['cache_read_input_tokens']) ??
    readNonNegativeFiniteNumber(opencodeTokens?.['cache_read']) ??
    0

  const opencodeCacheWrite5m = readNonNegativeFiniteNumber(opencodeTokens?.['cache_write_5m'])
  const opencodeCacheWrite1h = readNonNegativeFiniteNumber(opencodeTokens?.['cache_write_1h'])
  const opencodeCacheWrite =
    opencodeCacheWrite5m !== undefined || opencodeCacheWrite1h !== undefined
      ? (opencodeCacheWrite5m ?? 0) + (opencodeCacheWrite1h ?? 0)
      : undefined

  const cacheWriteTokens =
    readNonNegativeFiniteNumber(promptDetails?.['cache_write_tokens']) ??
    readNonNegativeFiniteNumber(usage['cache_creation_input_tokens']) ??
    opencodeCacheWrite ??
    0

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    cacheWriteTokens,
  }
}

function mergeTokenUsage(
  first: GatewayTokenUsage | undefined,
  second: GatewayTokenUsage | undefined,
): GatewayTokenUsage | undefined {
  if (!first) {
    return second
  }
  if (!second) {
    return first
  }
  return {
    promptTokens: first.promptTokens + second.promptTokens,
    completionTokens: first.completionTokens + second.completionTokens,
    totalTokens: first.totalTokens + second.totalTokens,
    cachedTokens: first.cachedTokens + second.cachedTokens,
    cacheWriteTokens: first.cacheWriteTokens + second.cacheWriteTokens,
  }
}

function stripUnsupportedOptionalFields(
  body: Record<string, unknown>,
  error: unknown,
): Record<string, unknown> | undefined {
  if (!(error instanceof GatewayHttpError) || (error.status !== 400 && error.status !== 422)) {
    return undefined
  }
  if (!unsupportedFieldPattern.test(error.message)) {
    return undefined
  }
  const nextBody = { ...body }
  let changed = false
  for (const field of ['prompt_cache_key', 'stream_options']) {
    if (field in nextBody) {
      delete nextBody[field]
      changed = true
    }
  }
  if (unsupportedUserFieldPattern.test(error.message) && 'user' in nextBody) {
    delete nextBody['user']
    changed = true
  }
  return changed ? nextBody : undefined
}

export class MagpieGateway {
  private readonly getSettings: () => GatewaySettings

  constructor(getSettings: () => GatewaySettings) {
    this.getSettings = getSettings
  }

  private headers(apiKey: string, cacheKey?: string): Record<string, string> {
    return hasText(cacheKey)
      ? { Authorization: `Bearer ${apiKey}`, 'x-session-id': cacheKey }
      : { Authorization: `Bearer ${apiKey}` }
  }

  private resolvePrimaryModel(settings: GatewaySettings, role: GatewayModelRole): string {
    if (role === 'ingest') {
      return settings.ingestModel
    }
    if (role === 'chat') {
      return settings.chatModel
    }
    return settings.reasoningModel
  }

  private resolveRequestTarget(
    role: GatewayModelRole | undefined,
    explicitModel: string | undefined,
  ): { settings: GatewaySettings; candidates: string[]; completionsUrl: string } {
    const settings = this.getSettings()
    const modelRole = role ?? 'reasoning'
    const primary = explicitModel ?? this.resolvePrimaryModel(settings, modelRole)
    const roleDefaults =
      modelRole === 'ingest'
        ? { primary: defaultIngestModel, fallbacks: defaultIngestFallbacks }
        : modelRole === 'chat'
          ? { primary: defaultChatModel, fallbacks: defaultChatFallbacks }
          : { primary: defaultReasoningModel, fallbacks: defaultReasoningFallbacks }
    const candidates =
      !hasText(explicitModel) && primary === roleDefaults.primary
        ? [primary, ...roleDefaults.fallbacks.filter(m => m !== primary)]
        : [primary]
    return {
      settings,
      candidates,
      completionsUrl: `${normalizeBaseUrl(settings.baseUrl)}/chat/completions`,
    }
  }

  private async executeWithModelFallback<T>(params: {
    candidates: readonly string[]
    signal?: AbortSignal
    shouldRetry: (error: unknown) => boolean
    runAttempt: (model: string) => Promise<T>
  }): Promise<T> {
    if (params.signal?.aborted) {
      throw new Error('Gateway request aborted')
    }
    let lastError: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        if (params.signal?.aborted) {
          throw new Error('Gateway request aborted')
        }
        try {
          await delay(1500, undefined, params.signal ? { signal: params.signal } : undefined)
        } catch {
          throw new Error('Gateway request aborted')
        }
      }
      for (const model of params.candidates) {
        try {
          return await params.runAttempt(model)
        } catch (error) {
          lastError = error
          if (params.signal?.aborted) {
            throw new Error('Gateway request aborted')
          }
          if (params.shouldRetry(error)) {
            continue
          }
          throw error
        }
      }
    }
    throw lastError
  }

  private async runWithOptionalFieldRetry<T>(
    body: Record<string, unknown>,
    canRetry: () => boolean,
    run: (requestBody: Record<string, unknown>) => Promise<T>,
  ): Promise<T> {
    try {
      return await run(body)
    } catch (error) {
      const strippedBody = canRetry() ? stripUnsupportedOptionalFields(body, error) : undefined
      if (!strippedBody) {
        throw error
      }
      return run(strippedBody)
    }
  }

  async chatCompletion(params: ChatCompletionParams): Promise<ChatCompletionResult> {
    const { settings, candidates, completionsUrl } = this.resolveRequestTarget(params.role, params.model)

    return this.executeWithModelFallback({
      candidates,
      ...(params.signal ? { signal: params.signal } : {}),
      shouldRetry: isRetryableGatewayError,
      runAttempt: async model => {
        const body = this.buildCompletionBody(params, model, false)
        const raw = await this.runWithOptionalFieldRetry(
          body,
          () => true,
          async requestBody =>
            requestGatewayJson<unknown>({
              url: completionsUrl,
              method: 'POST',
              headers: this.headers(settings.apiKey, params.cacheKey),
              body: requestBody,
              timeoutMs: params.timeoutMs ?? 120_000,
              ...(params.signal ? { signal: params.signal } : {}),
            }),
        )
        const parsed = chatCompletionResponseSchema.parse(raw)
        const choice = parsed.choices[0]
        const toolCalls = choice?.message.tool_calls ?? []
        const content = choice?.message.content ?? ''
        if (!choice || (toolCalls.length === 0 && !hasText(content))) {
          throw new Error(`Empty completion response from model ${model}`)
        }
        const usage = parseGatewayTokenUsage(raw)
        const rawAssistantMessage = (raw as { choices: Array<{ message: ChatMessageInput }> }).choices[0]!.message
        return {
          modelUsed: parsed.model ?? model,
          message: rawAssistantMessage,
          content,
          toolCalls,
          ...(usage ? { usage } : {}),
        }
      },
    })
  }

  async chatCompletionJson<T>(
    params: {
      messages: ChatMessageInput[]
      role?: GatewayModelRole
      model?: string
      cacheKey?: string
      temperature?: number
      maxTokens?: number
      timeoutMs?: number
      signal?: AbortSignal
    },
    schema: ZodType<T>,
  ): Promise<{ data: T; modelUsed: string; usage?: GatewayTokenUsage }> {
    const baseMessages = [...params.messages]
    const first = await this.streamChatCompletion({
      ...params,
      messages: baseMessages,
      allowMidStreamFallback: true,
      onDelta: () => {},
    })

    const attemptParse = (text: string) => {
      const jsonStr = extractJsonText(text)
      const obj: unknown = JSON.parse(jsonStr)
      return schema.parse(obj)
    }

    try {
      return {
        data: attemptParse(first.fullContent),
        modelUsed: first.modelUsed,
        ...(first.usage ? { usage: first.usage } : {}),
      }
    } catch (firstErr) {
      const repairMessages: ChatMessageInput[] = [
        ...baseMessages,
        { role: 'assistant', content: first.fullContent },
        {
          role: 'user',
          content: `Your previous output could not be parsed as valid JSON matching the required schema (${String(firstErr)}). Output ONLY raw valid JSON matching the exact schema, with no markdown prose outside JSON.`,
        },
      ]
      const repaired = await this.streamChatCompletion({
        ...params,
        messages: repairMessages,
        allowMidStreamFallback: true,
        onDelta: () => {},
      })
      const usage = mergeTokenUsage(first.usage, repaired.usage)
      return {
        data: attemptParse(repaired.fullContent),
        modelUsed: repaired.modelUsed,
        ...(usage ? { usage } : {}),
      }
    }
  }

  private parseSseChunk(dataLine: string): RawSseChunk | undefined {
    if (!dataLine || dataLine === '[DONE]') {
      return undefined
    }
    const rawChunk: unknown = JSON.parse(dataLine)
    if (typeof rawChunk !== 'object' || rawChunk === null) {
      return undefined
    }
    return rawChunk
  }

  private buildCompletionBody(params: ChatCompletionParams, model: string, stream: boolean): Record<string, unknown> {
    return {
      model,
      messages: params.messages,
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
      ...(hasText(params.cacheKey) ? { prompt_cache_key: params.cacheKey, user: params.cacheKey } : {}),
      ...(params.tools && params.tools.length > 0
        ? { tools: params.tools, tool_choice: params.toolChoice ?? 'auto' }
        : {}),
      ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
      ...(params.maxTokens !== undefined ? { max_tokens: params.maxTokens } : {}),
    }
  }

  async streamChatCompletionWithTools(
    params: ChatCompletionParams & { onContentDelta?: (delta: string) => void },
  ): Promise<ChatCompletionResult> {
    const { settings, candidates, completionsUrl } = this.resolveRequestTarget(params.role, params.model)
    let canFallbackOnError = true

    return this.executeWithModelFallback({
      candidates,
      ...(params.signal ? { signal: params.signal } : {}),
      shouldRetry: error => canFallbackOnError && isRetryableGatewayError(error),
      runAttempt: async model => {
        let hasEmittedChunk = false
        canFallbackOnError = true
        const body = this.buildCompletionBody(params, model, true)

        const attempt = await this.runWithOptionalFieldRetry(
          body,
          () => !hasEmittedChunk,
          async requestBody => {
            let modelUsed = model
            let content = ''
            let reasoningContent = ''
            let totalPayloadChars = 0
            let sawToolCall = false
            let usage: GatewayTokenUsage | undefined
            const toolCallParts = new Map<number, { id: string; name: string; arguments: string }>()
            hasEmittedChunk = false
            canFallbackOnError = true

            const addPayloadChars = (len: number) => {
              totalPayloadChars += len
              if (totalPayloadChars > maxSseContentChars) {
                throw new Error(`Streamed completion exceeded ${maxSseContentChars} chars`)
              }
            }

            await requestGatewaySse({
              url: completionsUrl,
              headers: this.headers(settings.apiKey, params.cacheKey),
              body: requestBody,
              ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
              ...(params.signal ? { signal: params.signal } : {}),
              onData: dataLine => {
                try {
                  const chunk = this.parseSseChunk(dataLine)
                  if (!chunk) {
                    return
                  }
                  if (hasText(chunk.model)) {
                    modelUsed = chunk.model
                  }
                  const chunkUsage = parseGatewayTokenUsage(chunk)
                  if (chunkUsage) {
                    usage = chunkUsage
                  }
                  const delta = chunk.choices?.[0]?.delta
                  const reasoningChunk =
                    typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0
                      ? delta.reasoning_content
                      : typeof delta?.reasoning === 'string' && delta.reasoning.length > 0
                        ? delta.reasoning
                        : undefined
                  if (reasoningChunk !== undefined) {
                    hasEmittedChunk = true
                    addPayloadChars(reasoningChunk.length)
                    reasoningContent += reasoningChunk
                  }
                  if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) {
                    sawToolCall = true
                    hasEmittedChunk = true
                    for (const tc of delta.tool_calls) {
                      const index = tc.index ?? 0
                      if (!Number.isInteger(index) || index < 0 || index >= maxToolCallSlots) {
                        throw new Error(`Invalid streamed tool call index: ${index}`)
                      }
                      let slot = toolCallParts.get(index)
                      if (!slot) {
                        slot = { id: '', name: '', arguments: '' }
                        toolCallParts.set(index, slot)
                      }
                      if (!slot.id && hasText(tc.id)) {
                        addPayloadChars(tc.id.length)
                        slot.id = tc.id
                      }
                      if (hasText(tc.function?.name)) {
                        addPayloadChars(tc.function.name.length)
                        slot.name += tc.function.name
                      }
                      if (hasText(tc.function?.arguments)) {
                        addPayloadChars(tc.function.arguments.length)
                        slot.arguments += tc.function.arguments
                      }
                    }
                  }
                  if (hasText(delta?.content)) {
                    hasEmittedChunk = true
                    addPayloadChars(delta.content.length)
                    content += delta.content
                    if (!sawToolCall && params.onContentDelta) {
                      canFallbackOnError = false
                      params.onContentDelta(delta.content)
                    }
                  }
                } catch (error) {
                  canFallbackOnError = false
                  throw error
                }
              },
            })

            return { modelUsed, content, reasoningContent, toolCallParts, usage }
          },
        )

        const toolCalls: GatewayToolCall[] = [...attempt.toolCallParts.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([index, slot]) => {
            if (!hasText(slot.name)) {
              throw new Error(`Malformed tool call from model ${model}: missing function name`)
            }
            return {
              id: slot.id || `call_${index}`,
              type: 'function',
              function: {
                name: slot.name,
                arguments: slot.arguments,
              },
            }
          })

        if (toolCalls.length === 0 && !hasText(attempt.content)) {
          throw new Error(`Empty streamed completion from model ${model}`)
        }
        const reasoningField = hasText(attempt.reasoningContent) ? { reasoning_content: attempt.reasoningContent } : {}
        const message: ChatMessageInput =
          toolCalls.length > 0
            ? { role: 'assistant', content: attempt.content || null, ...reasoningField, tool_calls: toolCalls }
            : { role: 'assistant', content: attempt.content, ...reasoningField }
        return {
          modelUsed: attempt.modelUsed,
          message,
          content: attempt.content,
          toolCalls,
          ...(attempt.usage ? { usage: attempt.usage } : {}),
        }
      },
    })
  }

  async streamChatCompletion(params: {
    messages: ChatMessageInput[]
    role?: GatewayModelRole
    model?: string
    tools?: ChatToolDefinition[]
    cacheKey?: string
    temperature?: number
    maxTokens?: number
    timeoutMs?: number
    allowMidStreamFallback?: boolean
    signal?: AbortSignal
    onDelta: (textChunk: string) => void
    onReasoning?: (reasoningChunk: string) => void
  }): Promise<{ modelUsed: string; fullContent: string; usage?: GatewayTokenUsage }> {
    const { settings, candidates, completionsUrl } = this.resolveRequestTarget(params.role, params.model)
    let canFallbackOnError = true

    return this.executeWithModelFallback({
      candidates,
      ...(params.signal ? { signal: params.signal } : {}),
      shouldRetry: error => canFallbackOnError && isRetryableGatewayError(error),
      runAttempt: async model => {
        let hasEmittedChunk = false
        canFallbackOnError = true
        const body = this.buildCompletionBody(params, model, true)

        const attempt = await this.runWithOptionalFieldRetry(
          body,
          () => !hasEmittedChunk,
          async requestBody => {
            let fullContent = ''
            let modelUsed = model
            let usage: GatewayTokenUsage | undefined
            hasEmittedChunk = false
            canFallbackOnError = true

            await requestGatewaySse({
              url: completionsUrl,
              headers: this.headers(settings.apiKey, params.cacheKey),
              body: requestBody,
              ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
              ...(params.signal ? { signal: params.signal } : {}),
              onData: dataLine => {
                try {
                  const chunk = this.parseSseChunk(dataLine)
                  if (!chunk) {
                    return
                  }
                  if (hasText(chunk.model)) {
                    modelUsed = chunk.model
                  }
                  const chunkUsage = parseGatewayTokenUsage(chunk)
                  if (chunkUsage) {
                    usage = chunkUsage
                  }
                  const delta = chunk.choices?.[0]?.delta
                  if (hasText(delta?.reasoning_content) && params.onReasoning) {
                    hasEmittedChunk = true
                    params.onReasoning(delta.reasoning_content)
                  }
                  if (hasText(delta?.content)) {
                    hasEmittedChunk = true
                    if (fullContent.length + delta.content.length > maxSseContentChars) {
                      throw new Error(`Streamed completion exceeded ${maxSseContentChars} chars`)
                    }
                    if (params.allowMidStreamFallback !== true) {
                      canFallbackOnError = false
                    }
                    fullContent += delta.content
                    params.onDelta(delta.content)
                  }
                } catch (error) {
                  canFallbackOnError = false
                  throw error
                }
              },
            })

            return { modelUsed, fullContent, usage }
          },
        )

        if (!hasText(attempt.fullContent)) {
          throw new Error(`Empty streamed completion from model ${model}`)
        }
        return {
          modelUsed: attempt.modelUsed,
          fullContent: attempt.fullContent,
          ...(attempt.usage ? { usage: attempt.usage } : {}),
        }
      },
    })
  }

  async embedTexts(
    texts: string[],
    inputType: 'passage' | 'query',
    signal?: AbortSignal,
  ): Promise<{ modelUsed: string; vectors: number[][] }> {
    if (texts.length === 0) {
      return { modelUsed: this.getSettings().embeddingModel, vectors: [] }
    }
    if (signal?.aborted) {
      throw new Error('Gateway embedding request aborted')
    }
    const settings = this.getSettings()
    const url = `${normalizeBaseUrl(settings.baseUrl)}/embeddings`
    const batchSize = 16
    const vectors: number[][] = []

    for (let offset = 0; offset < texts.length; offset += batchSize) {
      if (signal?.aborted) {
        throw new Error('Gateway embedding request aborted')
      }
      const slice = texts.slice(offset, offset + batchSize).map(t => (t.trim() ? t : 'empty'))
      const raw = await requestGatewayJson<unknown>({
        url,
        method: 'POST',
        headers: this.headers(settings.apiKey),
        body: {
          model: settings.embeddingModel,
          input: slice,
          input_type: inputType,
          encoding_format: 'float',
        },
        timeoutMs: 60_000,
        ...(signal ? { signal } : {}),
      })
      const parsed = embeddingResponseSchema.parse(raw)
      if (parsed.data.length !== slice.length) {
        throw new Error(`Embedding count mismatch: expected ${slice.length}, got ${parsed.data.length}`)
      }
      const byIndex = new Map<number, number[]>()
      for (const item of parsed.data) {
        byIndex.set(item.index, item.embedding)
      }
      for (let i = 0; i < slice.length; i += 1) {
        const vec = byIndex.get(i)
        if (!vec || vec.length === 0) {
          throw new Error(`Missing embedding vector for batch index ${i}`)
        }
        vectors.push(vec)
      }
    }
    return { modelUsed: settings.embeddingModel, vectors }
  }

  async listModels(): Promise<GatewayModelEntry[]> {
    const settings = this.getSettings()
    const url = `${normalizeBaseUrl(settings.baseUrl)}/models?kind=all`
    const raw = await requestGatewayJson<unknown>({
      url,
      method: 'GET',
      headers: this.headers(settings.apiKey),
      timeoutMs: 20_000,
    })
    const parsed = modelsListResponseSchema.parse(raw)
    return parsed.data.map(m => ({
      id: m.id,
      displayName: m.display_name ?? m.id,
      type: m.type ?? 'model',
      inputModalities: m.modalities?.input ?? ['text'],
    }))
  }
}
