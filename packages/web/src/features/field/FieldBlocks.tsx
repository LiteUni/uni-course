import type { CourseSummary, SourceRecord } from '../../api/client.ts'
import type { AppRoute } from '../../router/routes.ts'
import type { CourseDrillData } from './CourseDrillCards.tsx'
import type { FieldComposer, FieldKindFilter, StagedTrayItem } from './fieldState.ts'
import type { JSX } from '@solidjs/web'
import { CourseComposerCard } from './CourseComposerCard.tsx'
import { buildCourseDrillBlocks } from './CourseDrillCards.tsx'
import { buildCourseOverviewBlocks } from './CourseOverviewCards.tsx'

export type { CourseDrillData } from './CourseDrillCards.tsx'

export interface FieldBlockDef {
  id: string
  searchLower: string
  render: () => JSX.Element
}

export function createFieldBlock(id: string, searchText: string, render: () => JSX.Element): FieldBlockDef {
  return {
    id,
    searchLower: searchText.toLowerCase(),
    render,
  }
}

export function filterFieldBlocks<T extends { searchLower: string }>(
  blocks: ReadonlyArray<T>,
  normalizedQuery: string,
): ReadonlyArray<T> {
  if (normalizedQuery === '' || normalizedQuery.startsWith('>')) {
    return blocks
  }
  return blocks.filter(b => b.searchLower.includes(normalizedQuery))
}

export function buildStudyFieldBlocks(deps: {
  courses: ReadonlyArray<CourseSummary>
  courseFilterId: string | null
  kindFilter: FieldKindFilter
  composer: FieldComposer | null
  drillData: CourseDrillData | null
  onCloseComposer: () => void
  onCreateCourse: (name: string, term: string) => Promise<void>
  onImported: (courseId: string) => Promise<void>
  onDrillCourse: (courseId: string) => void
  onNavigateDesk: (route: AppRoute) => void
  onOpenSourceOnDesk: (courseId: string, source: SourceRecord) => void
  onStageItem: (item: StagedTrayItem) => void
  onOpenImport: (courseId: string) => void
}): FieldBlockDef[] {
  const blocks: FieldBlockDef[] = []
  const activeCourse =
    deps.courseFilterId !== null ? (deps.courses.find(c => c.id === deps.courseFilterId) ?? null) : null

  if (deps.composer !== null) {
    const composer = deps.composer
    blocks.push(
      createFieldBlock(`composer-${composer.kind}`, '新建课程 导入资料', () => (
        <CourseComposerCard
          composer={composer}
          courses={deps.courses}
          onClose={deps.onCloseComposer}
          onCreateCourse={deps.onCreateCourse}
          onImported={deps.onImported}
        />
      )),
    )
  }

  if (activeCourse !== null && deps.drillData?.courseId === activeCourse.id) {
    blocks.push(
      ...buildCourseDrillBlocks({
        course: activeCourse,
        data: deps.drillData,
        kindFilter: deps.kindFilter,
        onNavigateDesk: deps.onNavigateDesk,
        onOpenSourceOnDesk: deps.onOpenSourceOnDesk,
        onStageItem: deps.onStageItem,
        onOpenImport: deps.onOpenImport,
      }),
    )
    return blocks
  }

  blocks.push(
    ...buildCourseOverviewBlocks({
      courses: deps.courses,
      kindFilter: deps.kindFilter,
      onDrillCourse: deps.onDrillCourse,
      onNavigateDesk: deps.onNavigateDesk,
      onStageItem: deps.onStageItem,
      onOpenImport: deps.onOpenImport,
    }),
  )
  return blocks
}
