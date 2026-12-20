import type { CourseSummary } from '../../api/client.ts'
import type { AppRoute } from '../../router/routes.ts'
import type { DeskSummaryItem } from '../desk/deskTypes.ts'
import type { FieldBlockDef } from './FieldBlocks.tsx'
import type { FieldKindFilter, StagedTrayItem } from './fieldState.ts'
import { For, Show } from 'solid-js'
import {
  IconBook,
  IconCheck,
  IconChevronRight,
  IconDesk,
  IconPlus,
  IconSplit,
  IconUpload,
} from '../../components/Icons.tsx'
import { Badge } from '../../components/ui/Badge.tsx'
import { Button } from '../../components/ui/Button.tsx'
import { ProgressRing } from '../../components/ui/ProgressRing.tsx'
import { createFieldBlock } from './FieldBlocks.tsx'

function CourseSummaryCard(props: {
  course: CourseSummary
  onDrillCourse: (courseId: string) => void
  onOpenImport: (courseId: string) => void
  onNavigateDesk: (route: AppRoute) => void
}) {
  const planRatio = () =>
    props.course.latestPlan && props.course.latestPlan.totalSteps > 0
      ? props.course.latestPlan.completedSteps / props.course.latestPlan.totalSteps
      : 0

  return (
    <article class="flex flex-col gap-2.5 rounded-[12px] border border-separator bg-surface p-3.5 transition-colors duration-[var(--duration-fast)] hover:border-heading/30">
      <div class="flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={() => props.onDrillCourse(props.course.id)}
          class="group/hdr flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg p-1 text-start hover:bg-hover"
        >
          <div class="flex size-7 shrink-0 items-center justify-center rounded-lg bg-inset text-heading">
            <IconBook class="size-3.5" />
          </div>
          <div class="min-w-0 flex-1">
            <div class="flex items-baseline gap-1.5">
              <span class="truncate text-sm font-semibold text-heading">{props.course.name}</span>
              <Show when={props.course.term}>
                <span class="shrink-0 text-[11px] text-muted">{props.course.term}</span>
              </Show>
            </div>
          </div>
          <IconChevronRight class="size-3.5 shrink-0 text-muted opacity-70 group-hover/hdr:translate-x-0.5 group-hover/hdr:text-heading" />
        </button>

        <div class="flex shrink-0 items-center gap-1.5 pt-1">
          <Show when={props.course.latestPlan}>
            {plan => (
              <ProgressRing
                progress={planRatio()}
                size={18}
                strokeWidth={2}
                label={`路线 ${plan().completedSteps}/${plan().totalSteps}`}
              />
            )}
          </Show>
          <Button size="sm" variant="ghost" onClick={() => props.onOpenImport(props.course.id)}>
            导入
          </Button>
        </div>
      </div>

      <div class="flex flex-col gap-0.5">
        <Show when={props.course.latestNote}>
          {note => (
            <button
              type="button"
              onClick={() =>
                props.onNavigateDesk({
                  kind: 'course',
                  courseId: props.course.id,
                  tab: 'notes',
                  noteId: note().id,
                })
              }
              class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-start transition-colors duration-[var(--duration-fast)] hover:bg-hover"
            >
              <span class="truncate text-[13px] font-medium text-heading">{note().title}</span>
              <Badge tone={note().mode === 'preview' ? 'accent' : 'warning'}>
                {note().mode === 'preview' ? '预习讲义' : '复习讲义'}
              </Badge>
            </button>
          )}
        </Show>

        <Show when={props.course.latestPlan}>
          {plan => (
            <button
              type="button"
              onClick={() =>
                props.onNavigateDesk({
                  kind: 'course',
                  courseId: props.course.id,
                  tab: 'plan',
                  planId: plan().id,
                })
              }
              class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-start transition-colors duration-[var(--duration-fast)] hover:bg-hover"
            >
              <span class="truncate text-xs text-muted">{plan().title}</span>
              <span class="shrink-0 text-[11px] text-muted tabular-nums">
                {plan().completedSteps}/{plan().totalSteps}
              </span>
            </button>
          )}
        </Show>
      </div>

      <div class="flex items-center justify-between gap-2 border-t border-separator-subtle pt-2 text-[11px] text-muted tabular-nums">
        <span>
          {props.course.noteCount ?? 0} 讲义 · {props.course.nodeCount} 节 · {props.course.problemCount} 题 ·{' '}
          {props.course.sourceCount} 资料
        </span>
        <div class="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => props.onNavigateDesk({ kind: 'course', courseId: props.course.id, tab: 'notes' })}
            class="cursor-pointer rounded px-1.5 py-0.5 hover:bg-hover hover:text-heading"
          >
            讲义
          </button>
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
            class="cursor-pointer rounded px-1.5 py-0.5 hover:bg-hover hover:text-heading"
          >
            刷题
          </button>
        </div>
      </div>
    </article>
  )
}

