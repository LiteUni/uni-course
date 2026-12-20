import type { AccentFamily, ThemePreference } from '../../ui/theme.ts'

export type FieldKindFilter = 'all' | 'notes' | 'plan' | 'practice' | 'weaknesses' | 'sources'
export type FieldMode = 'study' | 'settings'
export type FieldBookmarkColor = 'halo' | 'life' | 'regolith' | 'afterglow'

export type FieldComposer = { kind: 'new-course' } | { kind: 'import'; courseId: string }

export interface KeptBookmark {
  id: string
  label: string
  color: FieldBookmarkColor
  courseFilterId: string | null
  kindFilter: FieldKindFilter
  queryText: string
}

export interface StagedTrayItem {
  id: string
  courseId: string
  courseName: string
  kind: 'notes' | 'plan' | 'qa' | 'practice' | 'evidence'
  title: string
  noteId?: string
  planId?: string
  nodeId?: string
  practiceView?: 'problems' | 'weaknesses'
  problemId?: string
  sourceId?: string
  pageNumber?: number
}

const bookmarksStorageKey = 'unicourse-kept-bookmarks'

export const fieldKindLabels: Record<FieldKindFilter, string> = {
  all: '全部内容',
  notes: '康奈尔讲义',
  plan: '学习路线',
  practice: '练习题库',
  weaknesses: '薄弱点',
  sources: '原件资料',
}

const defaultKeptBookmarks: ReadonlyArray<KeptBookmark> = [
  {
    id: 'bk-all',
    label: '全部学习场',
    color: 'halo',
    courseFilterId: null,
    kindFilter: 'all',
    queryText: '',
  },
  {
    id: 'bk-notes',
    label: '康奈尔讲义',
    color: 'life',
    courseFilterId: null,
    kindFilter: 'notes',
    queryText: '',
  },
  {
    id: 'bk-plan',
    label: '学习路线',
    color: 'regolith',
    courseFilterId: null,
    kindFilter: 'plan',
    queryText: '',
  },
  {
    id: 'bk-weaknesses',
    label: '待攻克薄弱点',
    color: 'afterglow',
    courseFilterId: null,
    kindFilter: 'weaknesses',
    queryText: '',
  },
]

function isValidKindFilter(value: unknown): value is FieldKindFilter {
  return (
    value === 'all' ||
    value === 'notes' ||
    value === 'plan' ||
    value === 'practice' ||
    value === 'weaknesses' ||
    value === 'sources'
  )
}

function isValidBookmarkColor(value: unknown): value is FieldBookmarkColor {
  return value === 'halo' || value === 'life' || value === 'regolith' || value === 'afterglow'
}

export function readStoredBookmarks(): KeptBookmark[] {
  try {
    const raw = localStorage.getItem(bookmarksStorageKey)
    if (raw === null) {
      return [...defaultKeptBookmarks]
    }
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return [...defaultKeptBookmarks]
    }
    const sanitized: KeptBookmark[] = []
    for (const entry of parsed) {
      if (typeof entry !== 'object' || entry === null) {
        continue
      }
      const record = entry as Record<string, unknown>
      const idVal = record['id']
      const labelVal = record['label']
      const colorVal = record['color']
      const kindVal = record['kindFilter']
      const courseFilterVal = record['courseFilterId']
      const queryTextVal = record['queryText']
      if (
        typeof idVal === 'string' &&
        typeof labelVal === 'string' &&
        labelVal.trim() !== '' &&
        isValidBookmarkColor(colorVal) &&
        isValidKindFilter(kindVal)
      ) {
        sanitized.push({
          id: idVal,
          label: labelVal,
          color: colorVal,
          courseFilterId: typeof courseFilterVal === 'string' ? courseFilterVal : null,
          kindFilter: kindVal,
          queryText: typeof queryTextVal === 'string' ? queryTextVal : '',
        })
      }
    }
    return sanitized.length > 0 ? sanitized : [...defaultKeptBookmarks]
  } catch {
    return [...defaultKeptBookmarks]
  }
}

export function writeStoredBookmarks(bookmarks: ReadonlyArray<KeptBookmark>): void {
  try {
    localStorage.setItem(bookmarksStorageKey, JSON.stringify(bookmarks))
  } catch {
    // Ignore storage quota errors
  }
}

export interface HorizonCommand {
  id: string
  label: string
  hint: string
  run: () => void
}

export function buildHorizonCommands(deps: {
  activeCourseId: string | null
  theme: ThemePreference
  accent: AccentFamily
  onNewCourse: () => void
  onOpenImport: (courseId: string) => void
  onToggleSettings: () => void
  onSetTheme: (theme: ThemePreference) => void
  onCycleAccent: () => void
  onClearFilters: () => void
}): HorizonCommand[] {
  const list: HorizonCommand[] = [
    {
      id: 'cmd-new-course',
      label: '新建课程',
      hint: '创建课程空间',
      run: deps.onNewCourse,
    },
    ...(deps.activeCourseId !== null
      ? [
          {
            id: 'cmd-import',
            label: '导入课程资料',
            hint: '扫描目录或上传课件/录音',
            run: () => deps.onOpenImport(deps.activeCourseId!),
          },
        ]
      : []),
    {
      id: 'cmd-settings',
      label: '设置与模型配置',
      hint: '⌘,',
      run: deps.onToggleSettings,
    },
    {
      id: 'cmd-theme-light',
      label: '切换浅色外观 Daybreak',
      hint: deps.theme === 'light' ? '当前' : '',
      run: () => deps.onSetTheme('light'),
    },
    {
      id: 'cmd-theme-dark',
      label: '切换深色外观 Starfield',
      hint: deps.theme === 'dark' ? '当前' : '',
      run: () => deps.onSetTheme('dark'),
    },
    {
      id: 'cmd-accent',
      label: '轮换 Cosmofi 强调色',
      hint: deps.accent,
      run: deps.onCycleAccent,
    },
    {
      id: 'cmd-clear',
      label: '重置筛选回到场地中心',
      hint: 'Home',
      run: deps.onClearFilters,
    },
  ]
  return list
}
