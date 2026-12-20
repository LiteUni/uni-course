import type {
  CourseSummary,
  CourseTreeNode,
  SourceRecord,
  StudyNoteSummary,
  StudyPlan,
  WeaknessItem,
} from '../../api/client.ts'
import type { AppRoute } from '../../router/routes.ts'
import type { FieldBlockDef } from './FieldBlocks.tsx'
import type { FieldKindFilter, StagedTrayItem } from './fieldState.ts'
import { createMemo, For, Show } from 'solid-js'
import { IconPlus, IconSplit } from '../../components/Icons.tsx'
import { Badge } from '../../components/ui/Badge.tsx'
import { ProgressRing } from '../../components/ui/ProgressRing.tsx'
import { formatTimecode } from '../../ui/format.ts'
import { createFieldBlock } from './FieldBlocks.tsx'

export interface CourseDrillData {
  courseId: string
  notes: StudyNoteSummary[]
  plans: StudyPlan[]
  nodes: CourseTreeNode[]
  sources: SourceRecord[]
  weaknesses: WeaknessItem[]
}

const sourceKindBadge = new Map<string, string>([
  ['textbook', '教材'],
  ['slides', '课件'],
  ['notes', '笔记'],
  ['homework', '作业'],
  ['exam', '试卷'],
  ['answer_key', '答案'],
  ['audio', '录音'],
  ['video', '视频'],
])

