import type { ServerRuntime } from './context.ts'
import type { JobStatusEvent } from './jobs.ts'
import type { AppDatabase } from '@uni-course/core'
import { Buffer } from 'node:buffer'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appSettings,
  chatMessages,
  chatThreads,
  courseNodes,
  courses,
  evidenceUnits,
  hybridSearch,
  indexCourseRecords,
  nodeAnchors,
  practiceAttempts,
  problems,
  sources,
  studyNotes,
  studyPlans,
  weaknessLedger,
} from '@uni-course/core'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from './app.ts'
import { createServerRuntime } from './context.ts'
import { MultipartParseError, parseMultipartToStagedFiles } from './http/multipart.ts'
import { IngestionQueue } from './jobs.ts'

const cleanupList: Array<{ runtime: ServerRuntime; dirs: string[] }> = []

function createTrackedTempDir(dirs: string[], prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function setupServerTest(options?: { withWebDist?: boolean }) {
  const dirs: string[] = []
  const dataDir = createTrackedTempDir(dirs, 'unicourse-srv-')
  const webDistDir = options?.withWebDist === true ? createTrackedTempDir(dirs, 'unicourse-web-dist-') : undefined
  if (webDistDir !== undefined) {
    mkdirSync(path.join(webDistDir, 'assets'), { recursive: true })
  }
  const runtime = createServerRuntime({ dataDir })
  const app = createApp(runtime, webDistDir !== undefined ? { webDistDir } : undefined)
  cleanupList.push({ runtime, dirs })
  return { app, runtime, dirs, webDistDir }
}

type TestApp = ReturnType<typeof createApp>

async function sendJson<T>(
  app: TestApp,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await app.request(url, {
    method,
    ...(body !== undefined
      ? {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {}),
  })
  return { status: res.status, data: (await res.json()) as T }
}

const defaultTimestamp = '2026-10-01T00:00:00.000Z'

function seedCourse(
  database: AppDatabase,
  values: Partial<typeof courses.$inferInsert> & { id: string; name: string },
) {
  database.db
    .insert(courses)
    .values({
      term: '2026秋',
      description: '',
      createdAt: defaultTimestamp,
      ...values,
    })
    .run()
}

function seedSource(
  database: AppDatabase,
  values: Partial<typeof sources.$inferInsert> & { id: string; courseId: string },
) {
  database.db
    .insert(sources)
    .values({
      kind: 'slides',
      title: values.id,
      originalFilename: `${values.id}.pdf`,
      contentHash: `hash-${values.id}`,
      assetRelPath: `assets/${values.courseId}/${values.id}.pdf`,
      mimeType: 'application/pdf',
      pageCount: 1,
      durationSec: 0,
      puaWarning: false,
      status: 'ready',
      progressMessage: 'ok',
      errorMessage: '',
      createdAt: defaultTimestamp,
      ...values,
    })
    .run()
}

function seedCourseNode(
  database: AppDatabase,
  values: Partial<typeof courseNodes.$inferInsert> & { id: string; courseId: string; title: string },
) {
  database.db
    .insert(courseNodes)
    .values({
      sourceId: null,
      parentId: null,
      orderIndex: 1,
      level: 1,
      kind: 'chapter',
      summary: '',
      keyFormulasJson: '[]',
      prerequisitesJson: '[]',
      pageStart: 1,
      pageEnd: 10,
      timeStartSec: null,
      timeEndSec: null,
      ...values,
    })
    .run()
}

function seedProblem(
  database: AppDatabase,
  values: Partial<typeof problems.$inferInsert> & { id: string; courseId: string; problemCode: string },
) {
  database.db
    .insert(problems)
    .values({
      sourceId: null,
      nodeIdsJson: '[]',
      origin: 'corpus',
      stemMarkdown: 's',
      visualDescription: '',
      cropImageRelPath: null,
      pageNumber: 1,
      bboxJson: null,
      answerMarkdown: '',
      solutionMarkdown: '',
      verificationCode: '',
      targetWeaknessId: null,
      createdAt: defaultTimestamp,
      ...values,
    })
    .run()
}

function seedWeakness(
  database: AppDatabase,
  values: Partial<typeof weaknessLedger.$inferInsert> & { id: string; courseId: string; title: string },
) {
  database.db
    .insert(weaknessLedger)
    .values({
      nodeId: null,
      errorPattern: 'err',
      severity: 2,
      attemptCount: 1,
      resolvedAt: null,
      updatedAt: defaultTimestamp,
      ...values,
    })
    .run()
}

function writeDataFile(dataDir: string, relPath: string, content: string | Buffer) {
  const absPath = path.join(dataDir, relPath)
  mkdirSync(path.dirname(absPath), { recursive: true })
  writeFileSync(absPath, content)
}

afterEach(() => {
  vi.unstubAllEnvs()
  while (cleanupList.length > 0) {
    const item = cleanupList.pop()!
    item.runtime.close()
    for (const dir of item.dirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('server HTTP API routes', () => {
  it('supports health checks, course creation/listing, directory scanning, and tree queries', async () => {
    const { app, dirs } = setupServerTest()

    expect(await sendJson(app, 'GET', '/api/health')).toEqual({ status: 200, data: { ok: true } })

    const created = await sendJson<{ course: { id: string; name: string } }>(app, 'POST', '/api/courses', {
      name: '材料力学 Ⅰ',
      term: '2026秋',
      description: '第8章与第10章测试',
    })
    expect(created.status).toBe(201)
    expect(created.data.course.name).toBe('材料力学 Ⅰ')

    const listRes = await sendJson<{ courses: Array<{ id: string; name: string }> }>(app, 'GET', '/api/courses')
    expect(listRes.status).toBe(200)
    expect(listRes.data.courses.some(c => c.id === created.data.course.id && c.name === '材料力学 Ⅰ')).toBe(true)

    const scanRoot = createTrackedTempDir(dirs, 'unicourse-scan-')
    writeDataFile(scanRoot, '课件/8/lecture8.pdf', 'pdf')
    writeDataFile(scanRoot, '作业/8/hw8.pdf', 'pdf')

    const scanRes = await sendJson<{ files: Array<{ relPath: string; kind: string }> }>(
      app,
      'POST',
      `/api/courses/${created.data.course.id}/sources/scan-directory`,
      { dirPath: scanRoot },
    )
    expect(scanRes.status).toBe(200)
    expect(scanRes.data.files).toHaveLength(2)
    expect(scanRes.data.files.find(f => f.relPath === '课件/8/lecture8.pdf')?.kind).toBe('slides')

    const badScanRes = await sendJson(app, 'POST', `/api/courses/${created.data.course.id}/sources/scan-directory`, {
      dirPath: path.join(scanRoot, 'nonexistent'),
    })
    expect(badScanRes.status).toBe(400)

    expect(await sendJson(app, 'GET', `/api/courses/${created.data.course.id}/tree`)).toEqual({
      status: 200,
      data: { nodes: [], mediaSegments: [] },
    })
    expect(await sendJson(app, 'GET', `/api/courses/${created.data.course.id}/sources`)).toEqual({
      status: 200,
      data: { sources: [] },
    })
  })

  it('aggregates counts, latest note, and latest plan across multiple courses in GET /api/courses', async () => {
    const { app, runtime } = setupServerTest()
    const db = runtime.database

    seedCourse(db, { id: 'c-empty', name: '空课程', createdAt: '2026-10-01T01:00:00.000Z' })
    seedCourse(db, { id: 'c-full', name: '材料力学', createdAt: '2026-10-01T03:00:00.000Z' })
    seedCourse(db, { id: 'c-mid', name: '理论力学', createdAt: '2026-10-01T02:00:00.000Z' })

    seedSource(db, { id: 's-full-1', courseId: 'c-full', status: 'pending', contentHash: 'f1' })
    seedSource(db, { id: 's-full-2', courseId: 'c-full', status: 'processing', contentHash: 'f2' })
    seedSource(db, { id: 's-full-3', courseId: 'c-full', status: 'ready', contentHash: 'f3' })
    seedSource(db, { id: 's-full-4', courseId: 'c-full', status: 'failed', contentHash: 'f4' })
    seedSource(db, { id: 's-mid-1', courseId: 'c-mid', status: 'ready', contentHash: 'm1' })

    seedCourseNode(db, { id: 'n-full-1', courseId: 'c-full', title: '第1章' })
    seedCourseNode(db, { id: 'n-full-2', courseId: 'c-full', title: '第2章', orderIndex: 2 })
    seedCourseNode(db, { id: 'n-mid-1', courseId: 'c-mid', title: '静力学' })

    seedProblem(db, { id: 'p-full-1', courseId: 'c-full', problemCode: '1-1' })
    seedProblem(db, { id: 'p-full-2', courseId: 'c-full', problemCode: '1-2' })
    seedProblem(db, { id: 'p-mid-1', courseId: 'c-mid', problemCode: '2-1' })

    seedWeakness(db, { id: 'w-full-active-null', courseId: 'c-full', title: '未解决1', resolvedAt: null })
    seedWeakness(db, { id: 'w-full-active-empty', courseId: 'c-full', title: '未解决2', resolvedAt: '' })
    seedWeakness(db, {
      id: 'w-full-resolved',
      courseId: 'c-full',
      title: '已解决',
      resolvedAt: '2026-10-02T00:00:00.000Z',
    })
    seedWeakness(db, { id: 'w-mid-active', courseId: 'c-mid', title: '力矩符号', resolvedAt: null })

    db.db
      .insert(studyNotes)
      .values([
        {
          id: 'note-old',
          courseId: 'c-full',
          nodeId: null,
          scopeNodeIdsJson: '[]',
          mode: 'preview',
          title: '旧讲义',
          subtitle: '',
          modulesJson: '[]',
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T01:00:00.000Z',
        },
        {
          id: 'note-new',
          courseId: 'c-full',
          nodeId: null,
          scopeNodeIdsJson: '[]',
          mode: 'review',
          title: '最新讲义',
          subtitle: '',
          modulesJson: '[]',
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-05T00:00:00.000Z',
        },
      ])
      .run()

    db.db
      .insert(studyPlans)
      .values([
        {
          id: 'plan-old',
          courseId: 'c-full',
          mode: 'preview',
          title: '旧规划',
          stepsJson: JSON.stringify([{ completed: true }]),
          createdAt: '2026-10-01T00:00:00.000Z',
        },
        {
          id: 'plan-new',
          courseId: 'c-full',
          mode: 'review',
          title: '最新规划',
          stepsJson: JSON.stringify([{ completed: true }, { completed: false }, { completed: true }]),
          createdAt: '2026-10-04T00:00:00.000Z',
        },
      ])
      .run()

    const res = await sendJson<{
      courses: Array<{
        id: string
        sourceCount: number
        processingSourceCount: number
        nodeCount: number
        noteCount: number
        problemCount: number
        activeWeaknessCount: number
        latestNote: { id: string; title: string; mode: string } | null
        latestPlan: { id: string; title: string; mode: string; completedSteps: number; totalSteps: number } | null
      }>
    }>(app, 'GET', '/api/courses')

    expect(res.status).toBe(200)
    expect(res.data.courses.map(c => c.id)).toEqual(['c-full', 'c-mid', 'c-empty'])
    expect(res.data.courses[0]).toMatchObject({
      id: 'c-full',
      sourceCount: 4,
      processingSourceCount: 2,
      nodeCount: 2,
      noteCount: 2,
      problemCount: 2,
      activeWeaknessCount: 2,
      latestNote: { id: 'note-new', title: '最新讲义', mode: 'review' },
      latestPlan: { id: 'plan-new', title: '最新规划', mode: 'review', completedSteps: 2, totalSteps: 3 },
    })
    expect(res.data.courses[1]).toMatchObject({
      id: 'c-mid',
      sourceCount: 1,
      processingSourceCount: 0,
      nodeCount: 1,
      noteCount: 0,
      problemCount: 1,
      activeWeaknessCount: 1,
      latestNote: null,
      latestPlan: null,
    })
    expect(res.data.courses[2]).toMatchObject({
      id: 'c-empty',
      sourceCount: 0,
      processingSourceCount: 0,
      nodeCount: 0,
      noteCount: 0,
      problemCount: 0,
      activeWeaknessCount: 0,
      latestNote: null,
      latestPlan: null,
    })
  })

  it('toggles study plan steps and weakness resolution status persistently', async () => {
    const { app, runtime } = setupServerTest()

    seedCourse(runtime.database, { id: 'course-1', name: '材料力学' })
    runtime.database.db
      .insert(studyPlans)
      .values({
        id: 'plan-1',
        courseId: 'course-1',
        mode: 'review',
        title: '第8章复习清单',
        stepsJson: JSON.stringify([
          {
            stepOrder: 1,
            title: '切应力符号规定',
            nodeId: null,
            objective: '区分微元顺/逆时针转向',
            keyFormulas: ['\\tau_{\\alpha}'],
            mustReadPages: [],
            mediaClips: [],
            recommendedProblemIds: [],
            selfCheckPrompt: '顺时针转动为正',
            completed: false,
          },
        ]),
        createdAt: defaultTimestamp,
      })
      .run()

    seedWeakness(runtime.database, {
      id: 'weak-1',
      courseId: 'course-1',
      title: '主平面方位角正负号混淆',
      errorPattern: '将顺时针转角当作正值代入 tan 2α_0',
      severity: 3,
      attemptCount: 2,
    })

    const toggleRes = await sendJson<{ plan: { steps: Array<{ completed: boolean }> } }>(
      app,
      'PATCH',
      '/api/plans/plan-1/steps/1',
      { completed: true },
    )
    expect(toggleRes.status).toBe(200)
    expect(toggleRes.data.plan.steps[0]?.completed).toBe(true)

    const missingPlanRes = await sendJson(app, 'PATCH', '/api/plans/missing-plan/steps/1', { completed: true })
    expect(missingPlanRes.status).toBe(404)

    const resolveRes = await sendJson<{ weakness: { resolvedAt: string | null } }>(
      app,
      'PATCH',
      '/api/weaknesses/weak-1/resolve',
      { resolved: true },
    )
    expect(resolveRes.status).toBe(200)
    expect(resolveRes.data.weakness.resolvedAt).not.toBeNull()

    const reopenRes = await sendJson<{ weakness: { resolvedAt: string | null } }>(
      app,
      'PATCH',
      '/api/weaknesses/weak-1/resolve',
      { resolved: false },
    )
    expect(reopenRes.status).toBe(200)
    expect(reopenRes.data.weakness.resolvedAt).toBeNull()

    const missingWeaknessRes = await sendJson(app, 'PATCH', '/api/weaknesses/missing/resolve', { resolved: true })
    expect(missingWeaknessRes.status).toBe(404)
  })

  it('updates course metadata via PATCH and filters problems by chapter subtree in natural order', async () => {
    const { app, runtime } = setupServerTest()
    const db = runtime.database

    seedCourse(db, { id: 'c1', name: '旧课程名', description: '旧简介' })

    const patchRes = await sendJson<{ course: { name: string; description: string } }>(
      app,
      'PATCH',
      '/api/courses/c1',
      { description: '第1–11章完整课件与作业' },
    )
    expect(patchRes.status).toBe(200)
    expect(patchRes.data.course).toMatchObject({ name: '旧课程名', description: '第1–11章完整课件与作业' })

    expect((await sendJson(app, 'PATCH', '/api/courses/missing', { name: 'x' })).status).toBe(404)

    seedSource(db, {
      id: 'src-hw',
      courseId: 'c1',
      kind: 'homework',
      title: '第8次作业习题',
      originalFilename: 'hw8.pdf',
      pageCount: 2,
    })
    seedCourseNode(db, { id: 'ch8', courseId: 'c1', title: '八、应力状态', pageEnd: 20 })
    seedCourseNode(db, {
      id: 'ch8-sec2',
      courseId: 'c1',
      parentId: 'ch8',
      orderIndex: 2,
      level: 2,
      kind: 'section',
      title: '2、主应力',
      pageStart: 5,
      pageEnd: 12,
    })
    seedProblem(db, {
      id: 'p12',
      courseId: 'c1',
      sourceId: 'src-hw',
      nodeIdsJson: JSON.stringify(['ch8-sec2']),
      problemCode: '8-12(c)',
      pageNumber: 2,
    })
    seedProblem(db, {
      id: 'p7',
      courseId: 'c1',
      sourceId: 'src-hw',
      nodeIdsJson: JSON.stringify(['ch8-sec2']),
      problemCode: '8-7',
      pageNumber: 1,
    })

    const probsRes = await sendJson<{ problems: Array<{ problemCode: string }> }>(
      app,
      'GET',
      '/api/courses/c1/problems?nodeId=ch8',
    )
    expect(probsRes.status).toBe(200)
    expect(probsRes.data.problems.map(p => p.problemCode)).toEqual(['8-7', '8-12(c)'])
  })

  it('aggregates tree subtree metrics and problem filters with latest attempt', async () => {
    const { app, runtime } = setupServerTest()
    const db = runtime.database

    seedCourse(db, { id: 'c-tree', name: '结构力学' })
    seedSource(db, { id: 'src-slides', courseId: 'c-tree', kind: 'slides', title: '第1章课件' })
    seedSource(db, {
      id: 'src-audio',
      courseId: 'c-tree',
      kind: 'audio',
      title: '课堂录音',
      mimeType: 'audio/mpeg',
    })

    seedCourseNode(db, { id: 'ch1', courseId: 'c-tree', sourceId: 'src-slides', title: '第一章' })
    seedCourseNode(db, {
      id: 'sec1',
      courseId: 'c-tree',
      sourceId: 'src-slides',
      parentId: 'ch1',
      level: 2,
      kind: 'section',
      title: '1.1 静定结构',
    })
    seedCourseNode(db, {
      id: 'sec2',
      courseId: 'c-tree',
      sourceId: 'src-slides',
      parentId: 'ch1',
      orderIndex: 2,
      level: 2,
      kind: 'section',
      title: '1.2 几何组成',
    })

    db.db
      .insert(evidenceUnits)
      .values([
        {
          id: 'ev-page',
          courseId: 'c-tree',
          sourceId: 'src-slides',
          nodeId: 'sec1',
          kind: 'slide_page',
          title: '第1页',
          pageNumber: 1,
          markdownText: 'slide content',
        },
        {
          id: 'ev-media',
          courseId: 'c-tree',
          sourceId: 'src-audio',
          nodeId: 'sec2',
          kind: 'media_segment',
          title: '体系分析讲解',
          timeStartSec: 12,
          timeEndSec: 54,
          markdownText: '重点讲解瞬变体系',
        },
      ])
      .run()

    db.db
      .insert(nodeAnchors)
      .values([
        {
          id: 'anc-ev',
          courseId: 'c-tree',
          nodeId: 'sec1',
          sourceId: 'src-slides',
          unitType: 'evidence',
          unitId: 'ev-page',
          relation: 'explains',
        },
        {
          id: 'anc-prob',
          courseId: 'c-tree',
          nodeId: 'sec2',
          sourceId: 'src-slides',
          unitType: 'problem',
          unitId: 'p-shared',
          relation: 'tests',
        },
      ])
      .run()

    seedWeakness(db, { id: 'w-sec1', courseId: 'c-tree', nodeId: 'sec1', title: '零杆判断', resolvedAt: null })
    seedWeakness(db, {
      id: 'w-resolved',
      courseId: 'c-tree',
      nodeId: 'sec2',
      title: '已掌握',
      resolvedAt: '2026-10-02T00:00:00.000Z',
    })

    seedProblem(db, {
      id: 'p-shared',
      courseId: 'c-tree',
      sourceId: 'src-slides',
      nodeIdsJson: JSON.stringify(['sec1', 'sec2']),
      origin: 'corpus',
      problemCode: '1-1',
    })
    seedProblem(db, {
      id: 'p-drill',
      courseId: 'c-tree',
      sourceId: null,
      nodeIdsJson: JSON.stringify(['sec2']),
      origin: 'ai_generated',
      problemCode: '1-2',
      targetWeaknessId: 'w-sec1',
    })

    db.db
      .insert(practiceAttempts)
      .values([
        {
          id: 'att-old',
          courseId: 'c-tree',
          problemId: 'p-shared',
          verdict: 'wrong',
          feedbackMarkdown: 'old',
          createdAt: '2026-10-01T00:00:00.000Z',
        },
        {
          id: 'att-new',
          courseId: 'c-tree',
          problemId: 'p-shared',
          verdict: 'correct',
          feedbackMarkdown: 'new',
          createdAt: '2026-10-03T00:00:00.000Z',
        },
      ])
      .run()

    const treeRes = await sendJson<{
      nodes: Array<{ id: string; activeWeaknessCount: number; problemCount: number; anchoredEvidenceCount: number }>
      mediaSegments: Array<{ id: string; sourceTitle: string; timeStartSec: number; timeEndSec: number }>
    }>(app, 'GET', '/api/courses/c-tree/tree')
    expect(treeRes.status).toBe(200)
    const ch1Node = treeRes.data.nodes.find(n => n.id === 'ch1')
    expect(ch1Node).toMatchObject({
      id: 'ch1',
      activeWeaknessCount: 1,
      problemCount: 2,
      anchoredEvidenceCount: 1,
    })
    expect(treeRes.data.mediaSegments).toEqual([
      {
        id: 'ev-media',
        sourceId: 'src-audio',
        sourceTitle: '课堂录音',
        nodeId: 'sec2',
        title: '体系分析讲解',
        timeStartSec: 12,
        timeEndSec: 54,
        summary: '重点讲解瞬变体系',
      },
    ])

    const filteredProbs = await sendJson<{
      problems: Array<{ id: string; sourceTitle: string; latestAttempt: { id: string; verdict: string } | null }>
    }>(app, 'GET', '/api/courses/c-tree/problems?origin=ai_generated&weaknessId=w-sec1')
    expect(filteredProbs.status).toBe(200)
    expect(filteredProbs.data.problems.map(p => p.id)).toEqual(['p-drill'])
    expect(filteredProbs.data.problems[0]?.sourceTitle).toBe('AI 针对性突破题')

    const allProbs = await sendJson<{
      problems: Array<{ id: string; latestAttempt: { id: string; verdict: string } | null }>
    }>(app, 'GET', '/api/courses/c-tree/problems')
    expect(allProbs.data.problems.find(p => p.id === 'p-shared')?.latestAttempt).toMatchObject({
      id: 'att-new',
      verdict: 'correct',
    })
  })

  it('streams page images, problem crops, and media ranges safely', async () => {
    const { app, runtime } = setupServerTest()
    const db = runtime.database

    seedCourse(db, { id: 'c-assets', name: '数值分析' })
    seedSource(db, {
      id: 'src-doc',
      courseId: 'c-assets',
      kind: 'slides',
      assetRelPath: 'assets/c-assets/src-doc.mp4',
      mimeType: 'video/mp4',
    })

    const page1Bytes = Buffer.from('png-page-1')
    const page2Bytes = Buffer.from('jpeg-page-2')
    const cropBytes = Buffer.from('crop-png-data')
    const mediaBytes = Buffer.from('0123456789abcdef')

    writeDataFile(db.dataDir, 'renders/src-doc/page-01.png', page1Bytes)
    writeDataFile(db.dataDir, 'renders/src-doc/page-2.png', page2Bytes)
    writeDataFile(db.dataDir, 'crops/src-doc/q1.png', cropBytes)
    writeDataFile(db.dataDir, 'assets/c-assets/src-doc.mp4', mediaBytes)

    db.db
      .insert(evidenceUnits)
      .values([
        {
          id: 'ev-p1',
          courseId: 'c-assets',
          sourceId: 'src-doc',
          kind: 'slide_page',
          title: 'Page 1',
          pageNumber: 1,
          imageRelPath: 'renders/src-doc/page-01.png',
        },
        {
          id: 'ev-traversal',
          courseId: 'c-assets',
          sourceId: 'src-doc',
          kind: 'slide_page',
          title: 'Traversal',
          pageNumber: 9,
          imageRelPath: '../../outside.png',
        },
      ])
      .run()

    seedProblem(db, {
      id: 'prob-crop',
      courseId: 'c-assets',
      sourceId: 'src-doc',
      problemCode: '1-1',
      cropImageRelPath: 'crops/src-doc/q1.png',
    })

    const page1Res = await app.request('/api/sources/src-doc/page/1')
    expect(page1Res.status).toBe(200)
    expect(page1Res.headers.get('Content-Type')).toBe('image/png')
    expect(page1Res.headers.get('Content-Length')).toBe(String(page1Bytes.length))
    expect(Buffer.from(await page1Res.arrayBuffer())).toEqual(page1Bytes)

    const page2Res = await app.request('/api/sources/src-doc/page/2')
    expect(page2Res.status).toBe(200)
    expect(Buffer.from(await page2Res.arrayBuffer())).toEqual(page2Bytes)

    expect((await app.request('/api/sources/src-doc/page/0')).status).toBe(400)
    expect((await app.request('/api/sources/src-doc/page/9')).status).toBe(404)

    const cropRes = await app.request('/api/problems/prob-crop/crop')
    expect(cropRes.status).toBe(200)
    expect(cropRes.headers.get('Content-Length')).toBe(String(cropBytes.length))
    expect(Buffer.from(await cropRes.arrayBuffer())).toEqual(cropBytes)
    expect((await app.request('/api/problems/missing/crop')).status).toBe(404)

    const fullMediaRes = await app.request('/api/sources/src-doc/media')
    expect(fullMediaRes.status).toBe(200)
    expect(fullMediaRes.headers.get('Content-Length')).toBe(String(mediaBytes.length))
    expect(Buffer.from(await fullMediaRes.arrayBuffer())).toEqual(mediaBytes)

    const rangeRes = await app.request('/api/sources/src-doc/media', { headers: { Range: 'bytes=2-5' } })
    expect(rangeRes.status).toBe(206)
    expect(rangeRes.headers.get('Content-Range')).toBe(`bytes 2-5/${mediaBytes.length}`)
    expect(rangeRes.headers.get('Content-Length')).toBe('4')
    expect(await rangeRes.text()).toBe('2345')

    const oobRangeRes = await app.request('/api/sources/src-doc/media', { headers: { Range: 'bytes=99-120' } })
    expect(oobRangeRes.status).toBe(416)
  })

  it('serves Cornell notes, Typst exports, and enriched course dashboard summaries', async () => {
    const { app, runtime } = setupServerTest()

    seedCourse(runtime.database, { id: 'pchem', name: '物理化学' })
    runtime.database.db
      .insert(studyNotes)
      .values({
        id: 'note-1',
        courseId: 'pchem',
        nodeId: null,
        scopeNodeIdsJson: '[]',
        mode: 'review',
        title: '化学平衡复习讲义',
        subtitle: '第 3 讲',
        modulesJson: JSON.stringify([
          {
            id: 'm-01',
            number: '01',
            title: '反应等温式',
            subtitle: '第 3 讲',
            kind: 'concept',
            nodeId: null,
            rows: [
              {
                cueTitle: '判据',
                cueQuestion: '怎样比较反应商？',
                noteMarkdown: '[[dline:$Q < K^\\ominus$]] 正向自发。',
              },
            ],
          },
        ]),
        createdAt: defaultTimestamp,
        updatedAt: defaultTimestamp,
      })
      .run()

    const coursesRes = await sendJson<{
      courses: Array<{ id: string; noteCount: number; latestNote: { id: string; title: string } | null }>
    }>(app, 'GET', '/api/courses')
    expect(coursesRes.status).toBe(200)
    expect(coursesRes.data.courses[0]).toMatchObject({
      id: 'pchem',
      noteCount: 1,
      latestNote: { id: 'note-1', title: '化学平衡复习讲义' },
    })

    const listNotesRes = await sendJson<{ notes: Array<{ id: string; moduleCount: number }> }>(
      app,
      'GET',
      '/api/courses/pchem/notes',
    )
    expect(listNotesRes.status).toBe(200)
    expect(listNotesRes.data.notes).toHaveLength(1)
    expect(listNotesRes.data.notes[0]?.moduleCount).toBe(1)

    expect((await app.request('/api/notes/note-1')).status).toBe(200)

    const typstJsonRes = await sendJson<{ cornellTyp: string; noteTyp: string }>(app, 'GET', '/api/notes/note-1/typst')
    expect(typstJsonRes.status).toBe(200)
    expect(typstJsonRes.data.cornellTyp).toContain('#let wave(body)')
    expect(typstJsonRes.data.noteTyp).toContain('#module("01", "反应等温式"')

    const typstRawRes = await app.request('/api/notes/note-1/typst?part=cornell')
    expect(typstRawRes.status).toBe(200)
    expect(await typstRawRes.text()).toContain('#let body-font = "霞鶩文楷"')

    const pdfRes = await app.request('/api/notes/note-1/pdf')
    expect(pdfRes.status).toBe(200)
    expect(pdfRes.headers.get('Content-Type')).toBe('application/pdf')
    expect(pdfRes.headers.get('Content-Disposition')).toContain('filename*=UTF-8')
    const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer())
    expect(new TextDecoder().decode(pdfBytes.subarray(0, 5))).toBe('%PDF-')

    expect((await app.request('/api/notes/missing-note/pdf')).status).toBe(404)

    expect((await sendJson(app, 'DELETE', '/api/notes/note-1')).status).toBe(200)
    expect((await app.request('/api/notes/note-1')).status).toBe(404)
  })

  it('isolates search across courses and purges FTS, vectors, and disk assets when deleting a course', async () => {
    const { app, runtime } = setupServerTest()
    const db = runtime.database

    seedCourse(db, { id: 'c-mech', name: '材料力学' })
    seedCourse(db, { id: 'c-cet6', name: '大学英语六级' })

    seedSource(db, {
      id: 'src-mech',
      courseId: 'c-mech',
      kind: 'slides',
      title: '弯曲应力',
      originalFilename: 'bend.pdf',
      contentHash: 'h1',
      assetRelPath: 'assets/c-mech/src-mech.pdf',
    })
    seedSource(db, {
      id: 'src-cet6',
      courseId: 'c-cet6',
      kind: 'notes',
      title: '六级翻译模板',
      originalFilename: 'cet6.docx',
      contentHash: 'h2',
      assetRelPath: 'assets/c-cet6/src-cet6.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })

    seedProblem(db, {
      id: 'prob-mech',
      courseId: 'c-mech',
      sourceId: 'src-mech',
      problemCode: '6-1',
      stemMarkdown: '弯曲正应力强度校核',
    })
    seedProblem(db, {
      id: 'prob-cet6',
      courseId: 'c-cet6',
      sourceId: 'src-cet6',
      problemCode: 'T-1',
      stemMarkdown: '传统文化翻译模板',
    })

    vi.spyOn(runtime.gateway, 'embedTexts').mockImplementation(async texts => ({
      modelUsed: 'stub',
      vectors: texts.map(t => (t.includes('正应力') || t.includes('弯曲') ? [1, 0, 0, 0] : [0, 1, 0, 0])),
    }))

    await indexCourseRecords(db, runtime.gateway, [
      {
        courseId: 'c-mech',
        unitId: 'prob-mech',
        unitType: 'problem',
        codeHints: ['6-1'],
        textContent: '弯曲正应力强度校核',
      },
      {
        courseId: 'c-cet6',
        unitId: 'prob-cet6',
        unitType: 'problem',
        codeHints: ['T-1'],
        textContent: '传统文化翻译模板',
      },
    ])

    for (const dirRel of ['attempts/c-cet6', 'renders/src-cet6', 'crops/src-cet6']) {
      mkdirSync(path.join(db.dataDir, dirRel), { recursive: true })
    }
    writeDataFile(db.dataDir, 'assets/c-mech/src-mech.pdf', 'mech')
    writeDataFile(db.dataDir, 'assets/c-cet6/src-cet6.docx', 'cet6')

    expect(db.searchFts('c-mech', '"模板"', 10)).toEqual([])
    const mechHits = await hybridSearch(db, runtime.gateway, { courseId: 'c-mech', query: '模板' })
    expect(mechHits.every(h => h.courseId === 'c-mech')).toBe(true)
    expect(mechHits.some(h => h.unitId === 'prob-cet6')).toBe(false)

    expect((await sendJson(app, 'DELETE', '/api/courses/c-cet6')).status).toBe(200)
    expect((await sendJson(app, 'DELETE', '/api/courses/c-cet6')).status).toBe(404)

    expect(db.sqlite.prepare('SELECT COUNT(*) AS c FROM fts_index WHERE course_id = ?').get('c-cet6')).toEqual({ c: 0 })
    expect(db.sqlite.prepare('SELECT COUNT(*) AS c FROM embedding_meta WHERE course_id = ?').get('c-cet6')).toEqual({
      c: 0,
    })
    expect(existsSync(path.join(db.dataDir, 'assets/c-cet6'))).toBe(false)
    expect(existsSync(path.join(db.dataDir, 'attempts/c-cet6'))).toBe(false)
    expect(existsSync(path.join(db.dataDir, 'renders/src-cet6'))).toBe(false)
    expect(existsSync(path.join(db.dataDir, 'crops/src-cet6'))).toBe(false)

    expect(existsSync(path.join(db.dataDir, 'assets/c-mech/src-mech.pdf'))).toBe(true)
    const remainingHits = await hybridSearch(db, runtime.gateway, {
      courseId: 'c-mech',
      query: '正应力',
    })
    expect(remainingHits.map(h => h.unitId)).toEqual(['prob-mech'])
  })

  it('orders ingestion queue batches by phase and skips missing source IDs', async () => {
    const { runtime } = setupServerTest()
    const db = runtime.database

    seedCourse(db, { id: 'c-queue', name: '高等数学' })
    writeDataFile(db.dataDir, 'assets/c-queue/notes.md', '# 第一章\n极限与连续基础定义。')
    seedSource(db, {
      id: 'src-hw',
      courseId: 'c-queue',
      kind: 'homework',
      title: '作业一',
      assetRelPath: 'assets/c-queue/missing.pdf',
      status: 'pending',
    })
    seedSource(db, {
      id: 'src-slides',
      courseId: 'c-queue',
      kind: 'slides',
      title: '课件一',
      originalFilename: 'notes.md',
      assetRelPath: 'assets/c-queue/notes.md',
      mimeType: 'text/markdown',
      status: 'pending',
    })

    vi.spyOn(runtime.gateway, 'embedTexts').mockImplementation(async texts => ({
      modelUsed: 'stub',
      vectors: texts.map(() => [1, 0, 0, 0]),
    }))

    const events: JobStatusEvent[] = []
    await new Promise<void>(resolve => {
      const unsubscribe = runtime.jobQueue.subscribe('c-queue', event => {
        events.push(event)
        if (event.sourceId === '' && event.status === 'ready') {
          unsubscribe()
          resolve()
        }
      })
      runtime.jobQueue.enqueue(['missing-id', 'src-hw', 'src-slides'])
    })

    const slidesReadyIdx = events.findIndex(e => e.sourceId === 'src-slides' && e.status === 'ready')
    const hwFailedIdx = events.findIndex(e => e.sourceId === 'src-hw' && e.status === 'failed')
    const courseReadyIdx = events.findIndex(e => e.sourceId === '' && e.status === 'ready')
    expect(slidesReadyIdx).toBeGreaterThanOrEqual(0)
    expect(hwFailedIdx).toBeGreaterThan(slidesReadyIdx)
    expect(courseReadyIdx).toBeGreaterThan(hwFailedIdx)
  })

  it('persists chatModel independently and honors per-request chat model overrides', async () => {
    const { app, runtime } = setupServerTest()

    const putRes = await sendJson(app, 'PUT', '/api/settings', {
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: 'test-key',
      ingestModel: 'm-ingest',
      reasoningModel: 'm-reasoning',
      chatModel: 'm-chat',
      embeddingModel: 'm-embed',
    })
    expect(putRes.status).toBe(200)

    const getRes = await sendJson<{ settings: { reasoningModel: string; chatModel: string } }>(
      app,
      'GET',
      '/api/settings',
    )
    expect(getRes.status).toBe(200)
    expect(getRes.data.settings.reasoningModel).toBe('m-reasoning')
    expect(getRes.data.settings.chatModel).toBe('m-chat')

    seedCourse(runtime.database, { id: 'c-chat', name: '数值分析' })

    const completionSpy = vi
      .spyOn(runtime.gateway, 'streamChatCompletionWithTools')
      .mockImplementation(async params => ({
        modelUsed: params.model ?? 'm-chat',
        message: { role: 'assistant', content: '回答内容' },
        content: '回答内容',
        toolCalls: [],
      }))

    const defaultChatRes = await app.request('/api/courses/c-chat/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '什么是数值稳定性？' }),
    })
    expect(defaultChatRes.status).toBe(200)
    expect(await defaultChatRes.text()).toContain('event: done')
    expect(completionSpy).toHaveBeenCalledTimes(1)
    expect(completionSpy.mock.calls[0]?.[0]?.role).toBe('chat')
    expect(completionSpy.mock.calls[0]?.[0]?.model).toBeUndefined()

    const overrideChatRes = await app.request('/api/courses/c-chat/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '请换模型回答', model: 'm-override' }),
    })
    expect(overrideChatRes.status).toBe(200)
    expect(await overrideChatRes.text()).toContain('event: done')
    expect(completionSpy).toHaveBeenCalledTimes(2)
    expect(completionSpy.mock.calls[1]?.[0]?.role).toBe('chat')
    expect(completionSpy.mock.calls[1]?.[0]?.model).toBe('m-override')
  })

  it('serves updated index.html after dist rebuilds and returns 404 for missing assets', async () => {
    const { app, webDistDir } = setupServerTest({ withWebDist: true })

    writeFileSync(path.join(webDistDir!, 'assets/app-v1.js'), 'console.log("v1")', 'utf8')
    writeFileSync(path.join(webDistDir!, 'index.html'), '<script src="/assets/app-v1.js"></script>', 'utf8')

    const firstRes = await app.request('/courses/c1/notes')
    expect(firstRes.status).toBe(200)
    expect(await firstRes.text()).toContain('app-v1.js')

    writeFileSync(path.join(webDistDir!, 'assets/app-v2.js'), 'console.log("v2")', 'utf8')
    writeFileSync(path.join(webDistDir!, 'index.html'), '<script src="/assets/app-v2.js"></script>', 'utf8')

    const secondRes = await app.request('/courses/c1/notes')
    expect(secondRes.status).toBe(200)
    expect(await secondRes.text()).toContain('app-v2.js')

    const assetRes = await app.request('/assets/app-v2.js')
    expect(assetRes.status).toBe(200)
    expect(await assetRes.text()).toContain('v2')

    const missingAssetRes = await app.request('/assets/missing.js')
    expect(missingAssetRes.status).toBe(404)
  })

  it('resolves default/env exaApiKey, saves and clears it via PUT /api/settings, and accepts legacy payloads', async () => {
    const baseGatewayPayload = {
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: 'test-key',
      ingestModel: 'm-ingest',
      reasoningModel: 'm-reasoning',
      chatModel: 'm-chat',
      embeddingModel: 'm-embed',
    }

    vi.stubEnv('EXA_API_KEY', undefined)
    vi.stubEnv('UNICOURSE_EXA_API_KEY', undefined)
    const { app, runtime } = setupServerTest()

    async function fetchGatewaySettings() {
      const res = await sendJson<{ settings: { exaApiKey: string } }>(app, 'GET', '/api/settings')
      expect(res.status).toBe(200)
      return res.data.settings
    }

    async function putGatewaySettings(payload: Record<string, unknown>) {
      const res = await sendJson<{ settings: { exaApiKey: string } }>(app, 'PUT', '/api/settings', payload)
      expect(res.status).toBe(200)
      return res.data.settings
    }

    expect((await fetchGatewaySettings()).exaApiKey).toBe('')

    vi.stubEnv('UNICOURSE_EXA_API_KEY', '  unicourse-exa-key  ')
    expect((await fetchGatewaySettings()).exaApiKey).toBe('unicourse-exa-key')

    vi.stubEnv('EXA_API_KEY', '  primary-exa-key  ')
    expect((await fetchGatewaySettings()).exaApiKey).toBe('primary-exa-key')

    runtime.database.db
      .insert(appSettings)
      .values({ key: 'gateway', value: JSON.stringify(baseGatewayPayload) })
      .run()
    expect((await fetchGatewaySettings()).exaApiKey).toBe('primary-exa-key')

    expect((await putGatewaySettings({ ...baseGatewayPayload, exaApiKey: '  saved-exa-key  ' })).exaApiKey).toBe(
      'saved-exa-key',
    )
    expect((await fetchGatewaySettings()).exaApiKey).toBe('saved-exa-key')

    expect((await putGatewaySettings({ ...baseGatewayPayload, exaApiKey: '   ' })).exaApiKey).toBe('')
    expect((await fetchGatewaySettings()).exaApiKey).toBe('')

    expect((await putGatewaySettings({ ...baseGatewayPayload, exaApiKey: 'temp-exa-key' })).exaApiKey).toBe(
      'temp-exa-key',
    )
    expect((await putGatewaySettings(baseGatewayPayload)).exaApiKey).toBe('')
    expect((await fetchGatewaySettings()).exaApiKey).toBe('')
  })

  it('blocks cross-origin, DNS-rebinding, and cross-site API requests without wildcard CORS', async () => {
    const { app } = setupServerTest()

    const forbiddenHosts = ['evil.com:3847', 'localhost.evil.com', '127.0.0.1:3847, evil.com', '127.0.0.1:bad']
    for (const host of forbiddenHosts) {
      const res = await app.request('http://127.0.0.1:3847/api/health', { headers: { Host: host } })
      expect(res.status).toBe(403)
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull()
    }

    const forbiddenOrigins = ['https://evil.com', 'http://evil.com:3847', 'null', 'http://user:pass@127.0.0.1:3847']
    for (const origin of forbiddenOrigins) {
      const postRes = await app.request('/api/courses', {
        method: 'POST',
        headers: { Host: '127.0.0.1:3847', Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Evil Course' }),
      })
      expect(postRes.status).toBe(403)
      expect(postRes.headers.get('Access-Control-Allow-Origin')).toBeNull()

      const getRes = await app.request('/api/settings', {
        headers: { Host: '127.0.0.1:3847', Origin: origin },
      })
      expect(getRes.status).toBe(403)
    }

    const crossSiteRes = await app.request('/api/courses', {
      method: 'POST',
      headers: {
        Host: '127.0.0.1:3847',
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Cross-site' }),
    })
    expect(crossSiteRes.status).toBe(403)

    const badRefererRes = await app.request('/api/courses', {
      method: 'POST',
      headers: {
        Host: '127.0.0.1:3847',
        Referer: 'https://evil.com/csrf.html',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Bad referer' }),
    })
    expect(badRefererRes.status).toBe(403)

    const optionsRes = await app.request('/api/courses', {
      method: 'OPTIONS',
      headers: { Host: 'localhost:5173', Origin: 'http://localhost:5173' },
    })
    expect(optionsRes.status).toBe(204)
    expect(optionsRes.headers.get('Access-Control-Allow-Origin')).toBeNull()

    const validLoopbackRes = await app.request('/api/courses', {
      method: 'POST',
      headers: {
        Host: 'localhost:5173',
        Origin: 'http://localhost:5173',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: '合法课程' }),
    })
    expect(validLoopbackRes.status).toBe(201)
    expect(validLoopbackRes.headers.get('X-Content-Type-Options')).toBe('nosniff')

    const ipv6Res = await app.request('http://[::1]:3847/api/health', {
      headers: { Host: '[::1]:3847', Origin: 'http://[::1]:3847' },
    })
    expect(ipv6Res.status).toBe(200)
  })

  it('rejects symlink escapes and prefix collisions across data assets and SPA static files', async () => {
    const { app, runtime, dirs, webDistDir } = setupServerTest({ withWebDist: true })
    const db = runtime.database

    const outsideDir = createTrackedTempDir(dirs, 'unicourse-outside-')
    const outsideSecretPath = path.join(outsideDir, 'secret.txt')
    writeFileSync(outsideSecretPath, 'TOP-SECRET-OUTSIDE', 'utf8')

    // Sibling directory sharing the dataDir path prefix (e.g. /tmp/unicourse-srv-xxx-evil)
    const prefixEvilDir = `${db.dataDir}-evil`
    dirs.push(prefixEvilDir)
    mkdirSync(prefixEvilDir, { recursive: true })
    const prefixEvilFile = path.join(prefixEvilDir, 'prefix.png')
    writeFileSync(prefixEvilFile, 'PREFIX-EVIL', 'utf8')

    seedCourse(db, { id: 'c-sym', name: '安全测试' })
    seedSource(db, {
      id: 'src-sym',
      courseId: 'c-sym',
      kind: 'video',
      assetRelPath: 'assets/c-sym/escape.mp4',
      mimeType: 'video/mp4',
    })
    seedSource(db, {
      id: 'src-doc-clip',
      courseId: 'c-sym',
      kind: 'slides',
      assetRelPath: 'assets/c-sym/doc.pdf',
      mimeType: 'application/pdf',
    })
    writeDataFile(db.dataDir, 'assets/c-sym/doc.pdf', Buffer.from('pdf'))

    mkdirSync(path.join(db.dataDir, 'renders', 'src-sym'), { recursive: true })
    mkdirSync(path.join(db.dataDir, 'crops', 'src-sym'), { recursive: true })
    mkdirSync(path.join(db.dataDir, 'assets', 'c-sym'), { recursive: true })

    symlinkSync(outsideSecretPath, path.join(db.dataDir, 'renders', 'src-sym', 'page-01.png'))
    symlinkSync(prefixEvilFile, path.join(db.dataDir, 'crops', 'src-sym', 'evil.png'))
    symlinkSync(outsideSecretPath, path.join(db.dataDir, 'assets', 'c-sym', 'escape.mp4'))

    db.db
      .insert(evidenceUnits)
      .values({
        id: 'ev-sym',
        courseId: 'c-sym',
        sourceId: 'src-sym',
        kind: 'slide_page',
        title: 'Symlink Page',
        pageNumber: 1,
        imageRelPath: 'renders/src-sym/page-01.png',
      })
      .run()

    seedProblem(db, {
      id: 'prob-sym',
      courseId: 'c-sym',
      sourceId: 'src-sym',
      problemCode: '1-1',
      cropImageRelPath: 'crops/src-sym/evil.png',
    })

    expect((await app.request('/api/sources/src-sym/page/1')).status).toBe(404)
    expect((await app.request('/api/problems/prob-sym/crop')).status).toBe(404)
    expect((await app.request('/api/sources/src-sym/media')).status).toBe(404)
    expect((await app.request('/api/sources/src-sym/clip?start=0&end=5')).status).toBe(404)
    expect((await app.request('/api/sources/src-doc-clip/clip?start=0&end=5')).status).toBe(400)
    expect((await app.request('/api/sources/..%2Foutside/page/1')).status).toBe(400)

    writeFileSync(path.join(webDistDir!, 'index.html'), '<html>ok</html>', 'utf8')
    symlinkSync(outsideSecretPath, path.join(webDistDir!, 'assets', 'leak.js'))

    expect((await app.request('/assets/leak.js')).status).toBe(404)
    expect((await app.request('/assets/..%2F..%2Foutside.js')).status).toBe(404)
    expect((await app.request('/assets/app%00.js')).status).toBe(404)
  })

  it('validates uploaded filenames, file types, and upload body size limits', async () => {
    const { app, runtime } = setupServerTest()
    seedCourse(runtime.database, { id: 'c-upload', name: '上传安全' })

    const invalidCases: Array<{ filename: string; content: string; kind?: string; expectedStatus: number }> = [
      { filename: '../evil.pdf', content: '%PDF-1.4\n%%EOF\n', expectedStatus: 400 },
      { filename: 'sub/evil.pdf', content: '%PDF-1.4\n%%EOF\n', expectedStatus: 400 },
      { filename: 'malware.exe', content: 'mz', expectedStatus: 400 },
      { filename: 'noext', content: 'data', expectedStatus: 400 },
      { filename: 'empty.pdf', content: '', expectedStatus: 400 },
      { filename: 'valid.pdf', content: '%PDF-1.4\n%%EOF\n', kind: 'invalid-kind', expectedStatus: 400 },
    ]

    for (const tc of invalidCases) {
      const form = new FormData()
      form.append('file', new File([tc.content], tc.filename, { type: 'application/pdf' }))
      if (tc.kind !== undefined) {
        form.append('kind', tc.kind)
      }
      const res = await app.request('/api/courses/c-upload/sources/upload', { method: 'POST', body: form })
      expect(res.status).toBe(tc.expectedStatus)
    }

    const oversizedRes = await app.request('/api/courses/c-upload/sources/upload', {
      method: 'POST',
      headers: { 'Content-Length': String(250 * 1024 * 1024) },
      body: 'tiny',
    })
    expect(oversizedRes.status).toBe(413)

    const validForm = new FormData()
    validForm.append('file', new File(['# Lecture 1\nNotes'], 'lecture1.md', { type: 'text/html' }))
    validForm.append('kind', 'notes')
    const validRes = await app.request('/api/courses/c-upload/sources/upload', { method: 'POST', body: validForm })
    expect(validRes.status).toBe(201)
    const uploadedRow = runtime.database.db.select().from(sources).get()
    expect(uploadedRow?.mimeType).toBe('text/markdown')
    expect(uploadedRow?.originalFilename).toBe('lecture1.md')
  })

  it('rejects non-HTTP(S), embedded-credential, and metadata baseUrl targets and disables settings caching', async () => {
    const { app } = setupServerTest()
    const basePayload = {
      apiKey: 'test-key',
      ingestModel: 'm-ingest',
      reasoningModel: 'm-reasoning',
      chatModel: 'm-chat',
      embeddingModel: 'm-embed',
    }

    const badUrls = [
      'file:///etc/passwd',
      'ftp://127.0.0.1:21/v1',
      'http://user:pass@127.0.0.1:3425/v1',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1',
      'http://0.0.0.0:3425/v1',
    ]
    for (const baseUrl of badUrls) {
      const res = await sendJson(app, 'PUT', '/api/settings', { ...basePayload, baseUrl })
      expect(res.status).toBe(400)
    }

    const okRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...basePayload, baseUrl: 'https://api.example.com/v1' }),
    })
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('Cache-Control')).toBe('no-store')

    const getRes = await app.request('/api/settings')
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('Cache-Control')).toBe('no-store')
  })

  it('handles suffix/open ranges, malformed Range 416, ETag/304, Cache-Control, HEAD, and stream abort cleanly', async () => {
    const { app, runtime, webDistDir } = setupServerTest({ withWebDist: true })
    const db = runtime.database

    seedCourse(db, { id: 'c-http', name: '缓存与流媒体' })
    seedSource(db, {
      id: 'src-media',
      courseId: 'c-http',
      kind: 'audio',
      assetRelPath: 'assets/c-http/audio.mp3',
      mimeType: 'audio/mpeg',
    })
    seedSource(db, {
      id: 'src-empty',
      courseId: 'c-http',
      kind: 'audio',
      assetRelPath: 'assets/c-http/empty.mp3',
      mimeType: 'audio/mpeg',
    })

    writeDataFile(db.dataDir, 'renders/src-media/page-01.png', Buffer.from('render-png'))
    writeDataFile(db.dataDir, 'crops/src-media/crop.png', Buffer.from('crop-png'))
    writeDataFile(db.dataDir, 'assets/c-http/audio.mp3', Buffer.from('0123456789abcdef'))
    writeDataFile(db.dataDir, 'assets/c-http/empty.mp3', Buffer.alloc(0))
    seedProblem(db, {
      id: 'prob-http',
      courseId: 'c-http',
      sourceId: 'src-media',
      problemCode: '1-1',
      cropImageRelPath: 'crops/src-media/crop.png',
    })

    // Valid suffix and open-ended ranges
    const suffixRes = await app.request('/api/sources/src-media/media', { headers: { Range: 'bytes=-4' } })
    expect(suffixRes.status).toBe(206)
    expect(suffixRes.headers.get('Content-Range')).toBe('bytes 12-15/16')
    expect(await suffixRes.text()).toBe('cdef')

    const openRes = await app.request('/api/sources/src-media/media', { headers: { Range: 'bytes=12-' } })
    expect(openRes.status).toBe(206)
    expect(await openRes.text()).toBe('cdef')

    // Malformed, negative, inverted, multi-range, overflow, and empty-file ranges -> 416
    const badRanges = [
      'bytes=10-5',
      'bytes=-5-10',
      'bytes=-0',
      'bytes=-',
      'bytes=abc-def',
      'bytes=0-1, 2-3',
      'bytes=99999999999999999999-',
      'items=0-4',
    ]
    for (const range of badRanges) {
      const res = await app.request('/api/sources/src-media/media', { headers: { Range: range } })
      expect(res.status).toBe(416)
      expect(res.headers.get('Content-Range')).toBe('bytes */16')
    }
    expect((await app.request('/api/sources/src-empty/media', { headers: { Range: 'bytes=0-0' } })).status).toBe(416)
    expect((await app.request('/api/sources/src-empty/media')).status).toBe(200)

    // ETag + 304 + Cache-Control for rendered page, crop, Vite asset, and index.html
    const pageRes = await app.request('/api/sources/src-media/page/1')
    expect(pageRes.status).toBe(200)
    const pageEtag = pageRes.headers.get('ETag')
    expect(pageEtag).toBeTruthy()
    expect(pageRes.headers.get('Cache-Control')).toContain('max-age=3600')
    expect(
      (await app.request('/api/sources/src-media/page/1', { headers: { 'If-None-Match': pageEtag! } })).status,
    ).toBe(304)

    const cropRes = await app.request('/api/problems/prob-http/crop')
    expect(cropRes.status).toBe(200)
    const cropEtag = cropRes.headers.get('ETag')
    expect(cropEtag).toBeTruthy()
    expect(
      (await app.request('/api/problems/prob-http/crop', { headers: { 'If-None-Match': cropEtag! } })).status,
    ).toBe(304)

    writeFileSync(path.join(webDistDir!, 'assets/main-abc123.js'), 'console.log(1)', 'utf8')
    writeFileSync(path.join(webDistDir!, 'index.html'), '<script src="/assets/main-abc123.js"></script>', 'utf8')

    const assetRes = await app.request('/assets/main-abc123.js')
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable')
    const assetEtag = assetRes.headers.get('ETag')
    expect(assetEtag).toBeTruthy()
    expect((await app.request('/assets/main-abc123.js', { headers: { 'If-None-Match': assetEtag! } })).status).toBe(304)

    const htmlRes = await app.request('/courses/c-http')
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('Cache-Control')).toBe('no-cache')
    const htmlEtag = htmlRes.headers.get('ETag')
    expect(htmlEtag).toBeTruthy()
    expect((await app.request('/courses/c-http', { headers: { 'If-None-Match': htmlEtag! } })).status).toBe(304)

    // HEAD request and mid-stream cancel / invalid clip parameters
    const headMedia = await app.request('/api/sources/src-media/media', { method: 'HEAD' })
    expect(headMedia.status).toBe(200)
    expect(headMedia.headers.get('Content-Length')).toBe('16')
    expect(await headMedia.text()).toBe('')

    const abortCtrl = new AbortController()
    const streamRes = await app.request('/api/sources/src-media/media', { signal: abortCtrl.signal })
    expect(streamRes.status).toBe(200)
    abortCtrl.abort()
    await streamRes.body?.cancel()

    expect((await app.request('/api/sources/src-media/clip?start=abc&end=10')).status).toBe(400)
    expect((await app.request('/api/sources/src-media/clip?start=20&end=10')).status).toBe(400)
  })

  it('propagates SSE client abort to chat generation and cleans up job stream listeners', async () => {
    const { app, runtime } = setupServerTest()
    const db = runtime.database
    seedCourse(db, { id: 'c-sse', name: 'SSE 取消' })
    seedCourse(db, { id: 'c-other', name: '其他课程' })
    db.db
      .insert(chatThreads)
      .values({
        id: 'thread-other',
        courseId: 'c-other',
        title: 't',
        createdAt: defaultTimestamp,
        updatedAt: defaultTimestamp,
      })
      .run()

    // Reject cross-course threadId
    const crossThreadRes = await app.request('/api/courses/c-sse/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: 'thread-other', question: 'hi' }),
    })
    expect(crossThreadRes.status).toBe(404)

    let observedSignal: AbortSignal | undefined
    const toolCall = { id: 'tc-1', type: 'function' as const, function: { name: 'browseCourseTree', arguments: '{}' } }
    vi.spyOn(runtime.gateway, 'streamChatCompletionWithTools').mockResolvedValue({
      modelUsed: 'm-chat',
      message: { role: 'assistant', content: null, tool_calls: [toolCall] },
      content: '',
      toolCalls: [toolCall],
    })

    let resolveStreamStarted: () => void = () => {}
    const streamStarted = new Promise<void>(resolve => {
      resolveStreamStarted = resolve
    })
    vi.spyOn(runtime.gateway, 'streamChatCompletion').mockImplementationOnce(async params => {
      observedSignal = params.signal
      resolveStreamStarted()
      await new Promise<void>(resolve => {
        if (params.signal?.aborted) {
          resolve()
          return
        }
        params.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      throw new Error('aborted')
    })

    const chatAbort = new AbortController()
    const chatRes = await app.request('/api/courses/c-sse/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '测试中止' }),
      signal: chatAbort.signal,
    })
    expect(chatRes.status).toBe(200)
    await streamStarted
    chatAbort.abort()
    await chatRes.body?.cancel()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(observedSignal?.aborted).toBe(true)

    const jobAbort = new AbortController()
    const jobsRes = await app.request('/api/courses/c-sse/jobs/stream', { signal: jobAbort.signal })
    expect(jobsRes.status).toBe(200)
    jobAbort.abort()
    await jobsRes.body?.cancel()
  })

  it('bounds completed-job retention in IngestionQueue and enforces route input guards', async () => {
    const { app, runtime } = setupServerTest()
    const db = runtime.database
    seedCourse(db, { id: 'c-cap', name: '队列上限' })

    vi.spyOn(runtime.gateway, 'embedTexts').mockImplementation(async texts => ({
      modelUsed: 'stub',
      vectors: texts.map(() => [1, 0, 0, 0]),
    }))

    const boundedQueue = new IngestionQueue(db, runtime.gateway, 2, 3)
    const ids: string[] = []
    for (let i = 1; i <= 5; i += 1) {
      const id = `src-cap-${i}`
      ids.push(id)
      writeDataFile(db.dataDir, `assets/c-cap/${id}.md`, `# 第${i}节\n内容 ${i}`)
      seedSource(db, {
        id,
        courseId: 'c-cap',
        kind: 'notes',
        title: `笔记${i}`,
        originalFilename: `${id}.md`,
        assetRelPath: `assets/c-cap/${id}.md`,
        mimeType: 'text/markdown',
        status: 'pending',
      })
    }

    await new Promise<void>(resolve => {
      const unsub = boundedQueue.subscribe('c-cap', event => {
        if (event.sourceId === '' && event.status === 'ready') {
          unsub()
          resolve()
        }
      })
      boundedQueue.enqueue(ids)
    })

    expect(boundedQueue.getCompletedJobCount()).toBe(3)

    // Route parameter & cross-course validation
    expect((await sendJson(app, 'PATCH', '/api/plans/plan-1/steps/0', { completed: true })).status).toBe(400)
    seedWeakness(db, { id: 'w-cap', courseId: 'c-cap', title: 'w1' })
    seedCourse(db, { id: 'c-other-2', name: '另一门' })
    expect(
      (await sendJson(app, 'POST', '/api/courses/c-other-2/drills/generate', { weaknessId: 'w-cap' })).status,
    ).toBe(404)
    expect((await sendJson(app, 'GET', '/api/courses/c-cap/weaknesses')).status).toBe(200)
  })

  it('enforces exact-origin CSRF, metadata IP/trailing-dot SSRF blocks, and active-markup attachment sandbox', async () => {
    const { app, runtime, dirs, webDistDir } = setupServerTest({ withWebDist: true })
    const db = runtime.database

    // Exact origin (scheme + host + port) and Sec-Fetch-Site: same-origin on state changes
    const crossPortOrigin = await app.request('/api/courses', {
      method: 'POST',
      headers: {
        Host: 'localhost:3847',
        Origin: 'http://localhost:5174',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Cross-port' }),
    })
    expect(crossPortOrigin.status).toBe(403)

    const schemeMismatch = await app.request('/api/courses', {
      method: 'POST',
      headers: {
        Host: 'localhost:3847',
        Origin: 'https://localhost:3847',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Scheme mismatch' }),
    })
    expect(schemeMismatch.status).toBe(403)

    const crossPortReferer = await app.request('/api/courses', {
      method: 'POST',
      headers: {
        Host: 'localhost:3847',
        Referer: 'http://localhost:5174/evil.html',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Cross-port referer' }),
    })
    expect(crossPortReferer.status).toBe(403)

    const sameSitePost = await app.request('/api/courses', {
      method: 'POST',
      headers: {
        Host: 'localhost:3847',
        'Sec-Fetch-Site': 'same-site',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Same-site post' }),
    })
    expect(sameSitePost.status).toBe(403)

    // Trailing-dot metadata, AWS IPv6 metadata, link-local, and hex IPv4-in-IPv6 SSRF blocks
    const basePayload = {
      apiKey: 'test-key',
      ingestModel: 'm-ingest',
      reasoningModel: 'm-reasoning',
      chatModel: 'm-chat',
      embeddingModel: 'm-embed',
    }
    for (const badUrl of [
      'http://metadata.google.internal./computeMetadata/v1',
      'http://metadata.goog./v1',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://[fe80::1]/v1',
    ]) {
      expect((await sendJson(app, 'PUT', '/api/settings', { ...basePayload, baseUrl: badUrl })).status).toBe(400)
    }

    // Active HTML/SVG static files receive attachment + sandbox CSP on 200 and 304 while SPA index stays inline
    writeFileSync(path.join(webDistDir!, 'index.html'), '<html><body>spa</body></html>', 'utf8')
    writeFileSync(
      path.join(webDistDir!, 'assets', 'vector.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      'utf8',
    )

    const svgRes = await app.request('/assets/vector.svg')
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers.get('Content-Disposition')).toBe('attachment')
    expect(svgRes.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox")

    const svg304Res = await app.request('/assets/vector.svg', {
      headers: { 'If-None-Match': svgRes.headers.get('ETag')! },
    })
    expect(svg304Res.status).toBe(304)
    expect(svg304Res.headers.get('Content-Disposition')).toBe('attachment')
    expect(svg304Res.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox")

    const spaRes = await app.request('/courses/c1')
    expect(spaRes.status).toBe(200)
    expect(spaRes.headers.get('Content-Disposition')).toBeNull()

    // Directory scan file-count limit check
    seedCourse(db, { id: 'c-dir-cap', name: '目录限制' })
    const bigScanDir = createTrackedTempDir(dirs, 'unicourse-bigscan-')
    for (let i = 1; i <= 51; i += 1) {
      writeDataFile(bigScanDir, `doc-${i}.md`, `# doc ${i}`)
    }
    const bigScanRes = await sendJson(app, 'POST', '/api/courses/c-dir-cap/sources/scan-directory', {
      dirPath: bigScanDir,
    })
    expect(bigScanRes.status).toBe(400)
  })

  it('fences source/course deletion against active jobs, validates note PDF mode ETag, sanitizes chat errors, and guards steps/attempt images', async () => {
    const { app, runtime } = setupServerTest()
    const db = runtime.database

    seedCourse(db, { id: 'c-fence', name: '并发删除测试' })
    writeDataFile(db.dataDir, 'assets/c-fence/src-fence.md', '# 第一章\n并发测试文本')
    seedSource(db, {
      id: 'src-fence',
      courseId: 'c-fence',
      kind: 'notes',
      title: '并发笔记',
      originalFilename: 'src-fence.md',
      assetRelPath: 'assets/c-fence/src-fence.md',
      mimeType: 'text/markdown',
      status: 'pending',
    })

    let resolveEmbed: () => void = () => {}
    let embedStartedResolve: () => void = () => {}
    let embedAbortedResolve: () => void = () => {}
    let observedEmbedSignal: AbortSignal | undefined
    const embedStarted = new Promise<void>(resolve => {
      embedStartedResolve = resolve
    })
    const embedAborted = new Promise<void>(resolve => {
      embedAbortedResolve = resolve
    })
    vi.spyOn(runtime.gateway, 'embedTexts').mockImplementation(async (texts, _inputType, signal) => {
      observedEmbedSignal = signal
      signal?.addEventListener('abort', () => embedAbortedResolve(), { once: true })
      embedStartedResolve()
      await new Promise<void>(resolve => {
        resolveEmbed = resolve
      })
      return { modelUsed: 'stub', vectors: texts.map(() => [1, 0, 0, 0]) }
    })

    const observedEvents: JobStatusEvent[] = []
    runtime.jobQueue.subscribe('c-fence', event => observedEvents.push(event))
    runtime.jobQueue.enqueue(['src-fence'])
    await embedStarted

    const deletePromise = app.request('/api/sources/src-fence', { method: 'DELETE' })
    await embedAborted
    resolveEmbed()
    const deleteRes = await deletePromise
    expect(deleteRes.status).toBe(200)
    expect(observedEmbedSignal?.aborted).toBe(true)
    expect(existsSync(path.join(db.dataDir, 'assets/c-fence/src-fence.md'))).toBe(false)
    expect(observedEvents.some(e => e.sourceId === 'src-fence' && e.status === 'ready')).toBe(false)

    // Pre-aborted media clip requests return 499 before invoking ffprobe/ffmpeg
    const clipAbortController = new AbortController()
    clipAbortController.abort()
    const abortedClipRes = await app.request('/api/sources/src-fence/clip?start=0&end=5', {
      signal: clipAbortController.signal,
    })
    expect(abortedClipRes.status).toBe(499)

    // Note PDF ETag must change when note.mode changes
    db.db
      .insert(studyNotes)
      .values({
        id: 'note-mode',
        courseId: 'c-fence',
        nodeId: null,
        scopeNodeIdsJson: '[]',
        mode: 'review',
        title: '模态讲义',
        subtitle: '',
        modulesJson: JSON.stringify([
          {
            id: 'm-01',
            number: '01',
            title: '小节',
            subtitle: '',
            kind: 'concept',
            nodeId: null,
            rows: [{ cueTitle: '要点', cueQuestion: '是什么？', noteMarkdown: '内容' }],
          },
        ]),
        createdAt: defaultTimestamp,
        updatedAt: defaultTimestamp,
      })
      .run()

    const pdfReview = await app.request('/api/notes/note-mode/pdf')
    expect(pdfReview.status).toBe(200)
    const reviewEtag = pdfReview.headers.get('ETag')!

    db.db.update(studyNotes).set({ mode: 'preview' }).where(eq(studyNotes.id, 'note-mode')).run()
    const pdfPreview = await app.request('/api/notes/note-mode/pdf', {
      headers: { 'If-None-Match': reviewEtag },
    })
    expect(pdfPreview.status).toBe(200)
    expect(pdfPreview.headers.get('ETag')).not.toBe(reviewEtag)

    // Chat SSE sanitizes internal error details
    vi.spyOn(runtime.gateway, 'streamChatCompletionWithTools').mockRejectedValueOnce(
      new Error('SQLITE_CANTOPEN: /private/secret/db.sqlite'),
    )
    const errChatRes = await app.request('/api/courses/c-fence/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '触发错误' }),
    })
    expect(errChatRes.status).toBe(200)
    const errSseBody = await errChatRes.text()
    expect(errSseBody).toContain('问答失败，请稍后重试')
    expect(errSseBody).not.toContain('/private/secret/db.sqlite')

    // Plan stepOrder strict validation + 404 for missing step
    db.db
      .insert(studyPlans)
      .values({
        id: 'plan-strict',
        courseId: 'c-fence',
        mode: 'review',
        title: '计划',
        stepsJson: JSON.stringify([
          {
            stepOrder: 1,
            title: '第一步',
            nodeId: null,
            objective: 'obj',
            keyFormulas: [],
            mustReadPages: [],
            mediaClips: [],
            recommendedProblemIds: [],
            selfCheckPrompt: '',
            completed: false,
          },
        ]),
        createdAt: defaultTimestamp,
      })
      .run()

    for (const badOrder of ['0x1', '1e2', '33', '0']) {
      expect(
        (await sendJson(app, 'PATCH', `/api/plans/plan-strict/steps/${badOrder}`, { completed: true })).status,
      ).toBe(400)
    }
    expect((await sendJson(app, 'PATCH', '/api/plans/plan-strict/steps/2', { completed: true })).status).toBe(404)
    expect((await sendJson(app, 'PATCH', '/api/plans/plan-strict/steps/1', { completed: true })).status).toBe(200)

    // Pre-aborted plan generation returns 499 cleanly without calling LLM
    const planAbortController = new AbortController()
    planAbortController.abort()
    const abortedPlanRes = await app.request('/api/courses/c-fence/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'review' }),
      signal: planAbortController.signal,
    })
    expect(abortedPlanRes.status).toBe(499)

    // Practice attempt rejects both spoofed non-PNG bytes and magic-header-valid corrupt PNGs via sharp as 400
    seedProblem(db, { id: 'prob-img', courseId: 'c-fence', problemCode: '1-1' })
    const fakePngDataUrl = `data:image/png;base64,${Buffer.from('not-a-real-png').toString('base64')}`
    const badAttemptRes = await sendJson(app, 'POST', '/api/courses/c-fence/problems/prob-img/attempt', {
      userAnswerText: 'ans',
      userAnswerImageDataUrl: fakePngDataUrl,
    })
    expect(badAttemptRes.status).toBe(400)

    const corruptPngBytes = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      Buffer.from('corrupt-png-body'),
    ])
    const corruptPngRes = await sendJson(app, 'POST', '/api/courses/c-fence/problems/prob-img/attempt', {
      userAnswerText: 'ans',
      userAnswerImageDataUrl: `data:image/png;base64,${corruptPngBytes.toString('base64')}`,
    })
    expect(corruptPngRes.status).toBe(400)
  })

  it('validates upload magic bytes, ZIP DOCX entries, and UTF-8 text while streaming multipart to staging', async () => {
    const buildTestZip = (entries: Array<{ name: string; content: Buffer }>): Buffer => {
      const localParts: Buffer[] = []
      const centralParts: Buffer[] = []
      let offset = 0
      for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8')
        const local = Buffer.alloc(30)
        local.writeUInt32LE(67_324_752, 0)
        local.writeUInt16LE(20, 4)
        local.writeUInt32LE(entry.content.length, 18)
        local.writeUInt32LE(entry.content.length, 22)
        local.writeUInt16LE(nameBuf.length, 26)
        localParts.push(local, nameBuf, entry.content)

        const central = Buffer.alloc(46)
        central.writeUInt32LE(33_639_248, 0)
        central.writeUInt16LE(20, 4)
        central.writeUInt16LE(20, 6)
        central.writeUInt32LE(entry.content.length, 20)
        central.writeUInt32LE(entry.content.length, 24)
        central.writeUInt16LE(nameBuf.length, 28)
        central.writeUInt32LE(offset, 42)
        centralParts.push(central, nameBuf)

        offset += 30 + nameBuf.length + entry.content.length
      }
      const centralBuf = Buffer.concat(centralParts)
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(101_010_256, 0)
      eocd.writeUInt16LE(entries.length, 10)
      eocd.writeUInt16LE(entries.length, 12)
      eocd.writeUInt32LE(centralBuf.length, 12)
      eocd.writeUInt32LE(offset, 16)
      return Buffer.concat([...localParts, centralBuf, eocd])
    }

    const buildFtyp = (major: string, compat = major): Buffer => {
      const buf = Buffer.alloc(24)
      buf.writeUInt32BE(24, 0)
      buf.write('ftyp', 4, 'ascii')
      buf.write(major, 8, 'ascii')
      buf.write(compat, 16, 'ascii')
      buf.write('isom', 20, 'ascii')
      return buf
    }

    const buildExtendedFtyp = (major: string, compat = major): Buffer => {
      const buf = Buffer.alloc(32)
      buf.writeUInt32BE(1, 0)
      buf.write('ftyp', 4, 'ascii')
      buf.writeBigUInt64BE(32n, 8)
      buf.write(major, 16, 'ascii')
      buf.write(compat, 24, 'ascii')
      buf.write('isom', 28, 'ascii')
      return buf
    }

    const buildEbml = (docType: string): Buffer => {
      const dt = Buffer.from(docType, 'ascii')
      const body = Buffer.concat([Buffer.from([66, 130, 128 | dt.length]), dt])
      return Buffer.concat([Buffer.from([26, 69, 223, 163, 128 | body.length]), body])
    }

    const listStaging = (dataDir: string): string[] => {
      const dir = path.join(dataDir, 'tmp-uploads')
      return existsSync(dir) ? readdirSync(dir) : []
    }

    const { app, runtime } = setupServerTest()
    const db = runtime.database
    seedCourse(db, { id: 'c-magic', name: '魔数与流式上传' })

    const plainZip = buildTestZip([{ name: 'sheet.xml', content: Buffer.from('<xml/>') }])
    const validDocx = buildTestZip([
      { name: '[Content_Types].xml', content: Buffer.from('<Types/>') },
      { name: 'word/document.xml', content: Buffer.from('<w:document/>') },
    ])
    const mp3Frame = Buffer.from([255, 251, 144, 0, 0])
    const aacAdts = Buffer.from([255, 241, 80, 128, 1])
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0])
    const jpgBytes = Buffer.from([255, 216, 255, 224, 0])
    const webpBytes = Buffer.concat([Buffer.from('RIFF\x10\x00\x00\x00WEBP', 'latin1'), Buffer.alloc(4)])
    const wavBytes = Buffer.concat([Buffer.from('RIFF\x10\x00\x00\x00WAVE', 'latin1'), Buffer.alloc(4)])

    const uploadSingle = async (filename: string, bytes: Buffer, clientMime: string) => {
      const form = new FormData()
      form.append('file', new File([new Uint8Array(bytes)], filename, { type: clientMime }))
      return app.request('/api/courses/c-magic/sources/upload', { method: 'POST', body: form })
    }

    const mismatchCases: Array<{ filename: string; bytes: Buffer }> = [
      { filename: 'fake.pdf', bytes: Buffer.from('not a pdf') },
      { filename: 'fake.png', bytes: jpgBytes },
      { filename: 'fake.jpg', bytes: pngBytes },
      { filename: 'fake.webp', bytes: wavBytes },
      { filename: 'fake.wav', bytes: webpBytes },
      { filename: 'fake.mp3', bytes: aacAdts },
      { filename: 'fake.aac', bytes: Buffer.from('ID3\x03\x00\x00') },
      { filename: 'fake.m4a', bytes: buildFtyp('qt  ') },
      { filename: 'fake.mp4', bytes: buildFtyp('qt  ') },
      { filename: 'bad-ext.mp4', bytes: buildExtendedFtyp('qt  ') },
      { filename: 'fake.mov', bytes: buildFtyp('isom', 'isom') },
      { filename: 'fake.mkv', bytes: buildEbml('webm') },
      { filename: 'fake.webm', bytes: buildEbml('matroska') },
      { filename: 'fake.ogg', bytes: Buffer.from('fLaC\x00\x00') },
      { filename: 'fake.flac', bytes: Buffer.from('OggS\x00\x00') },
      { filename: 'plain.docx', bytes: plainZip },
      { filename: 'raw.docx', bytes: Buffer.from('not a zip') },
      { filename: 'nul.md', bytes: Buffer.from([97, 0, 98]) },
      { filename: 'badutf8.txt', bytes: Buffer.from([128, 255, 254]) },
    ]

    for (const tc of mismatchCases) {
      const res = await uploadSingle(tc.filename, tc.bytes, 'application/octet-stream')
      expect(res.status, tc.filename).toBe(400)
    }
    expect(db.db.select().from(sources).where(eq(sources.courseId, 'c-magic')).all()).toHaveLength(0)
    expect(listStaging(db.dataDir)).toEqual([])

    // Multi-file upload validates the entire submission before registering any file
    const partialBadForm = new FormData()
    partialBadForm.append('files', new File(['%PDF-1.4\n%%EOF\n'], 'good.pdf', { type: 'application/pdf' }))
    partialBadForm.append('files', new File(['not-a-pdf'], 'bad.pdf', { type: 'application/pdf' }))
    const partialBadRes = await app.request('/api/courses/c-magic/sources/upload', {
      method: 'POST',
      body: partialBadForm,
    })
    expect(partialBadRes.status).toBe(400)
    expect(db.db.select().from(sources).where(eq(sources.courseId, 'c-magic')).all()).toHaveLength(0)
    expect(listStaging(db.dataDir)).toEqual([])

    const validCases: Array<{ filename: string; bytes: Buffer; expectedMime: string }> = [
      { filename: 'ok.pdf', bytes: Buffer.from('%PDF-1.4\n1 0 obj\n%%EOF\n'), expectedMime: 'application/pdf' },
      { filename: 'ok.png', bytes: pngBytes, expectedMime: 'image/png' },
      { filename: 'ok.jpg', bytes: jpgBytes, expectedMime: 'image/jpeg' },
      { filename: 'ok.webp', bytes: webpBytes, expectedMime: 'image/webp' },
      { filename: 'ok.mp3', bytes: mp3Frame, expectedMime: 'audio/mpeg' },
      { filename: 'ok.aac', bytes: aacAdts, expectedMime: 'audio/aac' },
      { filename: 'ok.m4a', bytes: buildFtyp('M4A '), expectedMime: 'audio/mp4' },
      { filename: 'ok.wav', bytes: wavBytes, expectedMime: 'audio/wav' },
      { filename: 'ok.ogg', bytes: Buffer.from('OggS\x00\x02'), expectedMime: 'audio/ogg' },
      { filename: 'ok.flac', bytes: Buffer.from('fLaC\x00\x00'), expectedMime: 'audio/flac' },
      { filename: 'ok.mp4', bytes: buildFtyp('isom', 'isom'), expectedMime: 'video/mp4' },
      { filename: 'ok-ext.mp4', bytes: buildExtendedFtyp('isom', 'isom'), expectedMime: 'video/mp4' },
      { filename: 'ok-ext.m4a', bytes: buildExtendedFtyp('M4A '), expectedMime: 'audio/mp4' },
      { filename: 'ok-ext.mov', bytes: buildExtendedFtyp('qt  '), expectedMime: 'video/quicktime' },
      { filename: 'ok.mov', bytes: buildFtyp('qt  '), expectedMime: 'video/quicktime' },
      { filename: 'ok.mkv', bytes: buildEbml('matroska'), expectedMime: 'video/x-matroska' },
      { filename: 'ok.webm', bytes: buildEbml('webm'), expectedMime: 'video/webm' },
      {
        filename: 'ok.docx',
        bytes: validDocx,
        expectedMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      },
      { filename: 'ok.md', bytes: Buffer.from('# 标题\n内容', 'utf8'), expectedMime: 'text/markdown' },
    ]
    for (const tc of validCases) {
      const res = await uploadSingle(tc.filename, tc.bytes, 'text/html')
      expect(res.status, tc.filename).toBe(201)
      const body = (await res.json()) as { registered: Array<{ id: string; deduplicated: boolean }> }
      const row = db.db.select().from(sources).where(eq(sources.id, body.registered[0]!.id)).get()
      expect(row?.mimeType, tc.filename).toBe(tc.expectedMime)
    }
    expect(listStaging(db.dataDir)).toEqual([])

    // Chunked streaming across 3-byte splits, embedded closing-boundary-like payload, RFC 5987 filename, and EOF closing boundary without trailing CRLF
    const boundary = 'wave4bound'
    const pdfWithBoundaryLikeBody = Buffer.from(`%PDF-1.4\r\n--${boundary}--X\r\n%%EOF\r\n`, 'utf8')
    const rawMultipart = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename*=UTF-8''%E7%AC%AC8%E7%AB%A0.pdf\r\nContent-Type: text/plain\r\n\r\n`,
        'utf8',
      ),
      pdfWithBoundaryLikeBody,
      Buffer.from(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\ntextbook\r\n--${boundary}--`,
        'utf8',
      ),
    ])
    const makeChunkedStream = (payload: Buffer, chunkSize: number) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < payload.length; i += chunkSize) {
            controller.enqueue(payload.subarray(i, Math.min(payload.length, i + chunkSize)))
          }
          controller.close()
        },
      })

    const streamUploadRes = await app.request('/api/courses/c-magic/sources/upload', {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Transfer-Encoding': 'chunked',
      },
      body: makeChunkedStream(rawMultipart, 3),
      duplex: 'half',
    })
    expect(streamUploadRes.status).toBe(201)
    const streamBody = (await streamUploadRes.json()) as { registered: Array<{ id: string; deduplicated: boolean }> }
    expect(streamBody.registered[0]?.deduplicated).toBe(false)
    const uploadedStreamRow = db.db.select().from(sources).where(eq(sources.id, streamBody.registered[0]!.id)).get()
    expect(uploadedStreamRow?.originalFilename).toBe('第8章.pdf')
    expect(uploadedStreamRow?.kind).toBe('textbook')
    expect(uploadedStreamRow?.mimeType).toBe('application/pdf')
    expect(readFileSync(path.join(db.dataDir, uploadedStreamRow!.assetRelPath))).toEqual(pdfWithBoundaryLikeBody)

    const dedupRes = await app.request('/api/courses/c-magic/sources/upload', {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Transfer-Encoding': 'chunked',
      },
      body: makeChunkedStream(rawMultipart, 7),
      duplex: 'half',
    })
    expect(dedupRes.status).toBe(201)
    const dedupBody = (await dedupRes.json()) as { registered: Array<{ id: string; deduplicated: boolean }> }
    expect(dedupBody.registered[0]).toMatchObject({ id: streamBody.registered[0]!.id, deduplicated: true })
    expect(listStaging(db.dataDir)).toEqual([])

    // Aborting while a multipart chunk read is pending returns 499 and cleans staging
    const abortCtrl = new AbortController()
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="stalled.pdf"\r\n\r\n%PDF-1.4\n`,
            'utf8',
          ),
        )
      },
    })
    const abortUploadPromise = app.request('/api/courses/c-magic/sources/upload', {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Transfer-Encoding': 'chunked',
      },
      body: stalledStream,
      duplex: 'half',
      signal: abortCtrl.signal,
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    abortCtrl.abort()
    const abortedUploadRes = await abortUploadPromise
    expect(abortedUploadRes.status).toBe(499)
    expect(listStaging(db.dataDir)).toEqual([])

    // Direct streaming byte-limit check cleans up staging without buffering 200 MiB
    const stagingDir = path.join(db.dataDir, 'tmp-uploads')
    await expect(
      parseMultipartToStagedFiles({
        contentType: `multipart/form-data; boundary=${boundary}`,
        contentLength: undefined,
        transferEncoding: 'chunked',
        body: makeChunkedStream(rawMultipart, 5),
        signal: new AbortController().signal,
        stagingDir,
        maxTotalBytes: 64,
        maxFiles: 5,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MultipartParseError && err.status === 413)
    expect(listStaging(db.dataDir)).toEqual([])
  })

  it('sets CSP and Referrer-Policy on SPA index 200/HEAD/304, persists PDF validator, reads moduleCount, and paginates chat messages', async () => {
    const { app, runtime, webDistDir } = setupServerTest({ withWebDist: true })
    const db = runtime.database
    const expectedCsp =
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; font-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    const expectIndexSecurityHeaders = (res: Response) => {
      expect(res.headers.get('Referrer-Policy')).toBe('no-referrer')
      expect(res.headers.get('Content-Security-Policy')).toBe(expectedCsp)
    }

    writeFileSync(path.join(webDistDir!, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8')
    const indexGet = await app.request('/courses/c-csp')
    expect(indexGet.status).toBe(200)
    expectIndexSecurityHeaders(indexGet)
    const indexEtag = indexGet.headers.get('ETag')!

    const indexHead = await app.request('/courses/c-csp', { method: 'HEAD' })
    expect(indexHead.status).toBe(200)
    expectIndexSecurityHeaders(indexHead)

    const index304 = await app.request('/courses/c-csp', { headers: { 'If-None-Match': indexEtag } })
    expect(index304.status).toBe(304)
    expectIndexSecurityHeaders(index304)

    // Materialized moduleCount + persisted PDF validator + invalidation on update and course rename
    seedCourse(db, { id: 'c-pdf-cache', name: '初始课名' })
    const initialModules = [
      {
        id: 'm1',
        number: '01',
        title: '模块一',
        subtitle: '',
        kind: 'concept',
        nodeId: null,
        rows: [{ cueTitle: '要点', cueQuestion: 'q', noteMarkdown: '内容' }],
      },
    ]
    db.db
      .insert(studyNotes)
      .values({
        id: 'note-cache',
        courseId: 'c-pdf-cache',
        nodeId: null,
        scopeNodeIdsJson: '[]',
        mode: 'review',
        title: '缓存讲义',
        subtitle: '',
        modulesJson: JSON.stringify(initialModules),
        createdAt: defaultTimestamp,
        updatedAt: defaultTimestamp,
      })
      .run()

    const list1 = await sendJson<{ notes: Array<{ id: string; moduleCount: number }> }>(
      app,
      'GET',
      '/api/courses/c-pdf-cache/notes',
    )
    expect(list1.data.notes[0]?.moduleCount).toBe(1)

    const firstPdf = await app.request('/api/notes/note-cache/pdf')
    expect(firstPdf.status).toBe(200)
    const firstEtag = firstPdf.headers.get('ETag')!
    const storedAfterFirst = db.db
      .select({
        pdfValidator: studyNotes.pdfValidator,
        pdfValidatorCourseName: studyNotes.pdfValidatorCourseName,
        moduleCount: studyNotes.moduleCount,
      })
      .from(studyNotes)
      .where(eq(studyNotes.id, 'note-cache'))
      .get()
    expect(storedAfterFirst?.pdfValidator).not.toBe('')
    expect(storedAfterFirst?.pdfValidatorCourseName).toBe('初始课名')
    expect(storedAfterFirst?.moduleCount).toBe(1)

    const cached304 = await app.request('/api/notes/note-cache/pdf', { headers: { 'If-None-Match': firstEtag } })
    expect(cached304.status).toBe(304)
    expect(cached304.headers.get('ETag')).toBe(firstEtag)

    // Renaming course invalidates validator course-name match -> 200 with new ETag
    expect((await sendJson(app, 'PATCH', '/api/courses/c-pdf-cache', { name: '新课名' })).status).toBe(200)
    const renamedPdf = await app.request('/api/notes/note-cache/pdf', { headers: { 'If-None-Match': firstEtag } })
    expect(renamedPdf.status).toBe(200)
    const renamedEtag = renamedPdf.headers.get('ETag')!
    expect(renamedEtag).not.toBe(firstEtag)
    expect(
      db.db
        .select({ courseName: studyNotes.pdfValidatorCourseName })
        .from(studyNotes)
        .where(eq(studyNotes.id, 'note-cache'))
        .get()?.courseName,
    ).toBe('新课名')

    // Updating modules_json refreshes module_count and clears pdf_validator via DB trigger
    db.db
      .update(studyNotes)
      .set({ modulesJson: JSON.stringify([...initialModules, { ...initialModules[0], id: 'm2', number: '02' }]) })
      .where(eq(studyNotes.id, 'note-cache'))
      .run()
    const list2 = await sendJson<{ notes: Array<{ id: string; moduleCount: number }> }>(
      app,
      'GET',
      '/api/courses/c-pdf-cache/notes',
    )
    expect(list2.data.notes[0]?.moduleCount).toBe(2)
    expect(
      db.db
        .select({ pdfValidator: studyNotes.pdfValidator })
        .from(studyNotes)
        .where(eq(studyNotes.id, 'note-cache'))
        .get()?.pdfValidator,
    ).toBe('')
    const updatedPdf = await app.request('/api/notes/note-cache/pdf', { headers: { 'If-None-Match': renamedEtag } })
    expect(updatedPdf.status).toBe(200)
    expect(updatedPdf.headers.get('ETag')).not.toBe(renamedEtag)

    // Chat message cursor pagination with equal-timestamp tie-breaking
    db.db
      .insert(chatThreads)
      .values({
        id: 'thread-page',
        courseId: 'c-pdf-cache',
        title: '分页测试',
        createdAt: defaultTimestamp,
        updatedAt: defaultTimestamp,
      })
      .run()
    db.db
      .insert(chatMessages)
      .values([
        {
          id: 'm-1',
          courseId: 'c-pdf-cache',
          threadId: 'thread-page',
          role: 'user',
          contentMarkdown: '1',
          createdAt: '2026-10-01T00:00:01.000Z',
        },
        {
          id: 'm-2',
          courseId: 'c-pdf-cache',
          threadId: 'thread-page',
          role: 'assistant',
          contentMarkdown: '2',
          createdAt: '2026-10-01T00:00:02.000Z',
        },
        {
          id: 'm-3',
          courseId: 'c-pdf-cache',
          threadId: 'thread-page',
          role: 'user',
          contentMarkdown: '3',
          createdAt: '2026-10-01T00:00:02.000Z',
        },
        {
          id: 'm-4',
          courseId: 'c-pdf-cache',
          threadId: 'thread-page',
          role: 'assistant',
          contentMarkdown: '4',
          createdAt: '2026-10-01T00:00:03.000Z',
        },
        {
          id: 'm-5',
          courseId: 'c-pdf-cache',
          threadId: 'thread-page',
          role: 'user',
          contentMarkdown: '5',
          createdAt: '2026-10-01T00:00:04.000Z',
        },
      ])
      .run()

    const fullMsgs = await sendJson<{ messages: Array<{ id: string }>; hasMore: boolean }>(
      app,
      'GET',
      '/api/threads/thread-page/messages',
    )
    expect(fullMsgs.status).toBe(200)
    expect(fullMsgs.data.hasMore).toBe(false)
    expect(fullMsgs.data.messages.map(m => m.id)).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5'])

    const page1 = await sendJson<{ messages: Array<{ id: string; createdAt: string }>; hasMore: boolean }>(
      app,
      'GET',
      '/api/threads/thread-page/messages?limit=2',
    )
    expect(page1.data.hasMore).toBe(true)
    expect(page1.data.messages.map(m => m.id)).toEqual(['m-4', 'm-5'])

    const c1 = page1.data.messages[0]!
    const page2 = await sendJson<{ messages: Array<{ id: string; createdAt: string }>; hasMore: boolean }>(
      app,
      'GET',
      `/api/threads/thread-page/messages?limit=2&beforeCreatedAt=${encodeURIComponent(c1.createdAt)}&beforeId=${c1.id}`,
    )
    expect(page2.data.hasMore).toBe(true)
    expect(page2.data.messages.map(m => m.id)).toEqual(['m-2', 'm-3'])

    const c2 = page2.data.messages[0]!
    const page3 = await sendJson<{ messages: Array<{ id: string }>; hasMore: boolean }>(
      app,
      'GET',
      `/api/threads/thread-page/messages?limit=2&beforeCreatedAt=${encodeURIComponent(c2.createdAt)}&beforeId=${c2.id}`,
    )
    expect(page3.data.hasMore).toBe(false)
    expect(page3.data.messages.map(m => m.id)).toEqual(['m-1'])

    for (const badQuery of [
      'limit=0',
      'limit=501',
      'limit=abc',
      'beforeCreatedAt=2026-10-01T00:00:03.000Z',
      'beforeId=m-4',
    ]) {
      expect((await sendJson(app, 'GET', `/api/threads/thread-page/messages?${badQuery}`)).status).toBe(400)
    }
  })
})
