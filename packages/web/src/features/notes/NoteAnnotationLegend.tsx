import { For, Show } from 'solid-js'

const annotationLegendItems = [
  { className: 'mark-wave', sample: '考点', meaning: '课堂强调的高频考点' },
  { className: 'mark-dline', sample: '定义', meaning: '严格定义与成立条件' },
  { className: 'mark-uline', sample: '要点', meaning: '一般推导要点' },
  { className: 'mark-stress', sample: '必须', meaning: '不可漏掉的关键字眼' },
  { className: 'mark-ring', sample: '易混', meaning: '易混概念对比' },
  { className: 'mark-hl', sample: '必背', meaning: '行内必背公式或结论' },
  { className: 'mark-alert', sample: '红字', meaning: '考法或命题提示' },
  { className: 'cornell-cue-text', sample: '→ 旁批', meaning: '简短补充说明' },
  { className: 'bg-[var(--color-pen-key-bg)] px-1.5 py-0.5 rounded', sample: '重点框', meaning: '核心公式定理块' },
  { className: 'note-pitfall-tag', sample: '易错', meaning: '反例辨析与边界陷阱' },
] as const

export function NoteAnnotationLegend(props: {
  hasActiveNote: boolean
  exportingTypst?: boolean
  onExportTypst: (part: 'cornell' | 'note') => void
}) {
  return (
    <section class="rounded-[11px] border border-separator-subtle bg-background/55 p-3.5">
      <div class="mb-2 flex items-center justify-between gap-2">
        <span class="text-xs font-semibold text-heading">标注图例</span>
        <div class="flex items-center gap-2">
          <Show when={props.hasActiveNote}>
            <button
              type="button"
              disabled={props.exportingTypst === true}
              onClick={() => props.onExportTypst('cornell')}
              class="cursor-pointer text-[11px] text-muted hover:text-heading disabled:cursor-not-allowed disabled:opacity-50"
            >
              仅下载 cornell.typ
            </button>
            <button
              type="button"
              disabled={props.exportingTypst === true}
              onClick={() => props.onExportTypst('note')}
              class="cursor-pointer text-[11px] text-muted hover:text-heading disabled:cursor-not-allowed disabled:opacity-50"
            >
              仅下载正文 .typ
            </button>
          </Show>
        </div>
      </div>
      <div class="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3 lg:grid-cols-5">
        <For each={annotationLegendItems}>
          {spec => (
            <div class="flex items-center gap-2 text-muted">
              <span class={['shrink-0 font-medium text-heading', spec.className]}>{spec.sample}</span>
              <span class="truncate">{spec.meaning}</span>
            </div>
          )}
        </For>
      </div>
    </section>
  )
}
