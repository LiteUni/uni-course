import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  aggregateCourseTreeMetrics,
  answerRecords,
  buildAnswerLookupIndex,
  collectSubtreeNodeIds,
  compareProblemsNaturally,
  compareSourcesNaturally,
  courseNodes,
  createMergedAnswerResolver,
  createProblemLookupByCode,
  matchAnswerCode,
  matchCourseNodesForContent,
  orderCourseTreeNodes,
  prepareCourseNodeMatcher,
  problems,
  relinkCourseMaterials,
  sources,
} from '../index.ts'
import { createTestResources, seedCourse, seedCourseNode, seedProblem, seedSource } from '../test-helpers.ts'

const resources = createTestResources()

afterEach(() => {
  resources.cleanup()
})

describe('natural course ordering, subtree resolution, and post-ingest relinking', () => {
  it('sorts sources and problems naturally, disambiguates multi-part roots, and relinks problems across chapters', () => {
    const { database } = resources.openTestDb('unicourse-relink-')

    seedCourse(database, { id: 'course-full', name: '材料力学 Ⅰ', createdAt: '2026-01-01' })

    const sourceRows = [
      { id: 'src-s10', kind: 'slides', title: '材力10_许鑫261112', pageCount: 30, createdAt: '2026-01-01T01:00:00Z' },
      { id: 'src-s8-2', kind: 'slides', title: '材力8_许鑫261103-2', pageCount: 16, createdAt: '2026-01-01T02:00:00Z' },
      { id: 'src-s8-1', kind: 'slides', title: '材力8_许鑫261103-1', pageCount: 41, createdAt: '2026-01-01T03:00:00Z' },
      { id: 'src-s6', kind: 'slides', title: '材力6_许鑫261015', pageCount: 47, createdAt: '2026-01-01T04:00:00Z' },
      { id: 'src-s1', kind: 'slides', title: '材力1_许鑫260908', pageCount: 54, createdAt: '2026-01-01T05:00:00Z' },
      { id: 'src-hw6', kind: 'homework', title: '第6次作业习题', pageCount: 3, createdAt: '2026-01-01T06:00:00Z' },
      { id: 'src-hw8', kind: 'homework', title: '第8次作业习题', pageCount: 2, createdAt: '2026-01-01T07:00:00Z' },
    ]
    for (const s of sourceRows) {
      seedSource(database, {
        ...s,
        courseId: 'course-full',
        originalFilename: `${s.title}.pdf`,
      })
    }

    const allSources = database.db.select().from(sources).where(eq(sources.courseId, 'course-full')).all()
    const sortedSources = [...allSources].sort(compareSourcesNaturally)
    expect(sortedSources.map(s => s.title)).toEqual([
      '材力1_许鑫260908',
      '材力6_许鑫261015',
      '材力8_许鑫261103-1',
      '材力8_许鑫261103-2',
      '材力10_许鑫261112',
      '第6次作业习题',
      '第8次作业习题',
    ])

    const nodeRows = [
      { id: 'n1', sourceId: 'src-s1', title: '一、绪论', summary: '材料力学任务与基本假设', pageStart: 1, pageEnd: 54 },
      {
        id: 'n6',
        sourceId: 'src-s6',
        title: '六、弯曲应力',
        summary: '纯弯曲正应力与梁截面惯性矩',
        pageStart: 1,
        pageEnd: 47,
      },
      {
        id: 'n6-2',
        sourceId: 'src-s6',
        parentId: 'n6',
        orderIndex: 2,
        level: 2,
        kind: 'section',
        title: '2、对称弯曲正应力',
        summary: '中性轴与弯曲正应力公式',
        pageStart: 5,
        pageEnd: 15,
      },
      {
        id: 'n8-1',
        sourceId: 'src-s8-1',
        title: '八、应力应变状态分析',
        summary: '平面应力状态分析与莫尔圆',
        pageStart: 1,
        pageEnd: 41,
      },
      {
        id: 'n8-1-2',
        sourceId: 'src-s8-1',
        parentId: 'n8-1',
        orderIndex: 2,
        level: 2,
        kind: 'section',
        title: '2、平面应力状态应力分析',
        summary: '斜截面正应力切应力与主平面方位角',
        pageStart: 5,
        pageEnd: 20,
      },
      {
        id: 'n8-2',
        sourceId: 'src-s8-2',
        title: '八、应力应变状态分析',
        summary: '广义胡克定律与例题',
        pageStart: 1,
        pageEnd: 16,
      },
    ]
    for (const n of nodeRows) {
      seedCourseNode(database, { ...n, courseId: 'course-full' })
    }

    const ordered = orderCourseTreeNodes(
      database.db.select().from(courseNodes).where(eq(courseNodes.courseId, 'course-full')).all(),
      allSources,
    )
    expect(ordered.map(n => n.title)).toEqual([
      '一、绪论',
      '六、弯曲应力',
      '2、对称弯曲正应力',
      '八、应力应变状态分析（一）',
      '2、平面应力状态应力分析',
      '八、应力应变状态分析（二）',
    ])
    expect([...collectSubtreeNodeIds(ordered, ['n8-1'])]).toEqual(['n8-1', 'n8-1-2'])

    seedProblem(database, {
      id: 'p-8-8b',
      courseId: 'course-full',
      sourceId: 'src-hw8',
      nodeIdsJson: JSON.stringify(['n8-2']),
      problemCode: '8-8(b)',
      stemMarkdown: '求图示平面应力单元体主应力与主平面方位角',
      visualDescription: '平面应力微元',
      pageNumber: 1,
      createdAt: '2026-01-01T08:00:00Z',
    })
    seedProblem(database, {
      id: 'p-6-summary',
      courseId: 'course-full',
      sourceId: 'src-hw6',
      problemCode: '作业6-一',
      stemMarkdown: '总结这章关键公式',
      visualDescription: '弯曲正应力与切应力公式汇总',
      pageNumber: 1,
      createdAt: '2026-01-01T09:00:00Z',
    })
    seedProblem(database, {
      id: 'p-6-8',
      courseId: 'course-full',
      sourceId: 'src-hw6',
      problemCode: '6-8',
      stemMarkdown: '矩形截面简支梁求最大弯曲正应力',
      pageNumber: 2,
      createdAt: '2026-01-01T09:30:00Z',
    })

    database.db
      .insert(answerRecords)
      .values({
        id: 'ans-8-8b',
        courseId: 'course-full',
        sourceId: 'src-hw8',
        problemCode: '8-8(b)',
        normalizedCode: '8-8(b)',
        answerMarkdown: '$\\sigma_1 = 69.7\\text{ MPa}$',
        isMarked: true,
      })
      .run()

    expect(
      matchCourseNodesForContent(database, 'course-full', {
        codeHint: '8-8(b)',
        sourceTitle: '第8次作业习题',
        keywords: ['主应力', '主平面方位角'],
        textSnippet: '平面应力状态斜截面主平面方位角',
        limit: 1,
      }),
    ).toEqual(['n8-1-2'])

    const relinkSummary = relinkCourseMaterials(database, 'course-full')
    expect(relinkSummary.relinkedProblems).toBe(3)
    expect(relinkSummary.linkedAnswers).toBe(1)

    const updatedProbs = database.db.select().from(problems).where(eq(problems.courseId, 'course-full')).all()
    const byId = new Map(updatedProbs.map(p => [p.id, p]))
    expect(JSON.parse(byId.get('p-6-summary')!.nodeIdsJson)).toContain('n6')
    expect(JSON.parse(byId.get('p-8-8b')!.nodeIdsJson)).toContain('n8-1-2')
    expect(byId.get('p-8-8b')!.answerMarkdown).toContain('69.7')

    const sourceTitleById = new Map(allSources.map(s => [s.id, s.title]))
    const orderedProbs = [...updatedProbs].sort((a, b) => compareProblemsNaturally(a, b, sourceTitleById))
    expect(orderedProbs.map(p => p.problemCode)).toEqual(['作业6-一', '6-8', '8-8(b)'])

    const sampleAnswers = [
      { problemCode: '8-8(a)', normalizedCode: '8-8(a)' },
      { problemCode: '8-8(b)', normalizedCode: '8-8(b)' },
      { problemCode: '9-1', normalizedCode: '9-1' },
    ]
    const lookup = buildAnswerLookupIndex(sampleAnswers)
    expect(lookup('8-8(b)').map(a => a.problemCode)).toEqual(['8-8(b)'])
    expect(lookup('8-8').map(a => a.problemCode)).toEqual(['8-8(a)', '8-8(b)'])
    expect(lookup('9-1(a)').map(a => a.problemCode)).toEqual(['9-1'])
    expect(matchAnswerCode('8-8(a)', '8-8(b)')).toBe(false)
  })

  it('aggregates subtree metrics with problem deduplication, merges grouped answers, and short-circuits empty matchers', () => {
    const { database } = resources.openTestDb('unicourse-wave2-linker-')
    seedCourse(database, { id: 'c-empty', name: '空课程' })
    expect(prepareCourseNodeMatcher(database, 'c-empty')).toBeUndefined()

    const metrics = aggregateCourseTreeMetrics({
      nodes: [
        { id: 'root', parentId: null },
        { id: 'childA', parentId: 'root' },
        { id: 'grandA', parentId: 'childA' },
        { id: 'childB', parentId: 'root' },
        { id: 'orphan', parentId: 'missing-parent' },
      ],
      weaknessCountByNodeId: new Map([
        ['grandA', 2],
        ['childA', 1],
        ['childB', 3],
      ]),
      anchorCountByNodeId: new Map([
        ['root', 1],
        ['childA', 1],
        ['grandA', 4],
        ['childB', 2],
      ]),
      problemIndicesByNodeId: new Map([
        ['grandA', [0, 1]],
        ['childA', [1, 2]],
        ['childB', [0, 3]],
        ['orphan', [4]],
      ]),
    })

    expect(metrics.get('grandA')).toEqual({ activeWeaknessCount: 2, problemCount: 2, anchoredEvidenceCount: 4 })
    expect(metrics.get('childA')).toEqual({ activeWeaknessCount: 3, problemCount: 3, anchoredEvidenceCount: 5 })
    expect(metrics.get('childB')).toEqual({ activeWeaknessCount: 3, problemCount: 2, anchoredEvidenceCount: 2 })
    expect(metrics.get('root')).toEqual({ activeWeaknessCount: 6, problemCount: 4, anchoredEvidenceCount: 8 })
    expect(metrics.get('orphan')).toEqual({ activeWeaknessCount: 0, problemCount: 1, anchoredEvidenceCount: 0 })

    const answerLookup = createProblemLookupByCode([
      { problemCode: '8-8(a)', normalizedCode: '8-8(a)', answerMarkdown: 'part A' },
      { problemCode: '8-8(b)', normalizedCode: '8-8(b)', answerMarkdown: 'part B' },
      { problemCode: '9-1', normalizedCode: '9-1', answerMarkdown: 'base ans' },
    ])
    const resolveAnswer = createMergedAnswerResolver(answerLookup)
    expect(resolveAnswer('8-8(b)')).toBe('part B')
    expect(resolveAnswer('8-8')).toBe('part A\n\npart B')
    expect(resolveAnswer('9-1(a)')).toBe('base ans')
    expect(resolveAnswer('404-1')).toBe('')
  })
})
