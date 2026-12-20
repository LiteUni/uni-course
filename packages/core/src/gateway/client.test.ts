import { Buffer } from 'node:buffer'
import http from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  defaultGatewaySettingsFromEnv,
  defaultIngestFallbacks,
  defaultIngestModel,
  GatewayHttpError,
  GatewayUrlError,
  MagpieGateway,
  parseGatewayTokenUsage,
  redactSecrets,
  requestGatewayJson,
  requestGatewaySse,
} from '../index.ts'
import { withHttpJsonServer } from '../test-helpers.ts'

async function withRawHttpServer<T>(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  run: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const srv = http.createServer(handler)
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  try {
    const addr = srv.address() as { port: number }
    return await run(`http://127.0.0.1:${addr.port}`)
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
}

describe('gateway fallback behavior and role routing', () => {
  it('retries fallback candidate models when upstream returns empty choices', async () => {
    const seenModels: string[] = []
    await withHttpJsonServer(
      (_req, body, res) => {
        const model = String(body['model'] ?? '')
        seenModels.push(model)
        res.setHeader('Content-Type', 'application/json')
        if (seenModels.length === 1) {
          res.end(JSON.stringify({ model, choices: [] }))
          return
        }
        res.end(
          JSON.stringify({
            model,
            choices: [{ message: { role: 'assistant', content: 'fallback ok' } }],
          }),
        )
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))
        const result = await gateway.chatCompletion({
          role: 'ingest',
          messages: [{ role: 'user', content: 'ping' }],
        })
        expect(seenModels).toHaveLength(2)
        expect(result.content).toBe('fallback ok')
      },
    )
  })

  it('routes role="chat" completions through settings.chatModel instead of settings.reasoningModel', async () => {
    const seenModels: string[] = []
    await withHttpJsonServer(
      (_req, body, res) => {
        const model = String(body['model'] ?? '')
        seenModels.push(model)
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            model,
            choices: [{ message: { role: 'assistant', content: 'chat ok' } }],
          }),
        )
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
          reasoningModel: 'model-reasoning',
          chatModel: 'model-chat',
        }))

        const result = await gateway.chatCompletion({
          role: 'chat',
          messages: [{ role: 'user', content: 'hi' }],
        })

        expect(seenModels).toEqual(['model-chat'])
        expect(result.modelUsed).toBe('model-chat')
        expect(result.content).toBe('chat ok')
      },
    )
  })
})