function RecentNotesCard(props: {
  courses: ReadonlyArray<CourseSummary>
  onNavigateDesk: (route: AppRoute) => void
  onStageItem: (item: StagedTrayItem) => void
}) {
  return (
    <article class="flex flex-col gap-2 rounded-[12px] border border-separator-subtle bg-surface p-3.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-semibold text-heading">最近康奈尔讲义</span>
        <Badge tone="accent">可遮挡自测</Badge>
      </div>
      <div class="flex flex-col gap-1">
        <For each={props.courses.slice(0, 3)}>
          {c => {
            const note = () => c.latestNote!
            return (
              <div class="group flex items-center gap-1 rounded-[7px] px-2 py-1.5 hover:bg-hover">
                <button
                  type="button"
                  onClick={() =>
                    props.onNavigateDesk({
                      kind: 'course',
                      courseId: c.id,
                      tab: 'notes',
                      noteId: note().id,
                    })
                  }
                  class="flex min-w-0 flex-1 cursor-pointer flex-col text-start"
                >
                  <span class="truncate text-[13px] font-medium text-heading">{note().title}</span>
                  <span class="truncate text-[11px] text-muted">{c.name}</span>
                </button>
                <button
                  type="button"
                  title="暂存至右侧托盘"
                  onClick={() =>
                    props.onStageItem({
                      id: `tray-note-${note().id}`,
                      courseId: c.id,
                      courseName: c.name,
                      kind: 'notes',
                      title: note().title,
                      noteId: note().id,
                    })
                  }
                  class="cursor-pointer rounded p-1 text-muted opacity-0 transition-opacity group-hover:opacity-100 hover:text-heading"
                >
                  <IconSplit class="size-3.5" />
                </button>
              </div>
            )
          }}
        </For>
      </div>
    </article>
  )
}

function ActivePlansCard(props: { courses: ReadonlyArray<CourseSummary>; onNavigateDesk: (route: AppRoute) => void }) {
  return (
    <article class="flex flex-col gap-2 rounded-[12px] border border-separator-subtle bg-surface p-3.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-semibold text-heading">进行中路线</span>
        <span class="text-[11px] text-muted tabular-nums">{props.courses.length} 项</span>
      </div>
      <div class="flex flex-col gap-1">
        <For each={props.courses.slice(0, 3)}>
          {c => {
            const plan = () => c.latestPlan!
            return (
              <button
                type="button"
                onClick={() =>
                  props.onNavigateDesk({
                    kind: 'course',
                    courseId: c.id,
                    tab: 'plan',
                    planId: plan().id,
                  })
                }
                class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-start hover:bg-hover"
              >
                <div class="min-w-0 flex-1">
                  <div class="truncate text-[13px] font-medium text-heading">{plan().title}</div>
                  <div class="truncate text-[11px] text-muted">{c.name}</div>
                </div>
                <span class="shrink-0 font-mono text-xs text-muted tabular-nums">
                  {plan().completedSteps}/{plan().totalSteps}
                </span>
              </button>
            )
          }}
        </For>
      </div>
    </article>
  )
}

