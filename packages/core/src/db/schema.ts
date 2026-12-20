import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const courses = sqliteTable('courses', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  term: text('term').notNull().default(''),
  description: text('description').notNull().default(''),
  createdAt: text('created_at').notNull(),
})

export const sources = sqliteTable(
  'sources',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    originalFilename: text('original_filename').notNull(),
    contentHash: text('content_hash').notNull(),
    assetRelPath: text('asset_rel_path').notNull(),
    mimeType: text('mime_type').notNull(),
    pageCount: integer('page_count').notNull().default(0),
    durationSec: real('duration_sec').notNull().default(0),
    puaWarning: integer('pua_warning', { mode: 'boolean' }).notNull().default(false),
    status: text('status').notNull().default('pending'),
    progressMessage: text('progress_message').notNull().default(''),
    errorMessage: text('error_message').notNull().default(''),
    createdAt: text('created_at').notNull(),
  },
  t => [
    index('idx_sources_course_hash').on(t.courseId, t.contentHash),
    index('idx_sources_course_status').on(t.courseId, t.status),
  ],
)

export const courseNodes = sqliteTable(
  'course_nodes',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    sourceId: text('source_id').references(() => sources.id, { onDelete: 'cascade' }),
    parentId: text('parent_id'),
    orderIndex: integer('order_index').notNull().default(0),
    level: integer('level').notNull().default(1),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    keyFormulasJson: text('key_formulas_json').notNull().default('[]'),
    prerequisitesJson: text('prerequisites_json').notNull().default('[]'),
    pageStart: integer('page_start'),
    pageEnd: integer('page_end'),
    timeStartSec: real('time_start_sec'),
    timeEndSec: real('time_end_sec'),
  },
  t => [
    index('idx_nodes_course').on(t.courseId, t.orderIndex),
    index('idx_nodes_source').on(t.sourceId),
    index('idx_nodes_course_parent').on(t.courseId, t.parentId),
  ],
)

export const nodeAnchors = sqliteTable(
  'node_anchors',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    nodeId: text('node_id')
      .notNull()
      .references(() => courseNodes.id, { onDelete: 'cascade' }),
    sourceId: text('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    unitType: text('unit_type').notNull(),
    unitId: text('unit_id').notNull(),
    relation: text('relation').notNull(),
  },
  t => [
    index('idx_node_anchors_course_node').on(t.courseId, t.nodeId),
    index('idx_node_anchors_unit').on(t.unitType, t.unitId),
    index('idx_node_anchors_source').on(t.sourceId),
    index('idx_node_anchors_node').on(t.nodeId),
    index('idx_node_anchors_course_type_node').on(t.courseId, t.unitType, t.nodeId),
  ],
)

export const evidenceUnits = sqliteTable(
  'evidence_units',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    sourceId: text('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    nodeId: text('node_id').references(() => courseNodes.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    pageNumber: integer('page_number'),
    timeStartSec: real('time_start_sec'),
    timeEndSec: real('time_end_sec'),
    markdownText: text('markdown_text').notNull().default(''),
    visualDescription: text('visual_description').notNull().default(''),
    rawNativeText: text('raw_native_text').notNull().default(''),
    hasPuaChars: integer('has_pua_chars', { mode: 'boolean' }).notNull().default(false),
    imageRelPath: text('image_rel_path'),
    generatorModel: text('generator_model').notNull().default(''),
  },
  t => [
    index('idx_evidence_source').on(t.sourceId, t.pageNumber),
    index('idx_evidence_course_node').on(t.courseId, t.nodeId),
    index('idx_evidence_node').on(t.nodeId),
    index('idx_evidence_course_kind').on(t.courseId, t.kind),
  ],
)

export const problems = sqliteTable(
  'problems',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    sourceId: text('source_id').references(() => sources.id, { onDelete: 'cascade' }),
    nodeIdsJson: text('node_ids_json').notNull().default('[]'),
    origin: text('origin').notNull(),
    problemCode: text('problem_code').notNull(),
    stemMarkdown: text('stem_markdown').notNull(),
    visualDescription: text('visual_description').notNull().default(''),
    cropImageRelPath: text('crop_image_rel_path'),
    pageNumber: integer('page_number'),
    bboxJson: text('bbox_json'),
    answerMarkdown: text('answer_markdown').notNull().default(''),
    solutionMarkdown: text('solution_markdown').notNull().default(''),
    verificationCode: text('verification_code').notNull().default(''),
    targetWeaknessId: text('target_weakness_id'),
    createdAt: text('created_at').notNull(),
  },
  t => [
    index('idx_problems_course').on(t.courseId, t.problemCode),
    index('idx_problems_source').on(t.sourceId),
    index('idx_problems_course_weakness').on(t.courseId, t.targetWeaknessId),
    index('idx_problems_course_origin').on(t.courseId, t.origin),
  ],
)