describe('gateway URL validation, secret redaction, streaming, and error bounds', () => {
  it('rejects non-http URLs and URL credentials without retrying fallbacks, and redacts secrets from HTTP errors', async () => {
    const badGateway = new MagpieGateway(() => ({
      ...defaultGatewaySettingsFromEnv(),
      baseUrl: 'file:///etc/passwd',
    }))
    await expect(
      badGateway.chatCompletion({
        role: 'ingest',
        messages: [{ role: 'user', content: 'test' }],
      }),
    ).rejects.toThrow(/Unsupported gateway URL protocol/i)

    const credGateway = new MagpieGateway(() => ({
      ...defaultGatewaySettingsFromEnv(),
      baseUrl: 'http://user:supersecret@127.0.0.1:3425/v1',
    }))
    await expect(
      credGateway.chatCompletion({
        role: 'ingest',
        messages: [{ role: 'user', content: 'test' }],
      }),
    ).rejects.toThrow(/embedded credentials/i)

    await withRawHttpServer(
      (_req, res) => {
        res.statusCode = 401
        res.end(
          '{"error":"bad key sk-secretkey1234567890, Authorization: Bearer my-private-token-9999, token=abc12345"}',
        )
      },
      async baseUrl => {
        await expect(
          requestGatewayJson({
            url: `${baseUrl}/chat/completions?api_key=querysecret123`,
            method: 'POST',
            headers: { Authorization: 'Bearer my-private-token-9999' },
            body: { ping: true },
          }),
        ).rejects.toSatisfy((error: unknown) => {
          expect(error).toBeInstanceOf(GatewayHttpError)
          const httpErr = error as GatewayHttpError
          expect(httpErr.message).not.toContain('my-private-token-9999')
          expect(httpErr.message).not.toContain('sk-secretkey1234567890')
          expect(httpErr.message).not.toContain('querysecret123')
          expect(httpErr.body).not.toContain('my-private-token-9999')
          expect(httpErr.body).not.toContain('sk-secretkey1234567890')
          expect(httpErr.message).toContain('[REDACTED]')
          return true
        })
      },
    )
  })

  it('handles split CRLF SSE chunks, keeps streaming past total idle window when active, and catches onData errors', async () => {
    await withRawHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        void (async () => {
          res.write('data: {"choices":[{"delta":{"content":"hel"}}]}\r')
          await delay(120)
          res.write('\ndata: {"choices":[{"delta":{"content":"lo"}}]}\r\n')
          await delay(120)
          res.write('data: {"choices":[{"delta":{"content":"!"}}]}\r\n')
          await delay(120)
          res.write('data: [DONE]\r\n')
          res.end()
        })()
      },
      async baseUrl => {
        const chunks: string[] = []
        await requestGatewaySse({
          url: `${baseUrl}/chat/completions`,
          headers: {},
          body: {},
          timeoutMs: 300,
          onData: line => {
            if (line !== '[DONE]') {
              const parsed = JSON.parse(line) as { choices: Array<{ delta: { content: string } }> }
              chunks.push(parsed.choices[0]!.delta.content)
            }
          },
        })
        expect(chunks.join('')).toBe('hello!')
      },
    )

    await withRawHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {malformed-json\n')
      },
      async baseUrl => {
        await expect(
          requestGatewaySse({
            url: `${baseUrl}/chat/completions`,
            headers: {},
            body: {},
            onData: line => {
              JSON.parse(line)
            },
          }),
        ).rejects.toThrow()
      },
    )

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      requestGatewaySse({
        url: 'http://127.0.0.1:1/chat/completions',
        headers: {},
        body: {},
        signal: preAborted.signal,
        onData: () => {},
      }),
    ).rejects.toThrow(/aborted/i)
  })

  it('rejects embedding responses whose vector count mismatches requested inputs', async () => {
    await withHttpJsonServer(
      (_req, _body, res) => {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }))
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))
        await expect(gateway.embedTexts(['one', 'two'], 'passage')).rejects.toThrow(/count mismatch/i)
      },
    )
  })

  it('rejects oversized SSE incomplete lines to bound memory growth', async () => {
    await withRawHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const bigChunk = Buffer.alloc(1024 * 1024, 'a').toString('utf8')
        for (let i = 0; i < 9; i += 1) {
          res.write(bigChunk)
        }
        res.end()
      },
      async baseUrl => {
        await expect(
          requestGatewaySse({
            url: `${baseUrl}/chat/completions`,
            headers: {},
            body: {},
            onData: () => {},
          }),
        ).rejects.toThrow(/buffer exceeded/i)
      },
    )
  })

  it('blocks metadata or obfuscated IPv6 URLs without retries and sanitizes secrets/fragments in errors', async () => {
    for (const badUrl of [
      'http://metadata.google.internal./v1/chat/completions',
      'http://[::ffff:a9fe:a9fe]/v1/chat/completions',
      'http://[fd00:ec2::254]/v1/chat/completions',
    ]) {
      await expect(
        requestGatewayJson({
          url: badUrl,
          method: 'GET',
          headers: {},
        }),
      ).rejects.toThrow(GatewayUrlError)
    }

    expect(redactSecrets('token=magpie model=remote-magpie-sg/auto/gemini-4-neon', ['magpie', 'ab'])).toBe(
      'token=[REDACTED] model=remote-magpie-sg/auto/gemini-4-neon',
    )

    await withRawHttpServer(
      (_req, res) => {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end(`fail ${'x'.repeat(80 * 1024)}`)
      },
      async baseUrl => {
        try {
          await requestGatewayJson({
            url: `${baseUrl}/err?api_key=secret#frag-secret`,
            method: 'GET',
            headers: { Authorization: 'Bearer sk-test1234567890abcdef' },
          })
          expect.unreachable('should have thrown GatewayHttpError')
        } catch (error) {
          expect(error).toBeInstanceOf(GatewayHttpError)
          const httpError = error as GatewayHttpError
          expect(httpError.message).not.toContain('frag-secret')
          expect(httpError.message).toContain('REDACTED')
          expect(httpError.body.length).toBeLessThanOrEqual(4096)
        }
      },
    )
  })

  it('caps total SSE response bytes, avoids mid-stream fallback on malformed SSE JSON, and aborts retry delays and embedTexts', async () => {
    await withRawHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const lineChunk = `data: ${'a'.repeat(1024 * 1024 - 7)}\n`
        for (let i = 0; i < 33; i += 1) {
          if (res.destroyed) {
            break
          }
          res.write(lineChunk)
        }
        res.end()
      },
      async baseUrl => {
        await expect(
          requestGatewaySse({
            url: `${baseUrl}/chat/completions`,
            headers: {},
            body: {},
            onData: () => {},
          }),
        ).rejects.toThrow(/exceeded .* bytes/i)
      },
    )

    let streamCalls = 0
    await withRawHttpServer(
      (_req, res) => {
        streamCalls += 1
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ model: 'm1', choices: [{ delta: { content: 'partial' } }] })}\n`)
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))
        await expect(
          gateway.streamChatCompletion({
            role: 'ingest',
            messages: [{ role: 'user', content: 'hi' }],
            onDelta: () => {
              throw new GatewayHttpError(500, 'mid-stream failure', baseUrl)
            },
          }),
        ).rejects.toThrow(GatewayHttpError)
        expect(streamCalls).toBe(1)
      },
    )

    const retryAbort = new AbortController()
    await withHttpJsonServer(
      (_req, body, res) => {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ model: body['model'], choices: [] }))
        setTimeout(() => retryAbort.abort(), 15)
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))
        await expect(
          gateway.chatCompletion({
            model: 'single-candidate',
            messages: [{ role: 'user', content: 'ping' }],
            signal: retryAbort.signal,
          }),
        ).rejects.toThrow(/aborted/i)
      },
    )

    const embedAbort = new AbortController()
    await withRawHttpServer(
      (_req, res) => {
        const timer = setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }))
        }, 500)
        res.on('close', () => clearTimeout(timer))
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))
        setTimeout(() => embedAbort.abort(), 20)
        await expect(gateway.embedTexts(['one'], 'passage', embedAbort.signal)).rejects.toThrow(/aborted/i)
      },
    )
  })

  it('skips default fallbacks for custom primary models and does not retry HTTP 403', async () => {
    const customModelsSeen: string[] = []
    await withHttpJsonServer(
      (_req, body, res) => {
        customModelsSeen.push(String(body['model'] ?? ''))
        res.statusCode = 500
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'boom' }))
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
          ingestModel: 'custom/private-ingest',
        }))
        await expect(
          gateway.chatCompletion({
            role: 'ingest',
            messages: [{ role: 'user', content: 'hi' }],
          }),
        ).rejects.toThrow(GatewayHttpError)
        expect(customModelsSeen).toEqual(['custom/private-ingest', 'custom/private-ingest'])
      },
    )

    const forbiddenModelsSeen: string[] = []
    await withHttpJsonServer(
      (_req, body, res) => {
        forbiddenModelsSeen.push(String(body['model'] ?? ''))
        res.statusCode = 403
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'denied' }))
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))
        await expect(
          gateway.chatCompletion({
            role: 'ingest',
            messages: [{ role: 'user', content: 'hi' }],
          }),
        ).rejects.toSatisfy(error => error instanceof GatewayHttpError && error.status === 403)
        expect(forbiddenModelsSeen).toEqual([defaultIngestModel])
      },
    )

    const defaultFallbackModelsSeen: string[] = []
    await withHttpJsonServer(
      (_req, body, res) => {
        const model = String(body['model'] ?? '')
        defaultFallbackModelsSeen.push(model)
        if (defaultFallbackModelsSeen.length === 1) {
          res.statusCode = 500
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: 'transient' }))
          return
        }
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content: 'recovered' } }] }))
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))
        const result = await gateway.chatCompletion({
          role: 'ingest',
          messages: [{ role: 'user', content: 'hi' }],
        })
        expect(result.content).toBe('recovered')
        expect(defaultFallbackModelsSeen).toEqual([defaultIngestModel, defaultIngestFallbacks[0]])
      },
    )
  })

  it('streams tool-capable completions, assembles indexed tool calls, suppresses post-tool deltas, and guards mid-stream fallback', async () => {
    const toolDef = {
      type: 'function' as const,
      function: { name: 'search', description: 'search', parameters: { type: 'object' } },
    }
    const receivedBodies: Array<Record<string, unknown>> = []
    let mode: 'text' | 'tools' | 'fallback' | 'mid-stream-fail' | 'malformed' = 'text'

    await withRawHttpServer(
      (req, res) => {
        const chunks: Buffer[] = []
        req.on('data', chunk => chunks.push(chunk as Buffer))
        req.on('end', () => {
          receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          if (mode === 'text') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ model: 'm-stream', choices: [{ delta: { content: '你' } }] })}\n`)
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好' } }] })}\n`)
            res.write('data: [DONE]\n')
            res.end()
            return
          }
          if (mode === 'tools') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '先查一下' } }] })}\n`)
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      content: 'same-chunk-hidden',
                      tool_calls: [{ index: 1, id: 'call-b', function: { name: 'lookup', arguments: '{"k":' } }],
                    },
                  },
                ],
              })}\n`,
            )
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      content: 'after-tool-hidden',
                      tool_calls: [
                        { index: 0, id: 'call-a', function: { name: 'search', arguments: '{"q":"应力"}' } },
                        { index: 1, id: 'call-b', function: { arguments: '"v"}' } },
                      ],
                    },
                  },
                ],
              })}\n`,
            )
            res.write('data: [DONE]\n')
            res.end()
            return
          }
          if (mode === 'fallback') {
            if (receivedBodies.length === 1) {
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'retry' }))
              return
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n`)
            res.end()
            return
          }
          if (mode === 'mid-stream-fail') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n`)
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, arguments: '{}' }] } }] })}\n`,
          )
          res.end()
        })
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))

        const textDeltas: string[] = []
        const textRes = await gateway.streamChatCompletionWithTools({
          role: 'ingest',
          messages: [{ role: 'user', content: 'hello' }],
          tools: [toolDef],
          onContentDelta: d => textDeltas.push(d),
        })
        expect(receivedBodies[0]?.['stream']).toBe(true)
        expect(receivedBodies[0]?.['tool_choice']).toBe('auto')
        expect(textDeltas).toEqual(['你', '好'])
        expect(textRes.modelUsed).toBe('m-stream')
        expect(textRes.content).toBe('你好')
        expect(textRes.toolCalls).toEqual([])
        expect(textRes.message).toEqual({ role: 'assistant', content: '你好' })

        mode = 'tools'
        const toolDeltas: string[] = []
        const toolRes = await gateway.streamChatCompletionWithTools({
          role: 'ingest',
          messages: [{ role: 'user', content: 'find' }],
          tools: [toolDef],
          onContentDelta: d => toolDeltas.push(d),
        })
        expect(toolDeltas).toEqual(['先查一下'])
        expect(toolRes.toolCalls).toEqual([
          { id: 'call-a', type: 'function', function: { name: 'search', arguments: '{"q":"应力"}' } },
          { id: 'call-b', type: 'function', function: { name: 'lookup', arguments: '{"k":"v"}' } },
        ])
        expect(toolRes.message.tool_calls).toEqual(toolRes.toolCalls)

        mode = 'fallback'
        receivedBodies.length = 0
        const fallbackRes = await gateway.streamChatCompletionWithTools({
          role: 'ingest',
          messages: [{ role: 'user', content: 'retry' }],
          tools: [toolDef],
          onContentDelta: () => {},
        })
        expect(fallbackRes.content).toBe('ok')
        expect(receivedBodies.map(b => b['model'])).toEqual([defaultIngestModel, defaultIngestFallbacks[0]])

        mode = 'mid-stream-fail'
        receivedBodies.length = 0
        await expect(
          gateway.streamChatCompletionWithTools({
            role: 'ingest',
            messages: [{ role: 'user', content: 'fail' }],
            tools: [toolDef],
            onContentDelta: () => {
              throw new GatewayHttpError(500, 'consumer failed', baseUrl)
            },
          }),
        ).rejects.toThrow(GatewayHttpError)
        expect(receivedBodies).toHaveLength(1)

        mode = 'malformed'
        receivedBodies.length = 0
        await expect(
          gateway.streamChatCompletionWithTools({
            role: 'ingest',
            messages: [{ role: 'user', content: 'bad' }],
            tools: [toolDef],
          }),
        ).rejects.toThrow(/missing function name/i)
      },
    )
  })
})