function PracticeWeaknessesCard(props: {
  courses: ReadonlyArray<CourseSummary>
  onNavigateDesk: (route: AppRoute) => void
}) {
  return (
    <article class="flex flex-col gap-2 rounded-[12px] border border-separator-subtle bg-surface p-3.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-semibold text-heading">错因雷达与题库</span>
        <Badge tone="warning">专项突破</Badge>
      </div>
      <div class="flex flex-col gap-1">
        <For each={props.courses.slice(0, 3)}>
          {c => (
            <button
              type="button"
              onClick={() =>
                props.onNavigateDesk({
                  kind: 'course',
                  courseId: c.id,
                  tab: 'practice',
                  practiceView: c.activeWeaknessCount > 0 ? 'weaknesses' : 'problems',
                })
              }
              class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-start hover:bg-hover"
            >
              <span class="truncate text-[13px] font-medium text-heading">{c.name}</span>
              <span class="shrink-0 text-xs text-muted tabular-nums">
                {c.activeWeaknessCount > 0 ? `${c.activeWeaknessCount} 项错因` : `${c.problemCount} 道习题`}
              </span>
            </button>
          )}
        </For>
      </div>
    </article>
  )
}

function WorkbenchActionsCard(props: {
  firstCourse: CourseSummary | undefined
  desks: ReadonlyArray<DeskSummaryItem>
  onOpenNewCourse: () => void
  onOpenImport: (courseId: string) => void
  onEnterDesk: (deskId?: string) => void
  onOpenSettings: () => void
}) {
  return (
    <article class="flex flex-col gap-1.5 rounded-[12px] border border-separator-subtle bg-surface p-3.5">
      <span class="px-1 text-xs font-semibold text-heading">工作台动作</span>
      <button
        type="button"
        onClick={() => props.onOpenNewCourse()}
        class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-start text-[13px] text-foreground hover:bg-hover hover:text-heading"
      >
        <span class="flex items-center gap-2">
          <IconPlus class="size-3.5 text-accent" />
          <span>新建课程空间</span>
        </span>
        <span class="font-mono text-[11px] text-muted">&gt;新建课程</span>
      </button>
      <Show when={props.firstCourse}>
        {first => (
          <button
            type="button"
            onClick={() => props.onOpenImport(first().id)}
            class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-start text-[13px] text-foreground hover:bg-hover hover:text-heading"
          >
            <span class="flex items-center gap-2">
              <IconUpload class="size-3.5 text-muted" />
              <span>向 {first().name} 导入资料</span>
            </span>
            <span class="font-mono text-[11px] text-muted">+资料</span>
          </button>
        )}
      </Show>
      <For each={props.desks} keyed={desk => desk.id}>
        {desk => (
          <button
            type="button"
            onClick={() => props.onEnterDesk(desk().id)}
            class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-start text-[13px] text-foreground hover:bg-hover hover:text-heading"
          >
            <span class="flex min-w-0 items-center gap-2">
              <IconDesk class="size-3.5 shrink-0 text-muted" />
              <span class="truncate">
                书桌 {desk().index} · {desk().courseName}（{desk().tabLabel}）
              </span>
            </span>
            <span class="shrink-0 font-mono text-[11px] text-muted">
              {desk().active ? '⌘0' : `${desk().sheetCount} 栏`}
            </span>
          </button>
        )}
      </For>
      <button
        type="button"
        onClick={() => props.onOpenSettings()}
        class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-start text-[13px] text-foreground hover:bg-hover hover:text-heading"
      >
        <span class="flex items-center gap-2">
          <IconCheck class="size-3.5 text-muted" />
          <span>外观、强调色与模型设置</span>
        </span>
        <span class="font-mono text-[11px] text-muted">⌘,</span>
      </button>
    </article>
  )
}