function DrillNotesCard(props: {
  course: CourseSummary
  notes: ReadonlyArray<StudyNoteSummary>
  onNavigateDesk: (route: AppRoute) => void
  onStageItem: (item: StagedTrayItem) => void
}) {
  return (
    <article class="flex flex-col gap-2 rounded-[12px] border border-separator bg-surface p-3.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="text-sm font-semibold text-heading">康奈尔讲义</span>
          <span class="text-xs text-muted tabular-nums">{props.notes.length} 篇</span>
        </div>
        <button
          type="button"
          onClick={() => props.onNavigateDesk({ kind: 'course', courseId: props.course.id, tab: 'notes' })}
          class="cursor-pointer rounded-md px-2 py-0.5 text-xs font-medium text-accent hover:bg-hover"
        >
          去生成 / 展开
        </button>
      </div>
      <Show
        when={props.notes.length > 0}
        fallback={<p class="text-xs text-muted">尚未生成讲义，上桌选择章节即可生成预习/复习讲义</p>}
      >
        <div class="flex flex-col gap-1">
          <For each={props.notes.slice(0, 5)}>
            {note => (
              <div class="group flex items-center gap-1 rounded-[8px] px-2 py-1.5 hover:bg-hover">
                <button
                  type="button"
                  onClick={() =>
                    props.onNavigateDesk({
                      kind: 'course',
                      courseId: props.course.id,
                      tab: 'notes',
                      noteId: note.id,
                    })
                  }
                  class="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 text-start"
                >
                  <span class="min-w-0 flex-1 truncate text-[13px] font-medium text-heading">{note.title}</span>
                  <Badge tone={note.mode === 'preview' ? 'accent' : 'warning'}>
                    {note.mode === 'preview' ? '预习' : '复习'}
                  </Badge>
                </button>
                <button
                  type="button"
                  title="暂存并排上桌"
                  aria-label={`暂存 ${note.title}`}
                  onClick={() =>
                    props.onStageItem({
                      id: `tray-note-${note.id}`,
                      courseId: props.course.id,
                      courseName: props.course.name,
                      kind: 'notes',
                      title: note.title,
                      noteId: note.id,
                    })
                  }
                  class="cursor-pointer rounded p-1 text-muted opacity-0 transition-opacity group-hover:opacity-100 hover:text-heading"
                >
                  <IconSplit class="size-3.5" />
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>
    </article>
  )
}

function DrillPlansCard(props: {
  courseId: string
  plans: ReadonlyArray<StudyPlan>
  onNavigateDesk: (route: AppRoute) => void
}) {
  return (
    <article class="flex flex-col gap-2 rounded-[12px] border border-separator bg-surface p-3.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="text-sm font-semibold text-heading">预习 / 复习路线</span>
          <span class="text-xs text-muted tabular-nums">{props.plans.length} 套</span>
        </div>
        <button
          type="button"
          onClick={() => props.onNavigateDesk({ kind: 'course', courseId: props.courseId, tab: 'plan' })}
          class="cursor-pointer rounded-md px-2 py-0.5 text-xs font-medium text-accent hover:bg-hover"
        >
          展开规划
        </button>
      </div>
      <Show when={props.plans.length > 0} fallback={<p class="text-xs text-muted">尚未生成学习路线</p>}>
        <div class="flex flex-col gap-1">
          <For each={props.plans.slice(0, 4)}>
            {plan => {
              const done = createMemo(() => plan.steps.reduce((acc, s) => acc + (s.completed ? 1 : 0), 0))
              const ratio = () => (plan.steps.length > 0 ? done() / plan.steps.length : 0)
              return (
                <button
                  type="button"
                  onClick={() =>
                    props.onNavigateDesk({
                      kind: 'course',
                      courseId: props.courseId,
                      tab: 'plan',
                      planId: plan.id,
                    })
                  }
                  class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2 py-1.5 text-start hover:bg-hover"
                >
                  <span class="min-w-0 flex-1 truncate text-[13px] font-medium text-heading">{plan.title}</span>
                  <span class="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted tabular-nums">
                    <span>
                      {done()}/{plan.steps.length}
                    </span>
                    <ProgressRing
                      progress={ratio()}
                      size={16}
                      strokeWidth={2}
                      label={`路线进度 ${done()}/${plan.steps.length}`}
                    />
                  </span>
                </button>
              )
            }}
          </For>
        </div>
      </Show>
    </article>
  )
}

function DrillChaptersCard(props: {
  courseId: string
  totalNodeCount: number
  topChapters: ReadonlyArray<CourseTreeNode>
  onNavigateDesk: (route: AppRoute) => void
}) {
  return (
    <article class="flex flex-col gap-2 rounded-[12px] border border-separator bg-surface p-3.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-sm font-semibold text-heading">知识树脉络</span>
        <span class="text-xs text-muted tabular-nums">{props.totalNodeCount} 节</span>
      </div>
      <div class="flex flex-col gap-1">
        <For each={props.topChapters}>
          {node => (
            <button
              type="button"
              onClick={() =>
                props.onNavigateDesk({
                  kind: 'course',
                  courseId: props.courseId,
                  tab: 'notes',
                  nodeId: node.id,
                })
              }
              class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2 py-1.5 text-start hover:bg-hover"
            >
              <span class="min-w-0 flex-1 truncate text-[13px] text-heading">{node.title}</span>
              <Show when={node.activeWeaknessCount > 0}>
                <Badge tone="warning">{node.activeWeaknessCount} 错因</Badge>
              </Show>
            </button>
          )}
        </For>
      </div>
    </article>
  )
}

function DrillPracticeCard(props: {
  course: CourseSummary
  activeWeaknesses: ReadonlyArray<WeaknessItem>
  onNavigateDesk: (route: AppRoute) => void
}) {
  return (
    <article class="flex flex-col gap-2 rounded-[12px] border border-separator bg-surface p-3.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-sm font-semibold text-heading">习题与薄弱点</span>
        <div class="flex items-center gap-1">
          <button
            type="button"
            onClick={() =>
              props.onNavigateDesk({
                kind: 'course',
                courseId: props.course.id,
                tab: 'practice',
                practiceView: 'problems',
              })
            }
            class="cursor-pointer rounded-md px-2 py-0.5 text-xs font-medium text-accent hover:bg-hover"
          >
            去刷题 ({props.course.problemCount})
          </button>
        </div>
      </div>
      <Show
        when={props.activeWeaknesses.length > 0}
        fallback={<p class="text-xs text-muted">暂无未消除错因，可进入题库专项巩固</p>}
      >
        <div class="flex flex-col gap-1">
          <For each={props.activeWeaknesses.slice(0, 4)}>
            {weakness => (
              <button
                type="button"
                onClick={() =>
                  props.onNavigateDesk({
                    kind: 'course',
                    courseId: props.course.id,
                    tab: 'practice',
                    practiceView: 'weaknesses',
                  })
                }
                class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2 py-1.5 text-start hover:bg-hover"
              >
                <span class="min-w-0 flex-1 truncate text-[13px] text-heading">{weakness.title}</span>
                <Badge tone="warning">待攻克</Badge>
              </button>
            )}
          </For>
        </div>
      </Show>
    </article>
  )
}

function DrillSourcesCard(props: {
  courseId: string
  sources: ReadonlyArray<SourceRecord>
  onOpenImport: (courseId: string) => void
  onOpenSourceOnDesk: (courseId: string, source: SourceRecord) => void
}) {
  return (
    <article class="flex flex-col gap-2 rounded-[12px] border border-separator bg-surface p-3.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-sm font-semibold text-heading">课程资料原件</span>
        <button
          type="button"
          onClick={() => props.onOpenImport(props.courseId)}
          class="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium text-accent hover:bg-hover"
        >
          <IconPlus class="size-3" />
          <span>导入</span>
        </button>
      </div>
      <div class="flex flex-col gap-1">
        <For each={props.sources.slice(0, 5)}>
          {src => (
            <button
              type="button"
              onClick={() => props.onOpenSourceOnDesk(props.courseId, src)}
              class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2 py-1.5 text-start hover:bg-hover"
            >
              <div class="flex min-w-0 flex-1 items-center gap-2">
                <Badge tone="neutral">{sourceKindBadge.get(src.kind) ?? src.kind}</Badge>
                <span class="min-w-0 flex-1 truncate text-[13px] text-heading">{src.title}</span>
              </div>
              <span class="shrink-0 font-mono text-[11px] text-muted tabular-nums">
                {src.pageCount > 0 ? `${src.pageCount}p` : src.durationSec > 0 ? formatTimecode(src.durationSec) : ''}
              </span>
            </button>
          )}
        </For>
      </div>
    </article>
  )
}

export function buildCourseDrillBlocks(deps: {
  course: CourseSummary
  data: CourseDrillData
  kindFilter: FieldKindFilter
  onNavigateDesk: (route: AppRoute) => void
  onOpenSourceOnDesk: (courseId: string, source: SourceRecord) => void
  onStageItem: (item: StagedTrayItem) => void
  onOpenImport: (courseId: string) => void
}): FieldBlockDef[] {
  const blocks: FieldBlockDef[] = []
  const { course, data } = deps
  const showAll = deps.kindFilter === 'all'

  if (showAll || deps.kindFilter === 'notes') {
    blocks.push(
      createFieldBlock(
        `drill-notes-${course.id}`,
        `${course.name} 讲义 康奈尔 ${data.notes.map(n => n.title).join(' ')}`,
        () => (
          <DrillNotesCard
            course={course}
            notes={data.notes}
            onNavigateDesk={deps.onNavigateDesk}
            onStageItem={deps.onStageItem}
          />
        ),
      ),
    )
  }

  if (showAll || deps.kindFilter === 'plan') {
    blocks.push(
      createFieldBlock(
        `drill-plan-${course.id}`,
        `${course.name} 路线 计划 ${data.plans.map(p => p.title).join(' ')}`,
        () => <DrillPlansCard courseId={course.id} plans={data.plans} onNavigateDesk={deps.onNavigateDesk} />,
      ),
    )
  }

  if (showAll) {
    const topChapters: CourseTreeNode[] = []
    for (const node of data.nodes) {
      if (node.level <= 1) {
        topChapters.push(node)
        if (topChapters.length === 6) {
          break
        }
      }
    }
    blocks.push(
      createFieldBlock(
        `drill-chapters-${course.id}`,
        `${course.name} 章节 目录 ${topChapters.map(n => n.title).join(' ')}`,
        () => (
          <DrillChaptersCard
            courseId={course.id}
            totalNodeCount={data.nodes.length}
            topChapters={topChapters}
            onNavigateDesk={deps.onNavigateDesk}
          />
        ),
      ),
    )
  }

  if (showAll || deps.kindFilter === 'weaknesses' || deps.kindFilter === 'practice') {
    const activeWeak = data.weaknesses.filter(w => w.resolvedAt === null)
    blocks.push(
      createFieldBlock(
        `drill-practice-${course.id}`,
        `${course.name} 薄弱点 习题 刷题 ${activeWeak.map(w => w.title).join(' ')}`,
        () => <DrillPracticeCard course={course} activeWeaknesses={activeWeak} onNavigateDesk={deps.onNavigateDesk} />,
      ),
    )
  }

  if (showAll || deps.kindFilter === 'sources') {
    blocks.push(
      createFieldBlock(
        `drill-sources-${course.id}`,
        `${course.name} 资料 教材 课件 录音 ${data.sources.map(s => s.title).join(' ')}`,
        () => (
          <DrillSourcesCard
            courseId={course.id}
            sources={data.sources}
            onOpenImport={deps.onOpenImport}
            onOpenSourceOnDesk={deps.onOpenSourceOnDesk}
          />
        ),
      ),
    )
  }

  return blocks
}
