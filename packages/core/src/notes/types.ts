import type { StudyPlanMode } from '../config/settings.ts'
import { z } from 'zod'

export const cornellModuleKinds = ['concept', 'examples', 'self_test'] as const
export type CornellModuleKind = (typeof cornellModuleKinds)[number]

const cornellRowSchema = z.object({
  cueTitle: z.string().min(1),
  cueQuestion: z.string().min(1),
  noteMarkdown: z.string().min(1),
  answerMarkdown: z.string().optional(),
})

const cornellModuleSchema = z.object({
  number: z.string().min(1),
  title: z.string().min(1),
  subtitle: z.string().default(''),
  kind: z.enum(cornellModuleKinds).default('concept'),
  nodeId: z.string().nullable().optional(),
  rows: z.array(cornellRowSchema).min(1),
})

export const studyNoteGenerationSchema = z.object({
  title: z.string().min(1),
  subtitle: z.string().default(''),
  modules: z.array(cornellModuleSchema).min(1),
})

export interface CornellRow {
  cueTitle: string
  cueQuestion: string
  noteMarkdown: string
  answerMarkdown?: string
}

export interface CornellModule {
  id: string
  number: string
  title: string
  subtitle: string
  kind: CornellModuleKind
  nodeId: string | null
  rows: CornellRow[]
}

export interface StudyNoteRecord {
  id: string
  courseId: string
  nodeId: string | null
  scopeNodeIds: string[]
  mode: StudyPlanMode
  title: string
  subtitle: string
  modules: CornellModule[]
  createdAt: string
  updatedAt: string
}

export interface StudyNoteSummary {
  id: string
  courseId: string
  nodeId: string | null
  scopeNodeIds: string[]
  mode: StudyPlanMode
  title: string
  subtitle: string
  moduleCount: number
  createdAt: string
  updatedAt: string
}
