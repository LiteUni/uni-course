import type { SSEStreamingApi } from 'hono/streaming'

interface SseFrame {
  event: string
  data: string
}

export interface SseEventWriter {
  enqueue: (event: string, data: string) => boolean
  flush: () => Promise<void>
  abort: () => void
}

export function createSseEventWriter(
  stream: SSEStreamingApi,
  options?: {
    maxPending?: number
    onOverflow?: () => void
    onError?: () => void
  },
): SseEventWriter {
  const queue: SseFrame[] = []
  let head = 0
  let closing = false
  let aborted = false
  let wake: (() => void) | undefined

  const notify = () => {
    if (wake !== undefined) {
      const fn = wake
      wake = undefined
      fn()
    }
  }

  const pumpPromise = (async () => {
    while (!aborted && !stream.aborted && !stream.closed) {
      if (head >= queue.length) {
        if (closing) {
          break
        }
        await new Promise<void>(resolve => {
          wake = resolve
        })
        continue
      }
      const frame = queue[head]!
      head += 1
      if (head > 64 && head * 2 >= queue.length) {
        queue.splice(0, head)
        head = 0
      }
      try {
        await stream.writeSSE(frame)
      } catch {
        aborted = true
        options?.onError?.()
        break
      }
    }
  })()

  return {
    enqueue(event: string, data: string): boolean {
      if (closing || aborted || stream.aborted || stream.closed) {
        return false
      }
      const pendingCount = queue.length - head
      if (options?.maxPending !== undefined && pendingCount >= options.maxPending) {
        options.onOverflow?.()
        return false
      }
      queue.push({ event, data })
      notify()
      return true
    },
    async flush(): Promise<void> {
      closing = true
      notify()
      await pumpPromise
    },
    abort(): void {
      if (aborted) {
        return
      }
      aborted = true
      closing = true
      queue.length = 0
      head = 0
      notify()
    },
  }
}
