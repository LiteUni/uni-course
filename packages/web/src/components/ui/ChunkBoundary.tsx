import type { ParentProps } from 'solid-js'
import { Errored, Loading } from 'solid-js'
import { errorMessage } from '../../lib/errors.ts'

export function ChunkBoundary(props: ParentProps<{ loadingLabel: string; errorPrefix?: string; on?: unknown }>) {
  return (
    <Errored
      fallback={(err, reset) => (
        <div class="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted">
          <span>
            {props.errorPrefix ?? '加载失败'}：{errorMessage(err())}
          </span>
          <button
            type="button"
            onClick={reset}
            class="cursor-pointer rounded-md border border-separator px-2.5 py-1 text-heading hover:bg-hover"
          >
            重试
          </button>
        </div>
      )}
    >
      <Loading
        on={props.on}
        fallback={
          <div class="flex h-full min-h-0 flex-1 items-center justify-center text-xs text-muted">
            {props.loadingLabel}
          </div>
        }
      >
        {props.children}
      </Loading>
    </Errored>
  )
}