describe('prompt cache forwarding, compatibility strip-retry, usage parsing, and reasoning replay', () => {
  const toolDef = {
    type: 'function' as const,
    function: { name: 'search', description: 'search', parameters: { type: 'object' } },
  }

  it('forwards cacheKey, stream_options, and tools across completion APIs and accumulates chatCompletionJson repair usage', async () => {
    const captured: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = []
    let mode: 'json' | 'stream' | 'tools' | 'json-repair' = 'json'
    let jsonRepairAttempt = 0

    await withRawHttpServer(
      (req, res) => {
        const chunks: Buffer[] = []
        req.on('data', chunk => chunks.push(chunk as Buffer))
        req.on('end', () => {
          captured.push({
            headers: req.headers,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          })
          if (mode === 'json') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                model: 'm-json',
                choices: [{ message: { role: 'assistant', content: 'ok' } }],
                usage: {
                  prompt_tokens: 100,
                  completion_tokens: 20,
                  total_tokens: 120,
                  prompt_tokens_details: { cached_tokens: 60 },
                },
              }),
            )
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          if (mode === 'stream') {
            res.write(`data: ${JSON.stringify({ model: 'm-sse', choices: [{ delta: { content: 'hi' } }] })}\n`)
            res.write(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 200, completion_tokens: 10, prompt_cache_hit_tokens: 150 },
              })}\n`,
            )
            // Trailing null usage must not clobber the earlier parsed usage chunk
            res.write(`data: ${JSON.stringify({ choices: [], usage: null })}\n`)
            res.write('data: [DONE]\n')
            res.end()
            return
          }
          if (mode === 'tools') {
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { reasoning_content: 'step', content: 'done' } }],
                usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95, cache_read_input_tokens: 40 },
              })}\n`,
            )
            res.write('data: [DONE]\n')
            res.end()
            return
          }
          jsonRepairAttempt += 1
          if (jsonRepairAttempt === 1) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'not json' } }] })}\n`)
            res.write(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55, prompt_cache_hit_tokens: 20 },
              })}\n`,
            )
          } else {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"ok":true}' } }] })}\n`)
            res.write(
              `data: ${JSON.stringify({
                choices: [],
                usage: {
                  prompt_tokens: 90,
                  completion_tokens: 8,
                  total_tokens: 98,
                  prompt_cache_hit_tokens: 70,
                  cache_creation_input_tokens: 10,
                },
              })}\n`,
            )
          }
          res.write('data: [DONE]\n')
          res.end()
        })
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))

        const jsonRes = await gateway.chatCompletion({
          model: 'm-json',
          cacheKey: 'unicourse:qa:c1:t1',
          tools: [toolDef],
          toolChoice: 'none',
          messages: [{ role: 'user', content: 'hi' }],
        })
        expect(captured[0]?.headers['x-session-id']).toBe('unicourse:qa:c1:t1')
        expect(captured[0]?.body['prompt_cache_key']).toBe('unicourse:qa:c1:t1')
        expect(captured[0]?.body['user']).toBe('unicourse:qa:c1:t1')
        expect(captured[0]?.body['stream_options']).toBeUndefined()
        expect(captured[0]?.body['tools']).toEqual([toolDef])
        expect(captured[0]?.body['tool_choice']).toBe('none')
        expect(jsonRes.usage).toEqual({
          promptTokens: 100,
          completionTokens: 20,
          totalTokens: 120,
          cachedTokens: 60,
          cacheWriteTokens: 0,
        })

        mode = 'stream'
        captured.length = 0
        const streamRes = await gateway.streamChatCompletion({
          model: 'm-sse',
          cacheKey: 'unicourse:qa:c1:t1',
          tools: [toolDef],
          messages: [{ role: 'user', content: 'hi' }],
          onDelta: () => {},
        })
        expect(captured[0]?.headers['x-session-id']).toBe('unicourse:qa:c1:t1')
        expect(captured[0]?.body['prompt_cache_key']).toBe('unicourse:qa:c1:t1')
        expect(captured[0]?.body['user']).toBe('unicourse:qa:c1:t1')
        expect(captured[0]?.body['stream_options']).toEqual({ include_usage: true })
        expect(captured[0]?.body['tools']).toEqual([toolDef])
        expect(captured[0]?.body['tool_choice']).toBe('auto')
        expect(streamRes.usage).toEqual({
          promptTokens: 200,
          completionTokens: 10,
          totalTokens: 210,
          cachedTokens: 150,
          cacheWriteTokens: 0,
        })

        mode = 'tools'
        captured.length = 0
        const toolsRes = await gateway.streamChatCompletionWithTools({
          model: 'm-tools',
          cacheKey: 'unicourse:qa:c1:t2',
          tools: [toolDef],
          messages: [{ role: 'user', content: 'find' }],
        })
        expect(captured[0]?.headers['x-session-id']).toBe('unicourse:qa:c1:t2')
        expect(captured[0]?.body['stream_options']).toEqual({ include_usage: true })
        expect(toolsRes.usage).toEqual({
          promptTokens: 80,
          completionTokens: 15,
          totalTokens: 95,
          cachedTokens: 40,
          cacheWriteTokens: 0,
        })

        mode = 'json-repair'
        captured.length = 0
        const repaired = await gateway.chatCompletionJson(
          {
            model: 'm-json-repair',
            cacheKey: 'unicourse:notes:c1',
            messages: [{ role: 'user', content: 'json' }],
          },
          z.object({ ok: z.boolean() }),
        )
        expect(captured).toHaveLength(2)
        expect(captured[0]?.headers['x-session-id']).toBe('unicourse:notes:c1')
        expect(captured[1]?.body['prompt_cache_key']).toBe('unicourse:notes:c1')
        expect(repaired.data).toEqual({ ok: true })
        expect(repaired.usage).toEqual({
          promptTokens: 140,
          completionTokens: 13,
          totalTokens: 153,
          cachedTokens: 90,
          cacheWriteTokens: 10,
        })
      },
    )
  })

  it('retries once with stripped optional fields on 400/422 before fallback and skips mid-stream retries', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    let scenario: 'strip-400' | 'extra-422-once' | 'mid-stream' = 'strip-400'

    await withRawHttpServer(
      (req, res) => {
        const chunks: Buffer[] = []
        req.on('data', chunk => chunks.push(chunk as Buffer))
        req.on('end', () => {
          receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          if (scenario === 'strip-400') {
            if (receivedBodies.length === 1) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'Unrecognized request argument supplied: prompt_cache_key' }))
              return
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'recovered' } }] })}\n`)
            res.write('data: [DONE]\n')
            res.end()
            return
          }
          if (scenario === 'extra-422-once') {
            res.writeHead(422, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'extra_forbidden' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'started' } }] })}\n`)
          res.write('data: [DONE]\n')
          res.end()
        })
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))

        const recovered = await gateway.streamChatCompletion({
          role: 'ingest',
          cacheKey: 'ck-1',
          messages: [{ role: 'user', content: 'hi' }],
          onDelta: () => {},
        })
        expect(recovered.fullContent).toBe('recovered')
        expect(receivedBodies).toHaveLength(2)
        expect(receivedBodies.map(b => b['model'])).toEqual([defaultIngestModel, defaultIngestModel])
        expect('prompt_cache_key' in receivedBodies[1]!).toBe(false)
        expect('stream_options' in receivedBodies[1]!).toBe(false)
        expect(receivedBodies[1]?.['user']).toBe('ck-1')

        scenario = 'extra-422-once'
        receivedBodies.length = 0
        await expect(
          gateway.chatCompletion({
            role: 'ingest',
            cacheKey: 'ck-2',
            messages: [{ role: 'user', content: 'hi' }],
          }),
        ).rejects.toSatisfy(error => error instanceof GatewayHttpError && error.status === 422)
        expect(receivedBodies).toHaveLength(2)
        expect(receivedBodies.map(b => b['model'])).toEqual([defaultIngestModel, defaultIngestModel])
        expect('prompt_cache_key' in receivedBodies[1]!).toBe(false)
        expect('user' in receivedBodies[1]!).toBe(false)

        receivedBodies.length = 0
        await expect(
          gateway.chatCompletion({
            role: 'ingest',
            messages: [{ role: 'user', content: 'hi' }],
          }),
        ).rejects.toSatisfy(error => error instanceof GatewayHttpError && error.status === 422)
        expect(receivedBodies).toHaveLength(1)

        scenario = 'mid-stream'
        receivedBodies.length = 0
        await expect(
          gateway.streamChatCompletion({
            role: 'ingest',
            cacheKey: 'ck-3',
            allowMidStreamFallback: true,
            messages: [{ role: 'user', content: 'hi' }],
            onDelta: () => {
              throw new GatewayHttpError(400, 'prompt_cache_key rejected', baseUrl)
            },
          }),
        ).rejects.toThrow(GatewayHttpError)
        expect(receivedBodies).toHaveLength(1)
      },
    )
  })

  it('parses token cache usage across OpenAI, DeepSeek, Anthropic, and opencode formats', () => {
    expect(
      parseGatewayTokenUsage({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 100,
          total_tokens: 1100,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 50 },
          opencode: { tokens: { cache_read: 999 } },
        },
      }),
    ).toEqual({
      promptTokens: 1000,
      completionTokens: 100,
      totalTokens: 1100,
      cachedTokens: 0,
      cacheWriteTokens: 50,
    })

    expect(
      parseGatewayTokenUsage({
        usage: { prompt_tokens: 500, completion_tokens: 40, prompt_cache_hit_tokens: 420 },
      }),
    ).toEqual({
      promptTokens: 500,
      completionTokens: 40,
      totalTokens: 540,
      cachedTokens: 420,
      cacheWriteTokens: 0,
    })

    expect(
      parseGatewayTokenUsage({
        usage: {
          prompt_tokens: 600,
          completion_tokens: 30,
          cache_read_input_tokens: 300,
          cache_creation_input_tokens: 120,
        },
      }),
    ).toEqual({
      promptTokens: 600,
      completionTokens: 30,
      totalTokens: 630,
      cachedTokens: 300,
      cacheWriteTokens: 120,
    })

    expect(
      parseGatewayTokenUsage({
        usage: {
          prompt_tokens: 700,
          completion_tokens: 25,
          opencode: { tokens: { cache_read: 550, cache_write_5m: 30, cache_write_1h: 20 } },
        },
      }),
    ).toEqual({
      promptTokens: 700,
      completionTokens: 25,
      totalTokens: 725,
      cachedTokens: 550,
      cacheWriteTokens: 50,
    })

    expect(parseGatewayTokenUsage({ usage: null })).toBeUndefined()
    expect(parseGatewayTokenUsage({ usage: { prompt_tokens: -1 } })).toBeUndefined()
    expect(parseGatewayTokenUsage({ usage: { prompt_tokens: Number.NaN } })).toBeUndefined()
  })

  it('accumulates reasoning_content and delta.reasoning fallback on text and tool-call messages', async () => {
    let mode: 'tool-call' | 'text' | 'empty' = 'tool-call'

    await withRawHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (mode === 'tool-call') {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'first' } }] })}\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: ' ' } }] })}\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'second' } }] })}\n`)
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, id: 'c1', function: { name: 'search', arguments: '{}' } }],
                  },
                },
              ],
            })}\n`,
          )
        } else if (mode === 'text') {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'think' } }] })}\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'answer' } }] })}\n`)
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '' } }] })}\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'plain' } }] })}\n`)
        }
        res.write('data: [DONE]\n')
        res.end()
      },
      async baseUrl => {
        const gateway = new MagpieGateway(() => ({
          ...defaultGatewaySettingsFromEnv(),
          baseUrl: `${baseUrl}/v1`,
        }))

        const toolResult = await gateway.streamChatCompletionWithTools({
          model: 'm-r',
          messages: [{ role: 'user', content: 'q' }],
          tools: [toolDef],
        })
        expect(toolResult.message.reasoning_content).toBe('first second')

        mode = 'text'
        const textResult = await gateway.streamChatCompletionWithTools({
          model: 'm-r',
          messages: [{ role: 'user', content: 'q' }],
        })
        expect(textResult.message).toEqual({
          role: 'assistant',
          content: 'answer',
          reasoning_content: 'think',
        })

        mode = 'empty'
        const emptyResult = await gateway.streamChatCompletionWithTools({
          model: 'm-r',
          messages: [{ role: 'user', content: 'q' }],
        })
        expect('reasoning_content' in emptyResult.message).toBe(false)
      },
    )
  })
})
