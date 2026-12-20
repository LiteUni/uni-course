import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './client.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('api client URL safety and SSE streaming', () => {
  it('encodes path segments and rejects dot traversal segments', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ sources: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    await api.listSources('course a?b#c')
    expect(fetchSpy).toHaveBeenCalledWith('/api/courses/course%20a%3Fb%23c/sources', undefined)

    fetchSpy.mockClear()
    await expect(api.listSources('..')).rejects.toThrow('Invalid path segment')
    await expect(api.getNote('.')).rejects.toThrow('Invalid path segment')
    await expect(api.listSources('course/a')).rejects.toThrow('Invalid path segment')
    await expect(api.listSources('course\\a')).rejects.toThrow('Invalid path segment')
    await expect(api.listSources('course\u0000a')).rejects.toThrow('Invalid path segment')
    await expect(api.listSources('a..b')).rejects.toThrow('Invalid path segment')
    await expect(api.listSources('x'.repeat(129))).rejects.toThrow('Invalid path segment')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('parses chunked SSE events, skips malformed JSON lines, and reports incomplete stream termination', async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('event: trace\ndata: {"tool":"read","summary":"检索第1页"}\n\nevent: delta\n'),
        )
        controller.enqueue(encoder.encode('data: {"chunk":"部分"}\n\ndata: {bad json\n\nevent: done\n'))
        controller.enqueue(
          encoder.encode('data: {"threadId":"t1","messageId":"m1","markdown":"部分","citations":[],"trace":[]}'),
        )
        controller.close()
      },
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(stream, { status: 200 }))

    const traces: unknown[] = []
    const deltas: string[] = []
    const dones: unknown[] = []
    const errors: string[] = []

    await api.streamChat(
      'c1',
      { question: 'hi' },
      {
        onTrace: s => traces.push(s),
        onDelta: c => deltas.push(c),
        onDone: r => dones.push(r),
        onError: m => errors.push(m),
      },
    )

    expect(traces).toEqual([{ tool: 'read', summary: '检索第1页' }])
    expect(deltas).toEqual(['部分'])
    expect(dones).toHaveLength(1)
    expect(errors).toEqual([])

    const truncatedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: delta\ndata: {"chunk":"半截"}\n\n'))
        controller.close()
      },
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(truncatedStream, { status: 200 }))

    const truncatedErrors: string[] = []
    await api.streamChat(
      'c1',
      { question: 'hi' },
      {
        onTrace: vi.fn(),
        onDelta: vi.fn(),
        onDone: vi.fn(),
        onError: m => truncatedErrors.push(m),
      },
    )
    expect(truncatedErrors).toHaveLength(1)
  })

  it('aborts SSE stream cleanly without invoking onError', async () => {
    const controller = new AbortController()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })
    })

    const onError = vi.fn()
    const pending = api.streamChat(
      'c1',
      { question: 'hi' },
      { onTrace: vi.fn(), onDelta: vi.fn(), onDone: vi.fn(), onError },
      { signal: controller.signal },
    )
    controller.abort()
    await pending
    expect(onError).not.toHaveBeenCalled()
  })

  it('enforces SSE buffer bounds, handles reordered data/event fields, halts after done, and surfaces non-signal AbortError', async () => {
    const encoder = new TextEncoder()

    const reorderedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"threadId":"t2","messageId":"m2","markdown":"完成","citations":[],"trace":[]}\nevent: done\n\ndata: {"chunk":"trailing"}\n\n',
          ),
        )
        controller.close()
      },
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(reorderedStream, { status: 200 }))
    const dones: unknown[] = []
    const deltas: string[] = []
    const errors: string[] = []
    await api.streamChat(
      'c1',
      { question: 'hi' },
      {
        onTrace: vi.fn(),
        onDelta: c => deltas.push(c),
        onDone: r => dones.push(r),
        onError: e => errors.push(e),
      },
    )
    expect(dones).toHaveLength(1)
    expect(deltas).toEqual([])
    expect(errors).toEqual([])

    const oversizedLine = `data: {"chunk":"${'a'.repeat(4 * 1024 * 1024 + 64)}"}`
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(oversizedLine))
        controller.close()
      },
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(oversizedStream, { status: 200 }))
    const overflowErrors: string[] = []
    await api.streamChat(
      'c1',
      { question: 'hi' },
      { onTrace: vi.fn(), onDelta: vi.fn(), onDone: vi.fn(), onError: e => overflowErrors.push(e) },
    )
    expect(overflowErrors).toHaveLength(1)

    // Repeated empty `data:\n` lines and oversized `event:` headers must also count against maxSsePendingChars
    const emptyDataStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = encoder.encode('data:\n'.repeat(120_000))
        for (let i = 0; i < 7; i += 1) {
          controller.enqueue(chunk)
        }
        controller.close()
      },
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(emptyDataStream, { status: 200 }))
    const emptyDataErrors: string[] = []
    await api.streamChat(
      'c1',
      { question: 'hi' },
      { onTrace: vi.fn(), onDelta: vi.fn(), onDone: vi.fn(), onError: e => emptyDataErrors.push(e) },
    )
    expect(emptyDataErrors).toHaveLength(1)

    const oversizedEventStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`event: ${'x'.repeat(2 * 1024 * 1024)}\n`))
        controller.enqueue(encoder.encode(`event: ${'y'.repeat(2 * 1024 * 1024 + 64)}\n`))
        controller.close()
      },
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(oversizedEventStream, { status: 200 }))
    const eventOverflowErrors: string[] = []
    await api.streamChat(
      'c1',
      { question: 'hi' },
      { onTrace: vi.fn(), onDelta: vi.fn(), onDone: vi.fn(), onError: e => eventOverflowErrors.push(e) },
    )
    expect(eventOverflowErrors).toHaveLength(1)

    const userController = new AbortController()
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new DOMException('Timeout abort', 'AbortError'))
    const nonAbortErrors: string[] = []
    await api.streamChat(
      'c1',
      { question: 'hi' },
      { onTrace: vi.fn(), onDelta: vi.fn(), onDone: vi.fn(), onError: e => nonAbortErrors.push(e) },
      { signal: userController.signal },
    )
    expect(nonAbortErrors).toHaveLength(1)
  })

  it('serializes optional pagination params on getThreadMessages', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ messages: [], hasMore: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    )

    await api.getThreadMessages('t-1')
    expect(fetchSpy).toHaveBeenLastCalledWith('/api/threads/t-1/messages', undefined)

    await api.getThreadMessages('t-1', { limit: 100 })
    expect(fetchSpy).toHaveBeenLastCalledWith('/api/threads/t-1/messages?limit=100', undefined)

    const controller = new AbortController()
    await api.getThreadMessages('t-1', {
      limit: 50,
      beforeCreatedAt: '2026-12-20T00:00:00.000Z',
      beforeId: 'm 42',
      signal: controller.signal,
    })
    expect(fetchSpy).toHaveBeenLastCalledWith(
      '/api/threads/t-1/messages?limit=50&beforeCreatedAt=2026-12-20T00%3A00%3A00.000Z&beforeId=m+42',
      { signal: controller.signal },
    )
  })
})