export function buildWorkbenchActionsBlock(deps: {
  firstCourse: CourseSummary | undefined
  deskSearchKey: string
  getDesks: () => ReadonlyArray<DeskSummaryItem>
  onOpenNewCourse: () => void
  onOpenImport: (courseId: string) => void
  onOpenSettings: () => void
  onEnterDesk: (deskId?: string) => void
}): FieldBlockDef {
  return createFieldBlock(
    'workbench-actions-block',
    deps.deskSearchKey !== ''
      ? `新建课程 导入资料 设置 书桌 快捷键 ${deps.deskSearchKey}`
      : '新建课程 导入资料 设置 快捷键',
    () => (
      <WorkbenchActionsCard
        firstCourse={deps.firstCourse}
        desks={deps.getDesks()}
        onOpenNewCourse={deps.onOpenNewCourse}
        onOpenImport={deps.onOpenImport}
        onEnterDesk={deps.onEnterDesk}
        onOpenSettings={deps.onOpenSettings}
      />
    ),
  )
}

export function buildCourseOverviewBlocks(deps: {
  courses: ReadonlyArray<CourseSummary>
  kindFilter: FieldKindFilter
  onDrillCourse: (courseId: string) => void
  onNavigateDesk: (route: AppRoute) => void
  onStageItem: (item: StagedTrayItem) => void
  onOpenImport: (courseId: string) => void
}): FieldBlockDef[] {
  const blocks: FieldBlockDef[] = []

  for (const course of deps.courses) {
    // Newline-delimited fields match single-line queries within each field without cross-field false positives
    const searchText = [course.name, course.term, course.latestNote?.title ?? '', course.latestPlan?.title ?? ''].join(
      '\n',
    )
    blocks.push(
      createFieldBlock(`course-${course.id}`, searchText, () => (
        <CourseSummaryCard
          course={course}
          onDrillCourse={deps.onDrillCourse}
          onOpenImport={deps.onOpenImport}
          onNavigateDesk={deps.onNavigateDesk}
        />
      )),
    )
  }

  if (deps.kindFilter === 'all' || deps.kindFilter === 'notes') {
    const latestNotes = deps.courses.filter(c => c.latestNote !== null && c.latestNote !== undefined)
    if (latestNotes.length > 0) {
      blocks.push(
        createFieldBlock(
          'recent-notes-block',
          `康奈尔讲义 预习 复习 ${latestNotes.map(c => `${c.name} ${c.latestNote!.title}`).join(' ')}`,
          () => (
            <RecentNotesCard
              courses={latestNotes}
              onNavigateDesk={deps.onNavigateDesk}
              onStageItem={deps.onStageItem}
            />
          ),
        ),
      )
    }
  }

  if (deps.kindFilter === 'all' || deps.kindFilter === 'plan') {
    const activePlans = deps.courses.filter(c => c.latestPlan !== null && c.latestPlan !== undefined)
    if (activePlans.length > 0) {
      blocks.push(
        createFieldBlock(
          'active-plans-block',
          `学习路线 预习 复习 ${activePlans.map(c => `${c.name} ${c.latestPlan!.title}`).join(' ')}`,
          () => <ActivePlansCard courses={activePlans} onNavigateDesk={deps.onNavigateDesk} />,
        ),
      )
    }
  }

  if (deps.kindFilter === 'all' || deps.kindFilter === 'weaknesses' || deps.kindFilter === 'practice') {
    const weaknessCourses = deps.courses.filter(c => c.activeWeaknessCount > 0 || c.problemCount > 0)
    if (weaknessCourses.length > 0) {
      blocks.push(
        createFieldBlock(
          'practice-weaknesses-block',
          `薄弱点 错因 刷题 练习 ${weaknessCourses.map(c => c.name).join(' ')}`,
          () => <PracticeWeaknessesCard courses={weaknessCourses} onNavigateDesk={deps.onNavigateDesk} />,
        ),
      )
    }
  }

  return blocks
}