export const answerRecords = sqliteTable(
  'answer_records',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    sourceId: text('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    problemCode: text('problem_code').notNull(),
    normalizedCode: text('normalized_code').notNull(),
    answerMarkdown: text('answer_markdown').notNull(),
    isMarked: integer('is_marked', { mode: 'boolean' }).notNull().default(false),
  },
  t => [
    index('idx_answer_records_course_code').on(t.courseId, t.normalizedCode),
    index('idx_answer_records_source').on(t.sourceId),
  ],
)

export const knowledgeMastery = sqliteTable(
  'knowledge_mastery',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    nodeId: text('node_id')
      .notNull()
      .references(() => courseNodes.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('unseen'),
    accuracyScore: real('accuracy_score').notNull().default(0),
    attemptCount: integer('attempt_count').notNull().default(0),
    updatedAt: text('updated_at').notNull(),
  },
  t => [
    index('idx_knowledge_mastery_course_node').on(t.courseId, t.nodeId),
    index('idx_knowledge_mastery_node').on(t.nodeId),
  ],
)

export const weaknessLedger = sqliteTable(
  'weakness_ledger',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    nodeId: text('node_id').references(() => courseNodes.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    errorPattern: text('error_pattern').notNull(),
    severity: integer('severity').notNull().default(2),
    attemptCount: integer('attempt_count').notNull().default(1),
    resolvedAt: text('resolved_at'),
    updatedAt: text('updated_at').notNull(),
  },
  t => [
    index('idx_weakness_ledger_course_resolved').on(t.courseId, t.resolvedAt),
    index('idx_weakness_ledger_node').on(t.nodeId),
    index('idx_weakness_ledger_course_node_resolved').on(t.courseId, t.nodeId, t.resolvedAt),
    index('idx_weakness_ledger_course_updated').on(t.courseId, t.updatedAt),
  ],
)

export const practiceAttempts = sqliteTable(
  'practice_attempts',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    problemId: text('problem_id')
      .notNull()
      .references(() => problems.id, { onDelete: 'cascade' }),
    userAnswerText: text('user_answer_text').notNull().default(''),
    userAnswerImageRelPath: text('user_answer_image_rel_path'),
    verdict: text('verdict').notNull(),
    feedbackMarkdown: text('feedback_markdown').notNull(),
    detectedWeaknessIdsJson: text('detected_weakness_ids_json').notNull().default('[]'),
    createdAt: text('created_at').notNull(),
  },
  t => [
    index('idx_practice_attempts_problem').on(t.problemId, t.createdAt),
    index('idx_practice_attempts_course').on(t.courseId, t.createdAt),
  ],
)

export const studyPlans = sqliteTable(
  'study_plans',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    mode: text('mode').notNull(),
    title: text('title').notNull(),
    stepsJson: text('steps_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  t => [index('idx_study_plans_course').on(t.courseId, t.createdAt)],
)

export const studyNotes = sqliteTable(
  'study_notes',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    nodeId: text('node_id').references(() => courseNodes.id, { onDelete: 'set null' }),
    scopeNodeIdsJson: text('scope_node_ids_json').notNull().default('[]'),
    mode: text('mode').notNull(),
    title: text('title').notNull(),
    subtitle: text('subtitle').notNull().default(''),
    modulesJson: text('modules_json').notNull().default('[]'),
    moduleCount: integer('module_count').notNull().default(0),
    pdfValidator: text('pdf_validator').notNull().default(''),
    pdfValidatorCourseName: text('pdf_validator_course_name').notNull().default(''),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  t => [index('idx_study_notes_course').on(t.courseId, t.updatedAt), index('idx_study_notes_node').on(t.nodeId)],
)

export const chatThreads = sqliteTable(
  'chat_threads',
  {
    id: text('id').primaryKey(),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  t => [index('idx_chat_threads_course').on(t.courseId, t.updatedAt)],
)

export const chatMessages = sqliteTable(
  'chat_messages',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id')
      .notNull()
      .references(() => chatThreads.id, { onDelete: 'cascade' }),
    courseId: text('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    contentMarkdown: text('content_markdown').notNull(),
    citationsJson: text('citations_json').notNull().default('[]'),
    traceJson: text('trace_json').notNull().default('[]'),
    wireMessagesJson: text('wire_messages_json').notNull().default('[]'),
    createdAt: text('created_at').notNull(),
  },
  t => [
    index('idx_chat_messages_thread').on(t.threadId, t.createdAt),
    index('idx_chat_messages_course').on(t.courseId),
  ],
)

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})
