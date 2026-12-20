import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildFtsMatchQuery,
  defaultGatewaySettingsFromEnv,
  evidenceUnits,
  hybridSearch,
  indexCourseRecords,
  MagpieGateway,
  matchAnswerCode,
  normalizeProblemCode,
} from '../index.ts'
import { createTestResources, seedCourse, seedCourseNode, seedProblem, seedSource } from '../test-helpers.ts'

const resources = createTestResources()

afterEach(() => {
  vi.restoreAllMocks()
  resources.cleanup()
})

describe('problem code normalization, answer matching, and hybrid RRF retrieval', () => {
  it('normalizes problem codes and matches sub-parts symmetrically without cross-matching siblings', () => {
    expect(normalizeProblemCode('习题 8-12（c）')).toBe('8-12(c)')
    expect(normalizeProblemCode('Problem 8.7')).toBe('8.7')

    expect(matchAnswerCode('8-8(b)', '8-8(b)')).toBe(true)
    expect(matchAnswerCode('8-8(b)', '8-8')).toBe(true)
    expect(matchAnswerCode('8-8', '8-8(b)')).toBe(true)
    expect(matchAnswerCode('8-8(a)', '8-8(b)')).toBe(false)
    expect(matchAnswerCode('8-7', '8-9')).toBe(false)
  })

  it('fuses exact code lookup, jieba FTS5 two-character terms, and sqlite-vec cosine hits via RRF', async () => {
    const { database } = resources.openTestDb('unicourse-hybrid-')

    seedCourse(database, { id: 'course-1', name: '材料力学' })
    seedSource(database, {
      id: 'src-slides',
      courseId: 'course-1',
      kind: 'slides',
      title: '第8章 应力状态',
      originalFilename: 'ch8.pdf',
      pageCount: 20,
      puaWarning: true,
    })
    seedSource(database, {
      id: 'src-hw',
      courseId: 'course-1',
      kind: 'homework',
      title: '第8次作业',
      originalFilename: 'hw8.pdf',
      pageCount: 2,
    })
    seedCourseNode(database, {
      id: 'node-plane',
      courseId: 'course-1',
      sourceId: 'src-slides',
      title: '平面应力状态与主应力',
      summary: '斜截面应力、主平面方位角与莫尔圆',
      keyFormulasJson: JSON.stringify(['\\sigma_{1,2} = \\frac{\\sigma_x + \\sigma_y}{2} \\pm R']),
      pageStart: 1,
      pageEnd: 20,
    })

    database.db
      .insert(evidenceUnits)
      .values([
        {
          id: 'ev-torsion',
          courseId: 'course-1',
          sourceId: 'src-slides',
          nodeId: 'node-plane',
          kind: 'pdf_page',
          title: '圆轴扭转与柔度对比',
          pageNumber: 3,
          timeStartSec: null,
          timeEndSec: null,
          markdownText: '扭转切应力符号与压杆柔度概念辨析',
          visualDescription: '圆轴受外力偶作用发生扭转',
          rawNativeText: '',
          hasPuaChars: false,
          imageRelPath: null,
          generatorModel: 'test',
        },
        {
          id: 'ev-plane',
          courseId: 'course-1',
          sourceId: 'src-slides',
          nodeId: 'node-plane',
          kind: 'pdf_page',
          title: '莫尔圆几何画法',
          pageNumber: 9,
          timeStartSec: null,
          timeEndSec: null,
          markdownText: '应力圆坐标点对应单元体旋转角度二倍关系',
          visualDescription: 'Mohr circle plotted in sigma-tau axes',
          rawNativeText: '',
          hasPuaChars: false,
          imageRelPath: null,
          generatorModel: 'test',
        },
      ])
      .run()

    seedProblem(database, {
      id: 'prob-8-12c',
      courseId: 'course-1',
      sourceId: 'src-hw',
      nodeIdsJson: JSON.stringify(['node-plane']),
      problemCode: '8-12(c)',
      stemMarkdown: '求图示平面应力单元体的主应力与最大切应力',
      visualDescription: '矩形微元受拉伸与剪切',
      pageNumber: 2,
      bboxJson: JSON.stringify([100, 100, 400, 600]),
      answerMarkdown: '$\\sigma_1 = 50\\text{ MPa}$',
    })

    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    const embedSpy = vi.spyOn(gateway, 'embedTexts').mockImplementation(async texts => ({
      modelUsed: 'stub-embed',
      vectors: texts.map(text => {
        if (text.includes('莫尔圆') || text.includes('旋转画圆法')) {
          return [0, 1, 0, 0]
        }
        if (text.includes('扭转') || text.includes('柔度')) {
          return [1, 0, 0, 0]
        }
        return [0, 0, 1, 0]
      }),
    }))

    await indexCourseRecords(database, gateway, [
      {
        courseId: 'course-1',
        unitId: 'ev-torsion',
        unitType: 'evidence',
        codeHints: [],
        textContent: '扭转切应力符号与压杆柔度概念辨析',
        visualContent: '圆轴受外力偶作用发生扭转',
      },
      {
        courseId: 'course-1',
        unitId: 'ev-plane',
        unitType: 'evidence',
        codeHints: [],
        textContent: '莫尔圆坐标点对应单元体旋转角度二倍关系',
        visualContent: 'Mohr circle plotted in sigma-tau axes',
      },
      {
        courseId: 'course-1',
        unitId: 'prob-8-12c',
        unitType: 'problem',
        codeHints: ['8-12(c)'],
        textContent: '8-12(c) 求图示平面应力单元体的主应力与最大切应力',
        visualContent: '矩形微元受拉伸与剪切',
      },
      {
        courseId: 'course-1',
        unitId: 'node-plane',
        unitType: 'node',
        codeHints: [],
        textContent: '平面应力状态与主应力 斜截面应力、主平面方位角与莫尔圆',
      },
    ])

    const codeHits = await hybridSearch(database, gateway, {
      courseId: 'course-1',
      query: '8-12c 怎么做',
      limit: 5,
    })
    expect(codeHits[0]?.unitId).toBe('prob-8-12c')
    expect(codeHits[0]?.channels).toContain('code_exact')
    expect(codeHits[0]?.sourceTitle).toBe('第8次作业')
    expect(codeHits[0]?.nodeTitle).toBe('平面应力状态与主应力')

    const jiebaHits = await hybridSearch(database, gateway, {
      courseId: 'course-1',
      query: '扭转 柔度',
      limit: 5,
    })
    expect(jiebaHits[0]?.unitId).toBe('ev-torsion')
    expect(jiebaHits[0]?.channels).toContain('fts5')

    const semanticHits = await hybridSearch(database, gateway, {
      courseId: 'course-1',
      query: '旋转画圆法图解过程',
      limit: 5,
    })
    expect(semanticHits[0]?.unitId).toBe('ev-plane')
    expect(semanticHits[0]?.channels).toContain('vec_text')

    const nodeOnlyHits = await hybridSearch(database, gateway, {
      courseId: 'course-1',
      query: '平面应力状态',
      unitTypes: ['node'],
      limit: 5,
    })
    expect(nodeOnlyHits).toHaveLength(1)
    expect(nodeOnlyHits[0]?.unitId).toBe('node-plane')
    expect(nodeOnlyHits[0]?.sourceTitle).toBe('第8章 应力状态')

    embedSpy.mockRejectedValueOnce(new Error('embedding service unavailable'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fallbackHits = await hybridSearch(database, gateway, {
      courseId: 'course-1',
      query: '8-12c 扭转',
      limit: 5,
    })
    expect(fallbackHits[0]?.unitId).toBe('prob-8-12c')
    expect(fallbackHits.some(h => h.unitId === 'ev-torsion')).toBe(true)
    warnSpy.mockRestore()
  })

  it('escapes FTS5 operators, quotes, column filters, and punctuation-only queries safely', async () => {
    const { database } = resources.openTestDb('unicourse-fts-sec-')
    seedCourse(database, { id: 'course-fts', name: '力学' })
    seedSource(database, { id: 'src-1', courseId: 'course-fts', kind: 'slides', title: '课件' })
    database.db
      .insert(evidenceUnits)
      .values({
        id: 'ev-1',
        courseId: 'course-fts',
        sourceId: 'src-1',
        nodeId: null,
        kind: 'pdf_page',
        title: '扭转分析',
        pageNumber: 1,
        timeStartSec: null,
        timeEndSec: null,
        markdownText: '圆轴扭转应力分析',
        visualDescription: '',
        rawNativeText: '',
        hasPuaChars: false,
        imageRelPath: null,
        generatorModel: 'test',
      })
      .run()

    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    vi.spyOn(gateway, 'embedTexts').mockRejectedValue(new Error('offline'))

    await indexCourseRecords(database, gateway, [
      {
        courseId: 'course-fts',
        unitId: 'ev-1',
        unitType: 'evidence',
        codeHints: [],
        textContent: '圆轴扭转应力分析',
      },
    ])

    expect(buildFtsMatchQuery('*** --- "" () : ^')).toBe('')
    expect(buildFtsMatchQuery('NEAR(a b, 5) code_tokens:hack -扭转 "OR" AND NOT')).not.toContain('""')

    const maliciousQueries = [
      '"扭转" OR code_tokens:hack',
      'NEAR(圆轴 扭转, 1)',
      'title:secret -扭转 扭转*',
      '*** --- "" () : ^',
      '扭转\0注入',
    ]

    for (const q of maliciousQueries) {
      const ftsExpr = buildFtsMatchQuery(q)
      if (ftsExpr) {
        expect(() => database.searchFts('course-fts', ftsExpr, 10)).not.toThrow()
      }
    }

    const hits = await hybridSearch(database, gateway, {
      courseId: 'course-fts',
      query: '"扭转" NEAR(a b) -圆轴 code_tokens:foo*',
      limit: 5,
    })
    expect(hits.map(h => h.unitId)).toEqual(['ev-1'])

    const emptyHits = await hybridSearch(database, gateway, {
      courseId: 'course-fts',
      query: '   ',
    })
    expect(emptyHits).toEqual([])
  })

  it('propagates abort signals and incrementally hydrates batched hits past missing rows', async () => {
    const { database } = resources.openTestDb('unicourse-hybrid-w2-')
    seedCourse(database, { id: 'c-hyb', name: '工程热力学' })
    seedSource(database, { id: 'src-h', courseId: 'c-hyb', kind: 'slides', title: '热力学第一定律' })

    const records: Parameters<typeof indexCourseRecords>[2] = []
    for (let i = 1; i <= 25; i += 1) {
      const id = `ev-b-${i}`
      database.db
        .insert(evidenceUnits)
        .values({
          id,
          courseId: 'c-hyb',
          sourceId: 'src-h',
          nodeId: null,
          kind: 'pdf_page',
          title: `第${i}页 卡诺循环`,
          pageNumber: i,
          timeStartSec: null,
          timeEndSec: null,
          markdownText: '卡诺循环 热机效率 最大热效率',
          visualDescription: '',
          rawNativeText: '',
          hasPuaChars: false,
          imageRelPath: null,
          generatorModel: 'test',
        })
        .run()
      records.push({
        courseId: 'c-hyb',
        unitId: id,
        unitType: 'evidence',
        codeHints: [],
        textContent: `卡诺循环 热机效率 第${i}页`,
      })
    }

    const gateway = new MagpieGateway(() => defaultGatewaySettingsFromEnv())
    vi.spyOn(gateway, 'embedTexts').mockRejectedValue(new Error('offline'))
    await indexCourseRecords(database, gateway, records)

    // Delete 5 rows from evidence_units while leaving FTS entries so batch hydration must cross a batch boundary
    database.sqlite
      .prepare("DELETE FROM evidence_units WHERE id IN ('ev-b-1', 'ev-b-2', 'ev-b-3', 'ev-b-4', 'ev-b-5')")
      .run()

    const batchHits = await hybridSearch(database, gateway, {
      courseId: 'c-hyb',
      query: '卡诺循环',
      limit: 12,
    })
    expect(batchHits).toHaveLength(12)
    expect(batchHits.every(hit => !['ev-b-1', 'ev-b-2', 'ev-b-3', 'ev-b-4', 'ev-b-5'].includes(hit.unitId))).toBe(true)

    await expect(
      hybridSearch(database, gateway, {
        courseId: 'c-hyb',
        query: '卡诺循环',
        signal: AbortSignal.abort(new Error('search aborted')),
      }),
    ).rejects.toThrow(/search aborted/)
  })
})
